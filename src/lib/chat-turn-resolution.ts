import { isDeepStrictEqual } from "node:util";
import { and, asc, eq } from "drizzle-orm";
import { isToolUIPart, type UIMessage } from "ai";
import { db } from "@/lib/db";
import { getChangeTarget, getUnknownWriteMessage, hasUnknownWriteOutcome } from "@/lib/mcp-outcome";
import { listMcpToolNamesByOperation } from "@/lib/mcp";
import { derivePendingApprovals } from "@/lib/pending-approvals";
import { conversations, messages, type Conversation } from "@/lib/db/schema";
import {
  deserializeMessageParts,
  extractMessageText,
  hasFileParts,
  sanitizeMessageParts,
  serializeMessageParts,
} from "@/lib/chat-message-parts";

export type ChatTurnTrigger = "submit-message" | "regenerate-message";

export class ChatTurnResolutionError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 404 | 409,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "ChatTurnResolutionError";
  }
}

export interface ChatTurnResolution {
  retireEarlierApproval?: boolean;
  newSubmission?: { message: UIMessage; save: () => void };
  continuation: UIMessage | null;
  nativeApprovalNames: string[];
  claimApproval: ((retirementReason?: string) => string[]) | null;
  conversation: Conversation;
  userText: string;
  historyChange: {
    removeMessageIds: string[];
    userMessage: UIMessage | null;
  } | null;
}

function hasApprovalResponseParts(message: UIMessage): boolean {
  return (
    message.role === "assistant" &&
    message.parts.some(
      (part) => isToolUIPart(part) && part.state === "approval-responded",
    )
  );
}

export async function resolveChatTurn({
  conversationId,
  expectedLastMessageId,
  messageId,
  trigger,
  uiMessages,
  userId,
  accessToken,
}: {
  conversationId: string;
  expectedLastMessageId?: string;
  messageId?: string;
  trigger: ChatTurnTrigger;
  uiMessages: UIMessage[];
  userId: string;
  accessToken?: string;
}): Promise<ChatTurnResolution> {
  const conversation = await db.query.conversations.findFirst({
    where: and(
      eq(conversations.id, conversationId),
      eq(conversations.user_id, userId),
    ),
  });

  if (!conversation) {
    throw new ChatTurnResolutionError("Conversation not found", 404);
  }

  const lastMessage = uiMessages.at(-1);
  const approvalResponse = trigger === "submit-message" && lastMessage && hasApprovalResponseParts(lastMessage);
  if (!approvalResponse) {
    const assistants = await db.select({ id: messages.id, parts: messages.tool_calls })
      .from(messages)
      .where(and(eq(messages.conversation_id, conversationId), eq(messages.role, "assistant")));
    const pending = derivePendingApprovals(assistants.map(({ id, parts }) => ({
      id, role: "assistant", parts: deserializeMessageParts(parts) ?? [],
    })));
    if (pending.length) {
      throw new ChatTurnResolutionError(
        "Resolve the pending write decisions before sending another message.",
        409,
        "approval_pending",
      );
    }
  }

  if (trigger === "regenerate-message") {
    const resolved = await resolveRegenerationTurn({
      conversationId,
      messageId,
      accessToken,
    });

    return {
      continuation: null,
      nativeApprovalNames: [],
      claimApproval: null,
      conversation,
      ...resolved,
    };
  }

  if (approvalResponse) {
    const resolved = await resolveApprovalContinuationTurn({
      conversationId,
      expectedLastMessageId,
      lastMessage,
      messageId,
    });

    return {
      ...resolved,
      conversation,
      historyChange: null,
    };
  }

  const resolved = await resolveSubmitTurn({
    conversationId,
    expectedLastMessageId,
    lastMessage,
    messageId,
    accessToken,
  });

  return {
    continuation: null,
    nativeApprovalNames: [],
    claimApproval: null,
    conversation,
    ...resolved,
  };
}

function assertCurrentHistory(latestId: string | undefined, expectedId: string | undefined) {
  if (latestId !== expectedId) {
    throw new ChatTurnResolutionError(
      "This conversation has changed. Refresh and review the latest messages before replacing history.",
      409,
      "conversation_changed",
    );
  }
}

async function resolveRegenerationTurn({
  conversationId,
  messageId,
  accessToken,
}: {
  conversationId: string;
  messageId?: string;
  accessToken?: string;
}): Promise<Pick<ChatTurnResolution, "userText" | "historyChange">> {
  const existingMessages = await orderedConversationMessages(conversationId);
  const target = existingMessages.at(-1);
  assertCurrentHistory(target?.id, messageId);
  if (target?.role !== "assistant") {
    throw new ChatTurnResolutionError(
      "Only the latest assistant message can be regenerated",
      400,
    );
  }

  await assertReplaceableHistory([target], accessToken);

  const precedingUserMessage = existingMessages.findLast((message) => message.role === "user");

  if (!precedingUserMessage) {
    throw new ChatTurnResolutionError(
      "No user message found to regenerate from",
      400,
    );
  }

  return {
    userText: precedingUserMessage.content,
    historyChange: {
      removeMessageIds: [target.id],
      userMessage: null,
    },
  };
}

