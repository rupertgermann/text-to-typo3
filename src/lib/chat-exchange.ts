import { asc, eq } from "drizzle-orm";
import {
  consumeStream,
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  stepCountIs,
  streamText,
  type UIMessage,
  isToolUIPart,
  getToolName,
} from "ai";
import type { AuthenticatedUserContext } from "@/lib/auth";
import { apiError, badRequest, notFound, upstreamError } from "@/lib/api-route";
import { getAgentLoopMaxSteps, getAgentLoopStepOptions, isSuccessfulWriteResult } from "@/lib/agent-loop-policy";
import { getChatErrorMessage } from "@/lib/chat-errors";
import {
  deserializeMessageParts,
  prepareMessagesForModelInput,
} from "@/lib/chat-message-parts";
import {
  ChatProviderResolutionError,
  resolveChatProvider,
} from "@/lib/chat-provider-resolution";
import {
  ChatTurnResolutionError,
  resolveChatTurn,
  type ChatTurnTrigger,
} from "@/lib/chat-turn-resolution";
import { addWebSearchTool } from "@/lib/chat-tools";
import {
  createModelTitleGenerator,
  createWriteCheckpoint,
  persistResponseMessage,
} from "@/lib/chat-turn-persistence";
import { budgetModelMessages, ContextBudgetError, getMaxOutputTokens } from "@/lib/context-budget";
import { tryAcquireConversation } from "@/lib/conversation-admission";
import { db } from "@/lib/db";
import { messages } from "@/lib/db/schema";
import { getEnv } from "@/lib/env";
import {
  getMcpTools,
  createMcpExecution,
  listMcpToolNamesByOperation,
  getTypo3McpUrl,
  getMcpAuthorization,
  normalizeNativeMcpOutput,
} from "@/lib/mcp";
import { getChangeTarget, hasUnknownWriteOutcome, unknownWriteResult } from "@/lib/mcp-outcome";
import { getResolvedUserSettings } from "@/lib/user-settings";
import { normalizeLanguageModelUsage } from "@/lib/token-usage";

const SYSTEM_PROMPT = `TYPO3 MCP operating policy:
- Use TYPO3 MCP tools when you need live data from the connected TYPO3 instance or need to change TYPO3 content.
- Before writing, read the relevant current page, record, table, or configuration context unless the user has already provided enough current data in this turn.
- Keep MCP context small: when a read, list, or search tool supports fields, limit, filters, or pagination, request only the fields and records needed for the next decision. Increase scope incrementally when the task requires it.
- If table fields, required values, relation fields, FlexForm paths, or allowed values are unclear, inspect the relevant table or FlexForm schema before writing.
- WriteTable queues TYPO3 workspace changes. These changes become live when an editor publishes them in the TYPO3 backend. Report successful record writes as queued workspace changes.
- UploadFile can add a public URL, supported online media, or raw text content to TYPO3 file storage immediately. A local file request uses UploadFile without url or content. When a file chooser is waiting, direct the user to it and wait for the upload receipt. Only use a file UID from an actual upload receipt to reference the file in a record.
- Workspace preview links are available in the relevant tool details. When the user asks how to see unpublished changes, direct them to the preview link there.
- Do not ask for extra confirmation for narrow, reversible edits the user clearly requested; rely on the app's write approval gate when present. Ask for confirmation before broad, risky, destructive, or many-record changes. If a write approval is pending, wait for the user's approve or deny response.
- When a write returns validation, missing-input, or rejected-field feedback, treat the tool output as retry guidance. Adjust from the error and available schema or context, then retry unless the output proves a real blocker.
- If a write outcome is unknown, stop. Do not retry it or assume it failed. Ask the user to check the affected TYPO3 workspace or file storage and reconcile the result in a new message.
- Do not restate or depend on WriteTable parameter mechanics beyond what the active tool description and schema provide.
- Translation workflows are experimental. Only translate, localize, or update translated TYPO3 records when the user explicitly asks for translation work, and state any uncertainty before writing.

Use Web Search when a request depends on current public information, external facts outside the TYPO3 instance, or source-backed answers. Prefer TYPO3 MCP tools over Web Search for facts about the connected TYPO3 site.`;

