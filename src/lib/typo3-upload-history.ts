import { isToolUIPart, type UIMessage } from "ai";
import { and, eq, sql } from "drizzle-orm";
import { deserializeMessageParts, serializeMessageParts } from "@/lib/chat-message-parts";
import { db } from "@/lib/db";
import { messages } from "@/lib/db/schema";
import { getMcpOutputMeta, unknownWriteResult } from "@/lib/mcp-outcome";
import { isRecord } from "@/lib/mcp-result-content";
import type { UploadReceipt } from "@/lib/typo3-upload";

type Part = UIMessage["parts"][number];
type UploadOutput = Extract<Part, { state: "output-available" }>;

function isUploadOutput(part: Part): part is UploadOutput {
  return isToolUIPart(part) && part.state === "output-available" &&
    (part.type === "tool-UploadFile" || (part.type === "dynamic-tool" && part.toolName === "mcp.UploadFile"));
}

function unfinishedUploadId(part: Part) {
  if (!isUploadOutput(part)) return;
  const meta = getMcpOutputMeta(part.output);
  if (meta?.outcome === "pending" && isRecord(meta.upload)) return meta.upload.id;
  if (meta?.outcome === "unknown") return meta.uploadId;
}

export function saveUploadOutcome(conversationId: string, uploadId: string, result: UploadReceipt | "unknown" | "rejected") {
  return db.transaction((tx) => {
    const candidates = tx.select({ id: messages.id, parts: messages.tool_calls }).from(messages)
      .where(and(
        eq(messages.conversation_id, conversationId),
        eq(messages.role, "assistant"),
        sql`instr(${messages.tool_calls}, ${uploadId}) > 0`,
      )).all();

    for (const candidate of candidates) {
      const parts = deserializeMessageParts(candidate.parts);
      const part = parts?.find((part) => unfinishedUploadId(part) === uploadId);
      if (!parts || !part || !isUploadOutput(part)) continue;
      const meta = getMcpOutputMeta(part.output);
      if (meta?.outcome !== (result === "unknown" ? "pending" : "unknown")) continue;

      const output = result === "unknown" ? unknownWriteResult("storage")
        : result === "rejected" ? { isError: true, content: [{ type: "text", text: "TYPO3 rejected the file upload." }] }
          : result;
      const outcome = typeof result === "string" ? result : "uploaded";
      part.output = {
        ...output,
        _meta: { operation: "write", changeTarget: "storage", approval: meta.approval, outcome, uploadId },
      };
      return tx.update(messages).set({ tool_calls: serializeMessageParts(parts) })
        .where(eq(messages.id, candidate.id)).run().changes === 1;
    }
    return false;
  });
}

// The streamed reply can still contain the chooser after the upload route recorded its result.
export function retainUploadResults(messageId: string, parts: UIMessage["parts"]): UIMessage["parts"] {
  if (!parts.some(unfinishedUploadId)) return parts;
  const message = db.select({ parts: messages.tool_calls }).from(messages).where(eq(messages.id, messageId)).get();
  const saved = deserializeMessageParts(message?.parts)?.filter(isUploadOutput);
  return parts.map((part) => {
    const id = unfinishedUploadId(part);
    if (!id || !isUploadOutput(part)) return part;
    const updated = saved?.find((candidate) => getMcpOutputMeta(candidate.output)?.uploadId === id);
    return updated ? { ...part, output: updated.output } : part;
  });
}