async function resolveApprovalContinuationTurn({
  conversationId,
  expectedLastMessageId,
  lastMessage,
  messageId,
}: {
  conversationId: string;
  expectedLastMessageId?: string;
  lastMessage: UIMessage;
  messageId?: string;
}): Promise<{
  retireEarlierApproval: boolean;
  continuation: UIMessage;
  nativeApprovalNames: string[];
  claimApproval: (retirementReason?: string) => string[];
  userText: string;
}> {
  const existingMessages = await orderedConversationMessages(conversationId);
  const targetMessageId = messageId ?? lastMessage.id;
  const currentMessageIndex = existingMessages.findIndex(
    (message) => message.id === targetMessageId,
  );

  if (currentMessageIndex === -1) {
    throw new ChatTurnResolutionError("Message not found", 404);
  }

  const retireEarlierApproval = currentMessageIndex !== existingMessages.length - 1;
  if (expectedLastMessageId !== undefined) {
    assertCurrentHistory(existingMessages.at(-1)?.id, expectedLastMessageId);
  }
  if (existingMessages[currentMessageIndex]?.role !== "assistant" ||
    (retireEarlierApproval && !expectedLastMessageId)) {
    throw new ChatTurnResolutionError(
      "Only the latest assistant approval can be continued",
      400,
    );
  }

  const precedingUserMessage = existingMessages
    .slice(0, currentMessageIndex)
    .findLast((message) => message.role === "user");

  if (!precedingUserMessage) {
    throw new ChatTurnResolutionError(
      "No user message found for approval continuation",
      400,
    );
  }

  const currentMessage = existingMessages[currentMessageIndex];
  const storedParts = deserializeMessageParts(currentMessage.tool_calls) ?? [];
  const submittedParts = sanitizeMessageParts(lastMessage.parts);
  let decisionCount = 0;
  const approvedParts = storedParts.map((part) => {
    if (!isToolUIPart(part) || part.state !== "approval-requested") return part;
    const decision = submittedParts.find(
      (candidate) =>
        isToolUIPart(candidate) && candidate.toolCallId === part.toolCallId,
    );
    if (
      !decision ||
      !isToolUIPart(decision) ||
      decision.state !== "approval-responded"
    ) {
      return part;
    }
    if (
      decision.approval?.id !== part.approval.id ||
      typeof decision.approval.approved !== "boolean" ||
      (retireEarlierApproval && decision.approval.approved) ||
      (decision.approval.reason !== undefined &&
        typeof decision.approval.reason !== "string")
    ) {
      throw new ChatTurnResolutionError("Invalid approval decision", 400);
    }
    decisionCount += 1;
    return {
      ...part,
      state: "approval-responded" as const,
      approval: {
        id: part.approval.id,
        approved: decision.approval.approved,
        ...(decision.approval.reason !== undefined
          ? { reason: decision.approval.reason }
          : {}),
      },
    };
  });

  if (
    lastMessage.id !== targetMessageId ||
    decisionCount === 0 ||
    storedParts.some(
      (part) => isToolUIPart(part) && part.state === "approval-responded",
    ) ||
    approvedParts.some(
      (part) => isToolUIPart(part) && part.state === "approval-requested",
    ) ||
    !isDeepStrictEqual(approvedParts, submittedParts)
  ) {
    throw new ChatTurnResolutionError(
      "Approval does not match a pending tool call",
      400,
    );
  }

  return {
    retireEarlierApproval,
    continuation: { id: targetMessageId, role: "assistant", parts: approvedParts },
    nativeApprovalNames: storedParts.flatMap((part) =>
      part.type === "dynamic-tool" && part.state === "approval-requested" && part.toolName.startsWith("mcp.")
        ? [part.toolName.slice(4)] : [],
    ),
    claimApproval: (retirementReason) => {
      const deniedIds: string[] = [];
      const parts = retirementReason ? approvedParts.map((part) => {
        if (!isToolUIPart(part) || part.state !== "approval-responded") return part;
        deniedIds.push(part.toolCallId);
        return {
          ...part,
          state: "output-denied" as const,
          approval: { id: part.approval.id, approved: false as const, reason: part.approval.reason ?? retirementReason },
        };
      }).concat({ type: "text", text: retirementReason }) : approvedParts;
      const claimed = db
        .update(messages)
        .set({
          tool_calls: serializeMessageParts(parts),
          ...(retirementReason ? { content: extractMessageText(parts) } : {}),
        })
        .where(
          and(
            eq(messages.id, targetMessageId),
            eq(messages.conversation_id, conversationId),
            eq(messages.tool_calls, currentMessage.tool_calls ?? ""),
          ),
        )
        .run();
      if (claimed.changes !== 1) {
        throw new ChatTurnResolutionError("Approval has already been handled", 400);
      }
      return deniedIds;
    },
    userText: precedingUserMessage.content,
  };
}

