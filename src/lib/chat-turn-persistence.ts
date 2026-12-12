import { and, asc, eq, inArray, ne } from "drizzle-orm";
import type { LanguageModel, ToolUIPart, UIMessage } from "ai";
import { generateText, isToolUIPart } from "ai";
import { db } from "@/lib/db";
import { conversations, messages, type Conversation } from "@/lib/db/schema";
import {
  extractMessageText,
  serializeMessageParts,
} from "@/lib/chat-message-parts";
import type { ChatTurnResolution } from "@/lib/chat-turn-resolution";
import { retainUploadResults } from "@/lib/typo3-upload-history";
import { redactTypo3PreviewUrls } from "@/lib/mcp-result-content";

export type TitleGenerator = (input: {
  assistantText: string;
  fallbackTitle: string;
  userText: string;
}) => Promise<string | null>;

export function getConversationTitle(text: string): string {
  return redactTypo3PreviewUrls(text)
    .trim()
    .split(/\s+/)
    .slice(0, 6)
    .join(" ");
}

export function sanitizeGeneratedTitle(text: string): string | null {
  const title = redactTypo3PreviewUrls(text)
    .split(/\r?\n/)
    .at(0)
    ?.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();

  return title || null;
}

export function createModelTitleGenerator(model: LanguageModel): TitleGenerator {
  return async ({ assistantText, userText }) => {
    const result = await generateText({
      model,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(5000),
      system:
        "Write a concise, single-line conversation title. Return only the title.",
      prompt: [
        `User: ${redactTypo3PreviewUrls(userText)}`,
        `Assistant: ${redactTypo3PreviewUrls(assistantText)}`,
        "Title:",
      ].join("\n"),
    });

    return sanitizeGeneratedTitle(result.text);
  };
}

type WriteReceipt = Extract<ToolUIPart, { state: "output-available" }>;

type HistoryChange = (NonNullable<ChatTurnResolution["historyChange"]> & { checkpointUserId?: string }) | null;

// Keep the receipts in the assistant message that will eventually hold the full reply.
export function createWriteCheckpoint({ conversation, continuation, historyChange }: ChatTurnResolution) {
  const conversationId = conversation.id;
  const id = continuation?.id ?? crypto.randomUUID();
  let checkpointUserId: string | undefined;
  let savedId = continuation?.id ?? null;
  let writes = new Map<string, WriteReceipt>();

  function merge(parts: UIMessage["parts"], receipts = writes) {
    const merged = [...parts];
    for (const receipt of receipts.values()) {
      const index = merged.findIndex((part) => isToolUIPart(part) && part.toolCallId === receipt.toolCallId);
      if (index === -1) {
        merged.push(receipt);
        continue;
      }
      const part = merged[index];
      if (!isToolUIPart(part) || part.state === "output-available") continue;
      merged[index] = {
        ...receipt,
        ...(part.approval?.approved && { approval: { ...part.approval, approved: true } }),
      };
    }
    return merged;
  }

  function record(receipt: WriteReceipt) {
    const next = new Map(writes).set(receipt.toolCallId, receipt);
    const tool_calls = serializeMessageParts(retainUploadResults(id, merge(continuation?.parts ?? [], next)));
    if (savedId) {
      const updated = db.update(messages).set({ tool_calls })
        .where(and(eq(messages.id, id), eq(messages.conversation_id, conversationId)))
        .run();
      if (updated.changes !== 1) throw new Error("Cannot save the TYPO3 write result.");
    } else {
      // Until an edit succeeds, keep the old history intact and append the edited
      // request alongside its receipt in a single atomic insert.
      const edit = historyChange?.userMessage;
      const request = edit && {
        id: crypto.randomUUID(), conversation_id: conversationId, role: "user",
        content: extractMessageText(edit.parts), tool_calls: serializeMessageParts(edit.parts),
      };
      db.insert(messages).values([
        ...(request ? [request] : []),
        { id, conversation_id: conversationId, role: "assistant", content: "", tool_calls },
      ]).run();
      checkpointUserId = request?.id;
      savedId = id;
    }
    writes = next;
  }

  return {
    id, record, merge,
    get savedId() { return savedId; },
    get historyChange(): HistoryChange { return historyChange && { ...historyChange, checkpointUserId }; },
  };
}

