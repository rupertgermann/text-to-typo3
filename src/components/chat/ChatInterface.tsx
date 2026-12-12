"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import {
  DefaultChatTransport,
  lastAssistantMessageIsCompleteWithApprovalResponses,
  isFileUIPart,
  isToolUIPart,
  type FileUIPart,
  type UIMessage,
} from "ai";
import { Button } from "@/components/ui/button";
import { MessageBubble } from "./MessageBubble";
import type { Message } from "@/lib/db/schema";
import { ActivitySidebar } from "./ActivitySidebar";
import {
  FilePlus2,
  ExternalLink,
  ImagePlus,
  Languages,
  Loader2,
  Newspaper,
  Paperclip,
  PanelRight,
  Pencil,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Square,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  deserializeMessageParts,
  extractMessageText,
} from "@/lib/chat-message-parts";
import { readApiErrorMessage } from "@/lib/api-client";
import { CONTEXT_WINDOW_EXCEEDED } from "@/lib/context-budget";
import { MISSING_LM_STUDIO_URL } from "@/lib/models";
import { revalidateClientQueries, serializeClientQueryKey } from "@/lib/client-query";
import {
  starterPrompts,
  type StarterPromptCategory,
} from "@/lib/starter-prompts";
import {
  getChatAutoScrollBehavior,
  isNearChatBottom,
} from "./chat-scroll";
import { derivePendingApprovals } from "@/lib/pending-approvals";
import { deriveQueuedWorkspaceChanges } from "./tool-rendering";
import {
  putTypo3File,
  type Typo3Upload,
  type Typo3UploadControls,
  type UploadStatus,
} from "./typo3-file-upload";
import { getUnknownWriteMessage, UNKNOWN_WRITE_MESSAGE } from "@/lib/mcp-outcome";

interface ChatInterfaceProps {
  initialAutoApproveWrites: boolean;
  conversationId: string;
  initialMessages: Message[];
  typo3BaseUrl: string;
}

type PendingAttachment = { file: File } | { part: FileUIPart };

const starterPromptIcons: Record<StarterPromptCategory, LucideIcon> = {
  inspection: Search,
  content: FilePlus2,
  news: Newspaper,
  translation: Languages,
};

/** Convert DB messages to UIMessage format. Only user/assistant/system roles are included. */
function toUIMessages(dbMessages: Message[]): UIMessage[] {
  const validRoles: UIMessage["role"][] = ["user", "assistant", "system"];
  return dbMessages
    .filter((m) => validRoles.includes(m.role as UIMessage["role"]))
    .map((m) => ({
      id: m.id,
      role: m.role as UIMessage["role"],
      metadata: {
        createdAt: m.created_at,
        inputTokens: m.input_tokens,
        outputTokens: m.output_tokens,
      },
      parts:
        deserializeMessageParts(m.tool_calls) ??
        [{ type: "text" as const, text: m.content }],
    }));
}

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/");
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
        return;
      }
      reject(new Error("Failed to read file"));
    };
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function createPendingAttachments(files: File[]): PendingAttachment[] {
  return files.map((file) => ({ file }));
}

function shouldContinueAfterApproval({ messages }: { messages: UIMessage[] }): boolean {
  const last = messages.at(-1);
  if (last?.role !== "assistant") return false;

  const lastStep = last.parts.findLastIndex((part) => part.type === "step-start");
  const tools = last.parts.slice(lastStep + 1).filter(isToolUIPart);
  const latest = Array.from(new Map(tools.map((part) => [part.toolCallId, part])).values());
  // The SDK skips provider-executed tools. Legacy TYPO3 decisions still need to reach the server.
  const nativeApprovals = latest.filter((part) => part.type === "dynamic-tool"
    && part.providerExecuted === true && part.toolName.startsWith("mcp.")
    && (part.state === "approval-requested" || part.state === "approval-responded"));
  if (nativeApprovals.length === 0) return lastAssistantMessageIsCompleteWithApprovalResponses({ messages });

  return nativeApprovals.some((part) => part.state === "approval-responded")
    && !latest.some((part) => part.state === "approval-requested");
}