async function resolveSubmitTurn({
  conversationId,
  expectedLastMessageId,
  lastMessage,
  messageId,
  accessToken,
}: {
  conversationId: string;
  expectedLastMessageId?: string;
  lastMessage: UIMessage | undefined;
  messageId?: string;
  accessToken?: string;
}): Promise<Pick<ChatTurnResolution, "userText" | "historyChange" | "newSubmission">> {
  const userText = lastMessage ? extractMessageText(lastMessage.parts) : "";

  if (
    !lastMessage ||
    lastMessage.role !== "user" ||
    (!userText.trim() && !hasFileParts(lastMessage.parts))
  ) {
    throw new ChatTurnResolutionError(
      "Last message must be a user message with text or file content",
      400,
    );
  }

  if (messageId) {
    const existingMessages = await orderedConversationMessages(conversationId);
    assertCurrentHistory(existingMessages.at(-1)?.id, expectedLastMessageId);
    const currentMessageIndex = existingMessages.findIndex(
      (message) => message.id === messageId,
    );

    if (currentMessageIndex === -1) {
      throw new ChatTurnResolutionError("Message not found", 404);
    }

    if (existingMessages[currentMessageIndex]?.role !== "user") {
      throw new ChatTurnResolutionError("Only user messages can be edited", 400);
    }

    await assertReplaceableHistory(
      existingMessages.slice(currentMessageIndex + 1),
      accessToken,
    );

    const trailingMessageIds = existingMessages
      .slice(currentMessageIndex + 1)
      .map((message) => message.id);

    return {
      userText,
      historyChange: {
        removeMessageIds: trailingMessageIds,
        userMessage: { ...lastMessage, id: messageId },
      },
    };
  }

  if (!lastMessage.id || typeof lastMessage.id !== "string") {
    throw new ChatTurnResolutionError("Message ID is required", 400);
  }
  const message: UIMessage = {
    id: lastMessage.id,
    role: "user",
    parts: sanitizeMessageParts(lastMessage.parts),
  };
  return {
    userText,
    historyChange: null,
    newSubmission: {
      message,
      save: () => {
        const inserted = db.insert(messages).values({
          id: message.id,
          conversation_id: conversationId,
          role: "user",
          content: userText,
          tool_calls: serializeMessageParts(message.parts),
        }).onConflictDoNothing().run();
        if (inserted.changes !== 1) {
          throw new ChatTurnResolutionError("Message ID already exists", 400);
        }
      },
    },
  };
}

function orderedConversationMessages(conversationId: string) {
  return db.query.messages.findMany({
    where: eq(messages.conversation_id, conversationId),
    orderBy: [asc(messages.created_at)],
  });
}

async function assertReplaceableHistory(
  history: { tool_calls: string | null }[],
  accessToken = "",
) {
  let readToolNames: string[] | undefined;
  for (const message of history) {
    for (const part of deserializeMessageParts(message.tool_calls) ?? []) {
      if (!isToolUIPart(part) || (part.state !== "output-available" && part.state !== "output-error" && part.state !== "approval-responded")) continue;
      if (part.state === "approval-responded" && !part.approval.approved) continue;
      const output = part.state === "output-available" ? part.output : undefined;
      const toolName = part.type === "dynamic-tool" ? part.toolName : part.type.slice(5);
      const changeTarget = getChangeTarget(toolName);
      if (hasUnknownWriteOutcome(output)) {
        throw new ChatTurnResolutionError(getUnknownWriteMessage(changeTarget), 409);
      }
      if (toolName === "web_search") continue;
      const nativeError = toolName.startsWith("mcp.") && typeof output === "object" && output !== null && "error" in output && Boolean(output.error);
      if (!nativeError && (
        typeof output === "object" &&
        output !== null &&
        (("isError" in output && output.isError === true) ||
          ("error" in output && Boolean(output.error)))
      )) {
        continue;
      }
      const meta =
        typeof output === "object" && output !== null && "_meta" in output
          ? output._meta
          : undefined;
      const operation =
        typeof meta === "object" && meta !== null && "operation" in meta
          ? meta.operation
          : undefined;
      let isWrite = operation === "write" ||
        (operation !== "read" && changeTarget !== undefined);
      if (part.type === "dynamic-tool" && toolName.startsWith("mcp.")) {
        try {
          readToolNames ??= (await listMcpToolNamesByOperation({ accessToken })).read;
        } catch {
          throw new ChatTurnResolutionError(
            "Unable to verify completed TYPO3 tool results. Continue with a new message so the saved tool results are retained.",
            409,
          );
        }
        isWrite = !readToolNames.includes(toolName.slice(4));
      }
      if ((part.state === "output-error" || part.state === "approval-responded") && !isWrite) {
        try {
          readToolNames ??= (await listMcpToolNamesByOperation({ accessToken })).read;
          isWrite = !readToolNames.includes(toolName.replace(/^mcp\./, ""));
        } catch {
          isWrite = true;
        }
      }
      if (isWrite) {
        throw new ChatTurnResolutionError(
          part.state === "output-error" || part.state === "approval-responded" || nativeError ? getUnknownWriteMessage(changeTarget) :
            "Completed TYPO3 changes cannot be retried or replaced. Continue with a new message so the saved tool results are retained.",
          409,
        );
      }
    }
  }
}