export async function persistChatTurn({
  assistantMessageId,
  assistantText,
  historyChange = null,
  continuationAssistantMessageId,
  conversation,
  responseParts,
  titleGenerator,
  tokenUsage,
  userText,
}: {
  assistantMessageId: string;
  assistantText: string;
  historyChange?: HistoryChange;
  continuationAssistantMessageId: string | null;
  conversation: Conversation;
  responseParts: UIMessage["parts"];
  titleGenerator?: TitleGenerator;
  tokenUsage: { inputTokens: number | null; outputTokens: number | null };
  userText: string;
}): Promise<{ titleGeneration: Promise<void> | null }> {
  if (
    assistantText.trim() ||
    responseParts.some(isToolUIPart)
  ) {
    const assistantMessageValues = {
      content: assistantText,
      input_tokens: tokenUsage.inputTokens,
      output_tokens: tokenUsage.outputTokens,
    };

    db.transaction((tx) => {
      if (historyChange) {
        // Remove the temporary copy only within the successful replacement transaction.
        if (historyChange.checkpointUserId) {
          tx.delete(messages)
            .where(and(eq(messages.conversation_id, conversation.id), eq(messages.id, historyChange.checkpointUserId)))
            .run();
        }
        const latestMessage = tx
          .select({ id: messages.id })
          .from(messages)
          .where(and(eq(messages.conversation_id, conversation.id), ne(messages.id, assistantMessageId)))
          .orderBy(asc(messages.created_at))
          .all()
          .at(-1);
        const expectedLastId =
          historyChange.removeMessageIds.at(-1) ?? historyChange.userMessage?.id;
        if (latestMessage?.id !== expectedLastId) {
          throw new Error(
            "Conversation changed while generating the replacement. Retry the turn.",
          );
        }
        if (historyChange.removeMessageIds.length > 0) {
          const removed = tx
            .delete(messages)
            .where(
              and(
                eq(messages.conversation_id, conversation.id),
                inArray(messages.id, historyChange.removeMessageIds),
              ),
            )
            .run();
          if (removed.changes !== historyChange.removeMessageIds.length) {
            throw new Error(
              "Conversation changed while generating the replacement. Retry the turn.",
            );
          }
        }
        if (historyChange.userMessage) {
          tx.update(messages)
            .set({
              content: extractMessageText(historyChange.userMessage.parts),
              tool_calls: serializeMessageParts(historyChange.userMessage.parts),
            })
            .where(
              and(
                eq(messages.id, historyChange.userMessage.id),
                eq(messages.conversation_id, conversation.id),
              ),
            )
            .run();
        }
      }
      if (continuationAssistantMessageId) {
        tx.update(messages)
          .set({
            ...assistantMessageValues,
            tool_calls: serializeMessageParts(retainUploadResults(continuationAssistantMessageId, responseParts)),
          })
          .where(
            and(
              eq(messages.id, continuationAssistantMessageId),
              eq(messages.conversation_id, conversation.id),
            ),
          )
          .run();
      } else {
        tx.insert(messages)
          .values({
            id: assistantMessageId,
            conversation_id: conversation.id,
            role: "assistant",
            ...assistantMessageValues,
            tool_calls: serializeMessageParts(responseParts),
          })
          .run();
      }
    });
  }

  if (/^new conversation$/i.test(conversation.title) && userText.trim()) {
    const fallbackTitle = getConversationTitle(userText);
    const updated = await db
      .update(conversations)
      .set({
        title: fallbackTitle,
        updated_at: Math.floor(Date.now() / 1000),
      })
      .where(and(
        eq(conversations.id, conversation.id),
        eq(conversations.title, conversation.title),
      ))
      .returning({ id: conversations.id });

    if (updated.length === 0) {
      await db.update(conversations)
        .set({ updated_at: Math.floor(Date.now() / 1000) })
        .where(eq(conversations.id, conversation.id));
    }
    return {
      titleGeneration: updated.length > 0 && titleGenerator
        ? updateGeneratedConversationTitle({
            assistantText,
            conversationId: conversation.id,
            fallbackTitle,
            titleGenerator,
            userText,
          })
        : null,
    };
  }

  await db
    .update(conversations)
    .set({ updated_at: Math.floor(Date.now() / 1000) })
    .where(eq(conversations.id, conversation.id));

  return { titleGeneration: null };
}

export async function persistResponseMessage({
  historyChange,
  continuationAssistantMessageId,
  conversation,
  responseMessage,
  titleGenerator,
  tokenUsage,
  userText,
}: {
  continuationAssistantMessageId: string | null;
  conversation: Conversation;
  responseMessage: UIMessage;
  historyChange?: HistoryChange;
  titleGenerator?: TitleGenerator;
  tokenUsage: { inputTokens: number | null; outputTokens: number | null };
  userText: string;
}): Promise<{ titleGeneration: Promise<void> | null }> {
  return persistChatTurn({
    assistantMessageId: responseMessage.id,
    historyChange,
    assistantText: extractMessageText(responseMessage.parts),
    continuationAssistantMessageId,
    conversation,
    responseParts: responseMessage.parts,
    titleGenerator,
    tokenUsage,
    userText,
  });
}

async function updateGeneratedConversationTitle({
  assistantText,
  conversationId,
  fallbackTitle,
  titleGenerator,
  userText,
}: {
  assistantText: string;
  conversationId: string;
  fallbackTitle: string;
  titleGenerator: TitleGenerator;
  userText: string;
}) {
  try {
    const generatedTitle = await titleGenerator({
      assistantText,
      fallbackTitle,
      userText,
    });

    if (!generatedTitle) {
      return;
    }

    await db
      .update(conversations)
      .set({
        title: generatedTitle,
        updated_at: Math.floor(Date.now() / 1000),
      })
      .where(
        and(
          eq(conversations.id, conversationId),
          eq(conversations.title, fallbackTitle),
        ),
      );
  } catch {
    // The first-words fallback is already persisted; titling must never break chat.
  }
}