export function ChatInterface({
  initialAutoApproveWrites,
  conversationId,
  initialMessages,
  typo3BaseUrl,
}: ChatInterfaceProps) {
  const submissionPending = useRef(false);
  const [preparing, setPreparing] = useState(false);
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [showActivity, setShowActivity] = useState(false);
  const [autoApproveWrites, setAutoApproveWrites] = useState(
    initialAutoApproveWrites,
  );
  const [savingAutoApproveWrites, setSavingAutoApproveWrites] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [uploadStatuses, setUploadStatuses] = useState<ReadonlyMap<string, UploadStatus>>(() => new Map());
  const activeUploads = useRef(new Set<string>());
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const transcriptViewportRef = useRef<HTMLDivElement>(null);
  const shouldStickToBottomRef = useRef(true);
  const submittedDraftRef = useRef<{
    regenerating: boolean;
    messages: UIMessage[];
    input: string;
    attachments: PendingAttachment[];
    editingMessageId: string | null;
  } | null>(null);
  const initialUiMessages = useMemo(
    () => toUIMessages(initialMessages),
    [initialMessages],
  );
  const {
    messages,
    status,
    error,
    clearError,
    addToolApprovalResponse,
    sendMessage,
    regenerate,
    setMessages,
    stop,
  } = useChat({
    messages: initialUiMessages,
    transport: new DefaultChatTransport({
      body: { conversationId },
    }),
    sendAutomaticallyWhen: shouldContinueAfterApproval,
    onError: (error) => {
      const draft = submittedDraftRef.current;
      if (draft && shouldRestoreDraft(error)) {
        if (isHistoryConflict(error)) shouldStickToBottomRef.current = true;
        setMessages(draft.messages);
        setInput(draft.input);
        setAttachments(draft.attachments);
        setEditingMessageId(
          error.message.includes('"completed_tool_results"')
            ? null
            : draft.editingMessageId,
        );
        submittedDraftRef.current = null;
      }
    },
    onFinish: ({ message, isError }) => {
      const draft = submittedDraftRef.current;
      if (draft?.regenerating && isError && message.parts.every((part) =>
        part.type === "step-start" ||
        ((part.type === "text" || part.type === "reasoning") && !part.text),
      )) {
        setMessages(draft.messages);
      }
      submittedDraftRef.current = null;
      const prefix = serializeClientQueryKey(["conversations"]).slice(0, -1);
      void revalidateClientQueries((key) => key.startsWith(prefix));
    },
  });

  const isLoading = status === "submitted" || status === "streaming";
  const isBusy = isLoading || preparing || savingAutoApproveWrites;
  // The SDK keeps the original transport, so pass the displayed choice with each turn.
  const turnOptions = useMemo(() => ({ body: { autoApproveWrites } }), [autoApproveWrites]);
  const lastTranscriptMessage = messages[messages.length - 1];
  // The SDK drops later messages before the transport sees an edit or retry.
  const replacementOptions = {
    body: { ...turnOptions.body, expectedLastMessageId: lastTranscriptMessage?.id },
  };
  const pendingApprovals = useMemo(
    () => derivePendingApprovals(messages),
    [messages],
  );
  const pendingApprovalToolCallIds = useMemo(
    () => new Set(pendingApprovals.map((approval) => approval.toolCallId)),
    [pendingApprovals],
  );
  const firstPendingApproval = pendingApprovals[0] ?? null;
  const earlierProposal = firstPendingApproval && firstPendingApproval.message.id !== lastTranscriptMessage?.id
    ? firstPendingApproval.message : null;
  const approvalFailed = error && lastTranscriptMessage?.role === "assistant" &&
    lastTranscriptMessage.parts.some((part) => isToolUIPart(part) && part.state === "approval-responded");
  const canSend = !isBusy && !firstPendingApproval && !approvalFailed;
  const queuedWorkspaceChanges = useMemo(
    () => deriveQueuedWorkspaceChanges(messages, typo3BaseUrl),
    [messages, typo3BaseUrl],
  );

  const uploadFile = useCallback(async (upload: Typo3Upload, file: File) => {
    if (activeUploads.current.has(upload.id)) return;
    activeUploads.current.add(upload.id);
    setUploadStatuses((current) => new Map(current).set(upload.id, { kind: "uploading" }));
    try {
      const status = await putTypo3File({ conversationId, upload, file });
      setUploadStatuses((current) => new Map(current).set(upload.id, status));
    } finally {
      activeUploads.current.delete(upload.id);
    }
  }, [conversationId]);

  const useUploadedFile = useCallback((uid: number) => {
    if (submissionPending.current || isLoading || editingMessageId) return;
    const reference = `Use TYPO3 file UID ${uid}.`;
    setInput((current) => {
      if (current.split("\n").includes(reference)) return current;
      return current.trim() ? `${current.trimEnd()}\n\n${reference}` : reference;
    });
    setComposerError(null);
    queueMicrotask(() => textareaRef.current?.focus());
  }, [editingMessageId, isLoading]);

  const uploadControls = useMemo<Typo3UploadControls>(() => ({
    statuses: uploadStatuses,
    onUpload: (upload, file) => void uploadFile(upload, file),
    onUseFile: isBusy || editingMessageId ? undefined : useUploadedFile,
  }), [editingMessageId, isBusy, uploadFile, uploadStatuses, useUploadedFile]);

  const handleTranscriptScroll = useCallback(() => {
    const viewport = transcriptViewportRef.current;
    if (!viewport) {
      return;
    }

    shouldStickToBottomRef.current = isNearChatBottom(viewport);
  }, []);

  useLayoutEffect(() => {
    const viewport = transcriptViewportRef.current;
    if (!viewport || !shouldStickToBottomRef.current) {
      return;
    }

    const top = viewport.scrollHeight;
    const behavior = getChatAutoScrollBehavior(status);
    if (behavior === "auto") {
      viewport.scrollTop = top;
      return;
    }

    viewport.scrollTo({ top, behavior });
  }, [messages, status]);

  const addFiles = (files: File[]) => {
    if (submissionPending.current || isLoading) return;
    const imageFiles = files.filter(isImageFile);
    if (imageFiles.length === 0) {
      return;
    }

    setAttachments((current) => [...current, ...createPendingAttachments(imageFiles)]);
    setComposerError(null);
  };

  const handleSubmit = async () => {
    if (submissionPending.current || !canSend) return;
    const text = input.trim();
    if (!text && attachments.length === 0) return;

    submissionPending.current = true;
    setPreparing(true);
    const currentAttachments = attachments;
    const currentText = input;
    const currentEditingMessageId = editingMessageId;

    try {
      const files: FileUIPart[] = await Promise.all(
        currentAttachments.map(async (attachment) =>
          "part" in attachment ? attachment.part : {
            type: "file" as const,
            mediaType: attachment.file.type || "application/octet-stream",
            filename: attachment.file.name,
            url: await fileToDataUrl(attachment.file),
          },
        ),
      );

      setPreparing(false);
      setInput("");
      setAttachments([]);
      setEditingMessageId(null);
      setComposerError(null);
      submittedDraftRef.current = {
        regenerating: false,
        messages,
        input: currentText,
        attachments: currentAttachments,
        editingMessageId: currentEditingMessageId,
      };

      if (currentEditingMessageId) {
        await sendMessage({
          parts: [...(text ? [{ type: "text" as const, text }] : []), ...files],
          messageId: currentEditingMessageId,
        }, replacementOptions);
        return;
      }

      if (currentText.trim()) {
        await sendMessage({
          text: currentText.trim(),
          ...(files.length > 0 ? { files } : {}),
        }, turnOptions);
        return;
      }

      await sendMessage({ files }, turnOptions);
    } catch (sendError) {
      setComposerError(
        sendError instanceof Error ? sendError.message : "Failed to send message",
      );
    } finally {
      submissionPending.current = false;
      setPreparing(false);
    }
  };

  const startEditing = (message: UIMessage) => {
    if (submissionPending.current || !canSend) return;
    setEditingMessageId(message.id);
    setInput(extractMessageText(message.parts));
    setAttachments(
      message.parts.filter(isFileUIPart).map((part) => ({ part })),
    );
    setComposerError(null);
    queueMicrotask(() => textareaRef.current?.focus());
  };

  const retryLastUserMessage = async () => {
    const lastUserMessage = messages.findLast((message) => message.role === "user");
    if (!lastUserMessage || submissionPending.current || !canSend) {
      return;
    }

    clearError();
    submittedDraftRef.current = {
      regenerating: false,
      messages, input, attachments, editingMessageId,
    };
    await sendMessage({
      parts: lastUserMessage.parts,
      messageId: lastUserMessage.id,
    }, replacementOptions);
  };

  const refreshConversation = async (denyEarlier?: UIMessage) => {
    if (submissionPending.current || isLoading) return;
    submissionPending.current = true;
    setPreparing(true);
    setComposerError(null);
    try {
      if (denyEarlier) {
        // The SDK can only answer the last message. Deny this entire saved batch in place.
        const parts = denyEarlier.parts.map((part) =>
          isToolUIPart(part) && part.state === "approval-requested"
            ? { ...part, state: "approval-responded", approval: { id: part.approval.id, approved: false } }
            : part,
        );
        const denied = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            conversationId,
            expectedLastMessageId: lastTranscriptMessage?.id,
            messageId: denyEarlier.id,
            messages: [{ ...denyEarlier, parts }],
          }),
        });
        if (!denied.ok) throw new Error(await readApiErrorMessage(denied, "Failed to deny earlier proposals"));
      }
      const response = await fetch(`/api/conversations/${conversationId}`, { cache: "no-store" });
      if (!response.ok) throw new Error(await readApiErrorMessage(response, "Failed to refresh conversation"));
      const saved = await response.json() as { messages: Message[] };
      const latest = toUIMessages(saved.messages);
      setMessages(latest);
      if (editingMessageId && !latest.some((message) => message.id === editingMessageId)) {
        setEditingMessageId(null);
        setComposerError("The message you were editing is gone. You can send your draft as a new message.");
      }
      clearError();
    } catch (error) {
      setComposerError(error instanceof Error ? error.message : "Failed to refresh conversation");
    } finally {
      submissionPending.current = false;
      setPreparing(false);
    }
  };

  const regenerateMessage = async (messageId: string) => {
    if (submissionPending.current || !canSend) return;
    submittedDraftRef.current = {
      regenerating: true,
      messages, input, attachments, editingMessageId,
    };
    await regenerate({ messageId, ...turnOptions });
  };

  const toggleAutoApproveWrites = async () => {
    if (submissionPending.current || isLoading) return;
    submissionPending.current = true;
    const nextValue = !autoApproveWrites;
    setSavingAutoApproveWrites(true);
    setComposerError(null);

    try {
      const response = await fetch(`/api/conversations/${conversationId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoApproveWrites: nextValue }),
      });

      if (!response.ok) {
        throw new Error(
          await readApiErrorMessage(
            response,
            "Failed to update auto-approve setting",
          ),
        );
      }

      const updated = await response.json() as {
        auto_approve_writes?: number | null;
      };
      setAutoApproveWrites(updated.auto_approve_writes === 1);
    } catch (toggleError) {
      setComposerError(
        toggleError instanceof Error
          ? toggleError.message
          : "Failed to update auto-approve setting",
      );
    } finally {
      submissionPending.current = false;
      setSavingAutoApproveWrites(false);
    }
  };

  const selectStarterPrompt = (prompt: string) => {
    if (submissionPending.current || isLoading) return;
    setEditingMessageId(null);
    setInput(prompt);
    setComposerError(null);
    queueMicrotask(() => textareaRef.current?.focus());
  };

  const handleToolApprovalResponse = useCallback(
    (approval: { approved: boolean; id: string; reason?: string }) => {
      if (submissionPending.current || isLoading) return;
      void addToolApprovalResponse({ ...approval, options: turnOptions });
    },
    [addToolApprovalResponse, isLoading, turnOptions],
  );

  const jumpToPendingApproval = useCallback((toolCallId: string) => {
    const target = document.getElementById(`tool-call-${toolCallId}`);
    if (!target) {
      return;
    }

    target.scrollIntoView({ block: "center", behavior: "smooth" });
  }, []);

  const removeAttachment = (index: number) => {
    if (submissionPending.current || isLoading) return;
    setAttachments((current) => {
      const next = current.filter((_, currentIndex) => currentIndex !== index);
      return next;
    });
  };

  const handleFileSelection = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    addFiles(files);
    event.currentTarget.value = "";
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (submissionPending.current || isLoading) {
      return;
    }

    const files = Array.from(event.dataTransfer.files ?? []);
    addFiles(files);
  };

  const handleSubmitEvent = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submissionPending.current || isLoading) return;
    await handleSubmit();
  };

  return (
    <div className="flex flex-1 overflow-hidden">
      <div className="flex flex-1 flex-col overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-background/60 px-4 py-3 backdrop-blur">
          <div className="min-w-0">
            {queuedWorkspaceChanges.count > 0 ? (
              queuedWorkspaceChanges.workspaceModuleUrl ? (
                <a
                  href={queuedWorkspaceChanges.workspaceModuleUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex max-w-full items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-950 shadow-sm hover:bg-amber-100 dark:border-amber-500/60 dark:bg-amber-950/40 dark:text-amber-100 dark:hover:bg-amber-950/60"
                >
                  <span className="truncate">
                    {queuedWorkspaceChanges.count}{" "}
                    {queuedWorkspaceChanges.count === 1 ? "change" : "changes"}{" "}
                    queued in workspace
                  </span>
                  <ExternalLink className="h-3 w-3 shrink-0" />
                </a>
              ) : (
                <div className="rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-950 dark:border-amber-500/60 dark:bg-amber-950/40 dark:text-amber-100">
                  {queuedWorkspaceChanges.count}{" "}
                  {queuedWorkspaceChanges.count === 1 ? "change" : "changes"}{" "}
                  queued in workspace
                </div>
              )
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={autoApproveWrites ? "default" : "outline"}
              className={autoApproveWrites ? "" : "bg-card/80"}
              onClick={() => void toggleAutoApproveWrites()}
              aria-pressed={autoApproveWrites}
              disabled={isBusy}
            >
              {savingAutoApproveWrites ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <ShieldCheck className="mr-2 h-4 w-4" />
              )}
              Auto-approve writes
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="bg-card/80"
              onClick={() => setShowActivity((open) => !open)}
            >
              <PanelRight className="mr-2 h-4 w-4" />
              Activity
            </Button>
          </div>
        </div>

        <div
          ref={transcriptViewportRef}
          className="flex-1 overflow-y-auto px-4 py-6 md:px-8"
          onScroll={handleTranscriptScroll}
        >
          <div className="mx-auto max-w-4xl space-y-5">
            {messages.length === 0 ? (
              <div className="mx-auto flex min-h-[420px] w-full max-w-3xl flex-col justify-center py-6">
                <div className="text-center">
                  <p className="text-lg font-medium text-foreground">
                    What would you like to do in TYPO3?
                  </p>
                  <p className="mt-2 text-sm leading-6 text-muted-foreground">
                    Start with a common task and adjust the prompt before sending.
                  </p>
                </div>

                <div className="mt-6 grid gap-3 sm:grid-cols-2">
                  {starterPrompts.map((starterPrompt) => {
                    const Icon = starterPromptIcons[starterPrompt.category];

                    return (
                      <button
                        key={starterPrompt.id}
                        type="button"
                        disabled={isBusy}
                        className="group flex min-h-36 flex-col rounded-lg border border-border bg-card/80 p-4 text-left shadow-sm transition-colors hover:border-primary/50 hover:bg-card focus-visible:border-ring focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
                        onClick={() => selectStarterPrompt(starterPrompt.prompt)}
                      >
                        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                          <Icon className="h-4 w-4 text-primary" />
                          {starterPrompt.title}
                        </span>
                        <span className="mt-2 text-sm leading-5 text-muted-foreground">
                          {starterPrompt.description}
                        </span>
                        <span className="mt-4 text-xs leading-5 text-muted-foreground/80">
                          {starterPrompt.prompt}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              messages.map((message) => (
                <MessageBubble
                  key={message.id}
                  message={message}
                  allowEdit={canSend}
                  allowRegenerate={
                    canSend &&
                    message.role === "assistant" &&
                    lastTranscriptMessage?.id === message.id
                  }
                  onEdit={
                    message.role === "user" ? () => startEditing(message) : undefined
                  }
                  onRegenerate={
                    message.role === "assistant"
                      ? () => regenerateMessage(message.id)
                      : undefined
                  }
                  onToolApprovalResponse={
                    isBusy || earlierProposal || message.id !== lastTranscriptMessage?.id
                      ? undefined : handleToolApprovalResponse
                  }
                  pendingApprovalToolCallIds={pendingApprovalToolCallIds}
                  typo3BaseUrl={typo3BaseUrl}
                  uploadControls={uploadControls}
                />
              ))
            )}

            {error ? (
              <div className="flex justify-start">
                <div className="max-w-[85%] rounded-2xl rounded-bl-sm border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive shadow-sm">
                  <div className="flex items-start gap-2">
                    <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
                    <div className="space-y-2">
                      <p>{getChatErrorDisplayMessage(error)}</p>
                      {isHistoryConflict(error) || approvalFailed ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => void refreshConversation()}
                          disabled={isBusy}
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                          Refresh conversation
                        </Button>
                      ) : !shouldRestoreDraft(error) && error.message !== CONTEXT_WINDOW_EXCEEDED ? (
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          onClick={() => void retryLastUserMessage()}
                          disabled={!canSend}
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                          Retry
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {status === "submitted" && (
              <div className="flex justify-start">
                <div className="flex items-center gap-2 rounded-2xl rounded-bl-sm border border-border/70 bg-card/80 px-4 py-2.5 text-sm text-muted-foreground shadow-sm">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Thinking...</span>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="border-t border-border/70 bg-background/80 px-4 py-4 backdrop-blur">
          {firstPendingApproval ? (
            <div className="mx-auto mb-3 flex max-w-3xl flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 text-sm text-amber-950 shadow-sm dark:border-amber-500/70 dark:bg-amber-950/40 dark:text-amber-100 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <div className="font-medium">
                  {earlierProposal ? "Earlier writes can only be denied. Request them again if needed." : "Write approval pending"}
                </div>
                <button
                  type="button"
                  className="mt-0.5 max-w-full truncate text-left text-xs underline decoration-amber-700/40 underline-offset-2 hover:decoration-current dark:decoration-amber-200/40"
                  onClick={() => jumpToPendingApproval(firstPendingApproval.toolCallId)}
                >
                  Jump to {firstPendingApproval.toolName}
                  {pendingApprovals.length > 1
                    ? ` and ${pendingApprovals.length - 1} more`
                    : ""}
                </button>
              </div>
              {earlierProposal ? (
                <div className="flex shrink-0 gap-2">
                  {composerError ? (
                    <Button type="button" size="sm" variant="outline" disabled={isBusy} onClick={() => void refreshConversation()}>
                      Refresh conversation
                    </Button>
                  ) : null}
                  <Button type="button" size="sm" disabled={isBusy} onClick={() => void refreshConversation(earlierProposal)}>
                    Deny earlier proposals
                  </Button>
                </div>
              ) : (
                <div className="flex shrink-0 gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={isBusy}
                    onClick={() =>
                      handleToolApprovalResponse({
                        id: firstPendingApproval.id,
                        approved: true,
                      })
                    }
                  >
                    Approve
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="border-amber-700/30 bg-background/80 text-amber-950 hover:bg-background dark:text-amber-100"
                    disabled={isBusy}
                    onClick={() =>
                      handleToolApprovalResponse({
                        id: firstPendingApproval.id,
                        approved: false,
                      })
                    }
                  >
                    Deny
                  </Button>
                </div>
              )}
            </div>
          ) : null}
          <form onSubmit={handleSubmitEvent} className="mx-auto max-w-3xl">
            <div
              className={cn(
                "rounded-[1.75rem] border bg-card/90 p-3 shadow-lg shadow-black/5",
                composerError ? "border-destructive/50" : "border-border",
              )}
              onDragOver={(event) => event.preventDefault()}
              onDrop={handleDrop}
            >
              {editingMessageId ? (
                <div className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-dashed bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  <div className="flex items-center gap-2">
                    <Pencil className="h-3.5 w-3.5" />
                    <span>Editing a previous message</span>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={isBusy}
                    onClick={() => {
                      if (submissionPending.current || isLoading) return;
                      setEditingMessageId(null);
                      setInput("");
                      setAttachments([]);
                      setComposerError(null);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              ) : null}

              {attachments.length > 0 ? (
                <div className="mb-3 flex flex-wrap gap-2">
                  {attachments.map((attachment, index) => (
                    <div
                      key={index}
                      className="flex items-center gap-2 rounded-xl border bg-muted/40 px-3 py-2 text-xs"
                    >
                      <ImagePlus className="h-4 w-4" />
                      <span className="max-w-48 truncate">
                        {"part" in attachment
                          ? attachment.part.filename ?? "Image attachment"
                          : attachment.file.name}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => removeAttachment(index)}
                        disabled={isBusy}
                        title="Remove attachment"
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}

              <textarea
                ref={textareaRef}
                value={input}
                onChange={(event) => {
                  if (submissionPending.current || isLoading) return;
                  setInput(event.target.value);
                  setComposerError(null);
                }}
                placeholder={
                  editingMessageId
                    ? "Edit your previous message..."
                    : "Message your TYPO3 assistant..."
                }
                disabled={isBusy}
                rows={2}
                className="min-h-20 w-full resize-none rounded-xl border border-input bg-transparent px-3 py-2 text-sm outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    void handleSubmit();
                  }
                }}
              />

              <div className="mt-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <input
                    ref={fileInputRef}
                    disabled={isBusy}
                    type="file"
                    accept="image/*"
                    multiple
                    className="hidden"
                    onChange={handleFileSelection}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isBusy}
                    title="Attach images"
                  >
                    <Paperclip className="h-4 w-4" />
                    Attach
                  </Button>
                </div>

                <div className="flex items-center gap-2">
                  {isLoading ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      onClick={() => {
                        void stop();
                      }}
                      title="Stop generating"
                      className="h-10 w-10 shrink-0 rounded-xl"
                    >
                      <Square className="h-4 w-4" />
                      <span className="sr-only">Stop</span>
                    </Button>
                  ) : (
                    <Button
                      type="submit"
                      size="icon"
                      disabled={!canSend || (!input.trim() && attachments.length === 0)}
                      title={
                        editingMessageId ? "Update message" : "Send message"
                      }
                      className="h-10 w-10 shrink-0 rounded-xl"
                    >
                      <Send className="h-4 w-4" />
                      <span className="sr-only">Send</span>
                    </Button>
                  )}
                </div>
              </div>

              {composerError ? (
                <div className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {composerError}
                </div>
              ) : null}
            </div>
          </form>
        </div>
      </div>

      {showActivity ? (
        <ActivitySidebar messages={messages} typo3BaseUrl={typo3BaseUrl} uploadControls={uploadControls} />
      ) : null}
    </div>
  );
}

function getChatErrorDisplayMessage(error: Error): string {
  if (error.message.includes('"approval_pending"')) {
    return "Refresh to review pending writes before sending another message. Your draft will stay in the composer.";
  }
  if (error.message.includes('"context_window_exceeded"') || error.message === CONTEXT_WINDOW_EXCEEDED) {
    return CONTEXT_WINDOW_EXCEEDED;
  }
  if (isHistoryConflict(error)) {
    return "This conversation has changed. Refresh to review the latest messages. Your draft will stay in the composer.";
  }
  const unknownStorageWrite = getUnknownWriteMessage("storage");
  if (error.message.includes(unknownStorageWrite)) return unknownStorageWrite;
  if (error.message.includes(UNKNOWN_WRITE_MESSAGE)) return UNKNOWN_WRITE_MESSAGE;
  if (error.message.includes('"missing_lm_studio_url"')) return MISSING_LM_STUDIO_URL;
  if (shouldRestoreDraft(error)) {
    return error.message.includes('"completed_tool_results"')
      ? "Completed TYPO3 changes are saved. Continue with a new message."
      : "This conversation is generating a response. Your draft is retained; send it after generation finishes.";
  }
  if (/MCP|TYPO3|conversation is generating/i.test(error.message)) {
    return error.message;
  }

  return "Model provider error. Try again or test the provider connection in Settings.";
}

function isHistoryConflict(error: Error): boolean {
  return error.message.includes('"conversation_changed"') || error.message.includes('"approval_pending"');
}

function shouldRestoreDraft(error: Error): boolean {
  return isHistoryConflict(error) ||
    error.message.includes('"context_window_exceeded"') ||
    error.message.includes('"missing_lm_studio_url"') ||
    error.message.includes('"completed_tool_results"') ||
    error.message.includes('"conversation_busy"');
}