export async function streamChatExchange({
  auth,
  autoApproveWrites,
  conversationId,
  expectedLastMessageId,
  messageId,
  signal: requestSignal,
  trigger,
  uiMessages,
}: {
  auth: AuthenticatedUserContext;
  autoApproveWrites: boolean;
  conversationId: string;
  expectedLastMessageId?: string;
  messageId?: string;
  signal?: AbortSignal;
  trigger: ChatTurnTrigger;
  uiMessages: UIMessage[];
}): Promise<Response> {
  const release = tryAcquireConversation(auth.user.id, conversationId);
  if (!release) {
    return apiError(
      "conversation_busy",
      "This conversation is busy. Wait for the current operation to finish before sending another message.",
      409,
    );
  }
  let streaming = false;
  try {
    const userId = auth.user.id;
    const env = getEnv();

    const turn = await resolveChatTurn({
      conversationId,
      expectedLastMessageId,
      messageId,
      trigger,
      uiMessages,
      userId,
      accessToken: auth.accessToken,
    });
    if (turn.retireEarlierApproval) {
      turn.claimApproval?.("Earlier write proposals were denied after the conversation moved on.");
      return new Response(null, { status: 204 });
    }

    const retireApproval = (reason: string) => {
      const deniedIds = turn.claimApproval?.(reason) ?? [];
      return createUIMessageStreamResponse({
        stream: createUIMessageStream({
          originalMessages: uiMessages,
          execute: ({ writer }) => {
            for (const toolCallId of deniedIds) writer.write({ type: "tool-output-denied", toolCallId });
            const id = crypto.randomUUID();
            writer.write({ type: "text-start", id });
            writer.write({ type: "text-delta", id, delta: reason });
            writer.write({ type: "text-end", id });
          },
        }),
      });
    };
    // A validated denial can be saved locally even if the model cannot continue.
    const decisions = turn.continuation?.parts.flatMap((part) =>
      isToolUIPart(part) && part.state === "approval-responded" ? [part.approval.approved] : [],
    ) ?? [];
    const allDenied = decisions.length > 0 && !decisions.includes(true);
    const mcpSetupFailure = (error: unknown) => {
      const message = getChatErrorMessage(error, "mcp");
      return allDenied ? retireApproval(`Write proposals denied. ${message}`) : upstreamError(message);
    };

    const nativeApprovalNames = turn.nativeApprovalNames;
    const nativeContinuation = nativeApprovalNames.length > 0;
    let nativeReadToolNames: string[] = [];
    if (nativeContinuation) {
      try {
        const catalog = nativeApprovalNames.includes("UploadFile")
          ? null
          : await listMcpToolNamesByOperation({ accessToken: auth.accessToken });
        if (!catalog || catalog.write.includes("UploadFile")) {
          return retireApproval("Send the TYPO3 request again in a new message to create a fresh approval.");
        }
        nativeReadToolNames = catalog.read;
      } catch (error) {
        if (error instanceof ChatTurnResolutionError) return badRequest(error.message);
        return mcpSetupFailure(error);
      }
    }

    const userSettings = await getResolvedUserSettings(userId);
    const providerFailure = new AbortController();
    const signal = requestSignal
      ? AbortSignal.any([requestSignal, providerFailure.signal])
      : providerFailure.signal;
    let providerResolution;
    try {
      providerResolution = resolveChatProvider({
        envOpenAiApiKey: env.OPENAI_API_KEY,
        settings: userSettings,
        signal,
      });
    } catch (error) {
      if (error instanceof ChatProviderResolutionError) {
        if (allDenied) return retireApproval(`Write proposals denied. ${error.message}`);
        // The composer restores an unsent local draft. Other failures offer Retry on a saved message.
        if (error.code !== "missing_lm_studio_url") turn.newSubmission?.save();
        return badRequest(error.message, error.code);
      }

      throw error;
    }

    const maxSteps = getAgentLoopMaxSteps();
    const requireWriteApproval = !autoApproveWrites || turn.conversation.auto_approve_writes !== 1;

    const uploadScope = { userId, conversationId };
    // The SDK handles approvals before the first model step, outside its step history.
    let writeResolved = decisions.includes(false);
    const execution = createMcpExecution(signal, uploadScope, (receipt) => {
      checkpoint.record(receipt);
      writeResolved ||= isSuccessfulWriteResult({ toolName: getToolName(receipt), output: receipt.output });
    });
    if (nativeContinuation && providerResolution.providerKind !== "openai") {
      if (allDenied) return retireApproval("Write proposals denied. You can send a new message.");
      return badRequest("Continue the saved approval with an OpenAI model.");
    }
    let tools;
    try {
      tools = nativeContinuation
        ? {
            typo3: providerResolution.provider.tools.mcp({
              serverLabel: "typo3",
              serverUrl: getTypo3McpUrl(),
              requireApproval: "always",
              allowedTools: nativeApprovalNames,
              headers: getMcpAuthorization(auth.accessToken),
            }),
          }
        : await getMcpTools({
            sessionId: auth.session.sessionId || `token:${auth.user.id}`,
            accessToken: auth.accessToken,
            requireWriteApproval,
            execution,
          });
    } catch (error) {
      turn.newSubmission?.save();
      return mcpSetupFailure(error);
    }

    if (!nativeContinuation) tools = addWebSearchTool({ providerResolution, tools });

    if (signal.aborted) return new Response(null, { status: 204 });

    const dbMessages = await db.query.messages.findMany({
      where: eq(messages.conversation_id, conversationId),
      orderBy: [asc(messages.created_at)],
    });

    const replacement = turn.continuation ?? turn.historyChange?.userMessage;
    const originalMessages: UIMessage[] = dbMessages
      .filter((msg) => !turn.historyChange?.removeMessageIds.includes(msg.id))
      .map((msg) =>
        replacement?.id === msg.id
          ? replacement
          : {
              id: msg.id,
              role: msg.role as UIMessage["role"],
              parts: deserializeMessageParts(msg.tool_calls) ?? [
                { type: "text", text: msg.content },
              ],
            },
      );

    if (turn.newSubmission) originalMessages.push(turn.newSubmission.message);

    const checkpoint = createWriteCheckpoint(turn);
    const modelInputMessages = prepareMessagesForModelInput(originalMessages);
    const modelMessages = await convertToModelMessages(
      modelInputMessages.map((message) => ({
        role: message.role,
        parts: message.parts,
      })),
    );

    const system = [SYSTEM_PROMPT, env.TYPO3_MCP_SYSTEM_PROMPT].filter(Boolean).join("\n\n");
    const contextBudget = { contextWindow: providerResolution.contextWindow, system, tools };
    let budgetedModelMessages;
    try {
      budgetedModelMessages = budgetModelMessages(modelMessages, contextBudget);
    } catch (error) {
      if (!(error instanceof ContextBudgetError)) throw error;
      return allDenied
        ? retireApproval("Write proposals denied. This turn exceeds the model's context window. You can send a new message.")
        : badRequest(error.message, "context_window_exceeded");
    }
    if (signal.aborted) return new Response(null, { status: 204 });
    turn.newSubmission?.save();
    turn.claimApproval?.();

    const nativeApprovedParts = nativeContinuation && turn.continuation
      ? turn.continuation.parts.filter(
          (part) => part.type === "dynamic-tool" && part.toolName.startsWith("mcp.") &&
            part.state === "approval-responded" && part.approval.approved,
        )
      : [];

    // Stop new work without aborting the SDK stream that records dispatched writes.
    const result = streamText({
      model: providerResolution.model,
      maxRetries: 0,
      maxOutputTokens: getMaxOutputTokens(providerResolution.contextWindow),
      system,
      messages: budgetedModelMessages,
      onError: ({ error }) => providerFailure.abort(error),
      stopWhen: [stepCountIs(nativeContinuation ? 1 : maxSteps), () => signal.aborted || execution.hasUnknownOutcome()],
      tools,
      experimental_transform: () => new TransformStream({
        transform(chunk, controller) {
          if (nativeContinuation && chunk.type === "tool-result" && chunk.toolName.startsWith("mcp.")) {
            const name = chunk.toolName.slice(4);
            controller.enqueue({
              ...chunk,
              output: normalizeNativeMcpOutput(chunk.output, name, nativeReadToolNames.includes(name) ? "read" : "write"),
            });
          } else {
            controller.enqueue(chunk);
          }
        },
      }),
      prepareStep: ({ stepNumber, steps, messages: stepMessages }) => {
        signal.throwIfAborted();
        const stepOptions = getAgentLoopStepOptions({
          isChatCompletionsPath: providerResolution.isChatCompletionsPath,
          userText: turn.userText,
          stepNumber,
          maxSteps,
          steps,
          toolsBlocked: execution.hasPendingUpload() || execution.hasUnknownOutcome(),
          writeResolved,
        });
        return { ...stepOptions, messages: budgetModelMessages(stepMessages, contextBudget) };
      },
    });

    let streamFailed = false;
    const handleError = (error: unknown) => {
      streamFailed = true;
      if (error instanceof ContextBudgetError) return error.message;
      return getChatErrorMessage(error, "provider");
    };
    const stream = createUIMessageStream({
      originalMessages: turn.continuation
        ? originalMessages
        : undefined,
      generateId: () => checkpoint.id,
      onError: handleError,
      execute: async ({ writer }) => {
        const completedCalls = new Set<string>();
        const retainMissingNativeResults = () => {
          for (const part of nativeApprovedParts) {
            if (part.type !== "dynamic-tool" || completedCalls.has(part.toolCallId) || nativeReadToolNames.includes(part.toolName.slice(4))) continue;
            completedCalls.add(part.toolCallId);
            writer.write({
              type: "tool-output-available",
              toolCallId: part.toolCallId,
              output: unknownWriteResult(getChangeTarget(part.toolName)),
              dynamic: true,
              providerExecuted: true,
            });
          }
        };
        try {
          for await (const chunk of result.toUIMessageStream({ onError: handleError })) {
            if (chunk.type === "tool-output-available") completedCalls.add(chunk.toolCallId);
            if (chunk.type === "error" || chunk.type === "finish") retainMissingNativeResults();
            writer.write(chunk);
          }
        } finally {
          retainMissingNativeResults();
        }
      },
      onFinish: async ({ responseMessage, isAborted }) => {
        const parts = checkpoint.merge(responseMessage.parts);
        const failed = streamFailed || isAborted || signal.aborted || execution.hasUnknownOutcome() || parts.some(
          (part) => isToolUIPart(part) && part.state === "output-available" && hasUnknownWriteOutcome(part.output),
        );
        const tokenUsage = failed
          ? { inputTokens: null, outputTokens: null }
          : normalizeLanguageModelUsage(await result.totalUsage);
        const { titleGeneration } = await persistResponseMessage({
          historyChange: failed ? null : checkpoint.historyChange,
          continuationAssistantMessageId: checkpoint.savedId,
          conversation: turn.conversation,
          responseMessage: { ...responseMessage, parts },
          titleGenerator: failed
            ? undefined
            : createModelTitleGenerator(providerResolution.model),
          tokenUsage,
          userText: turn.userText,
        });

        release();
        await titleGeneration;
      },
    });
    const response = createUIMessageStreamResponse({
      stream,
      // Finish recording tool results even if the browser disconnects.
      consumeSseStream: ({ stream }) => {
        void consumeStream({ stream }).finally(release);
      },
    });
    streaming = true;
    return response;
  } catch (error) {
    if (error instanceof ChatTurnResolutionError) {
      if (error.status === 409) {
        return apiError(error.code ?? "completed_tool_results", error.message, 409);
      }
      return error.status === 404
        ? notFound(error.message)
        : badRequest(error.message);
    }

    throw error;
  } finally {
    if (!streaming) release();
  }
}
