import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { isToolUIPart, type UIMessage } from "ai";
import { db, setupTestDatabase, type TestDatabase } from "@/test/database";
import { conversations, messages, users } from "@/lib/db/schema";
import { deserializeMessageParts } from "@/lib/chat-message-parts";
import { resolveChatTurn } from "./chat-turn-resolution";
import { startFakeMcpServer } from "@/test/fake-mcp-server";
import { resetMcpCachesForTests } from "@/lib/mcp";

const USER_ID = "turn-user";

describe("chat turn resolution", () => {
  let testDatabase: TestDatabase | null = null;

  beforeEach(async () => {
    testDatabase = setupTestDatabase();
    vi.stubEnv("SESSION_SECRET", "complex_password_at_least_32_characters_long");

    await db.insert(users).values({
      id: USER_ID,
      typo3_uid: USER_ID,
      display_name: "Turn User",
    });
    await db.insert(conversations).values({
      id: "conversation-turns",
      user_id: USER_ID,
      title: "Turns",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    testDatabase?.cleanup();
    testDatabase = null;
  });

  it("stages a submitted user message until the chat accepts it", async () => {
    const turn = await resolveChatTurn({
      conversationId: "conversation-turns",
      trigger: "submit-message",
      uiMessages: [
        {
          id: "incoming-user",
          role: "user",
          parts: [{ type: "text", text: "Create a page" }],
        },
      ],
      userId: USER_ID,
    });

    expect(await orderedMessages()).toHaveLength(0);
    turn.newSubmission?.save();
    const rows = await orderedMessages();

    expect(turn.userText).toBe("Create a page");
    expect(turn.continuation).toBeNull();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("incoming-user");
    expect(rows[0]?.role).toBe("user");
    expect(rows[0]?.content).toBe("Create a page");
  });

  it.each(["WriteTable", "UploadFile", "GetPageTree", "web_search"])("protects legacy failed writes and permits read recovery for %s", async (toolName) => {
    const mcp = await startFakeMcpServer();
    vi.stubEnv("TYPO3_MCP_URL", mcp.url);
    try {
      await db.insert(messages).values([
        { id: "legacy-user", conversation_id: "conversation-turns", role: "user", content: "Question", created_at: 1 },
        { id: "legacy-assistant", conversation_id: "conversation-turns", role: "assistant", content: "", created_at: 2, tool_calls: JSON.stringify([{ type: `tool-${toolName}`, toolCallId: "legacy-error", state: "output-error", input: {}, errorText: "Connection lost" }]) },
      ]);
      const turn = resolveChatTurn({ conversationId: "conversation-turns", messageId: "legacy-assistant", trigger: "regenerate-message", uiMessages: [], userId: USER_ID });
      if (toolName === "WriteTable" || toolName === "UploadFile") {
        await expect(turn).rejects.toMatchObject({
          status: 409,
          message: expect.stringContaining(toolName === "UploadFile" ? "TYPO3 file storage" : "TYPO3 workspace"),
        });
      } else await expect(turn).resolves.toMatchObject({ historyChange: { removeMessageIds: ["legacy-assistant"] } });
      expect(await orderedMessages()).toHaveLength(2);
    } finally {
      await mcp.close();
      resetMcpCachesForTests();
    }
  });

  it("resolves regeneration without deleting the original response", async () => {
    await db.insert(messages).values([
      {
        id: "regen-user",
        conversation_id: "conversation-turns",
        role: "user",
        content: "Try again",
        tool_calls: JSON.stringify([{ type: "text", text: "Try again" }]),
        created_at: 1,
      },
      {
        id: "regen-assistant",
        conversation_id: "conversation-turns",
        role: "assistant",
        content: "Old answer",
        tool_calls: JSON.stringify([{ type: "text", text: "Old answer" }]),
        created_at: 2,
      },
    ]);

    const turn = await resolveChatTurn({
      conversationId: "conversation-turns",
      messageId: "regen-assistant",
      trigger: "regenerate-message",
      uiMessages: [
        {
          id: "regen-user",
          role: "user",
          parts: [{ type: "text", text: "Try again" }],
        },
        {
          id: "regen-assistant",
          role: "assistant",
          parts: [{ type: "text", text: "Old answer" }],
        },
      ],
      userId: USER_ID,
    });

    const rows = await orderedMessages();

    expect(turn.userText).toBe("Try again");
    expect(turn.continuation).toBeNull();
    expect(rows.map((message) => message.id)).toEqual(["regen-user", "regen-assistant"]);
  });

  it.each([false, true])("rejects incomplete or previously claimed approval batches (claimed=%s)", async (previouslyClaimed) => {
    const pending: UIMessage["parts"] = ["a", "b"].map((id) => ({
      type: "tool-WriteTable",
      toolCallId: `call-${id}`,
      state: "approval-requested",
      input: { table: "pages", data: { title: id } },
      approval: { id: `approval-${id}` },
    }));
    const decisions: UIMessage["parts"] = pending.map((part) =>
      isToolUIPart(part) && part.state === "approval-requested"
        ? { ...part, state: "approval-responded", approval: { id: part.approval.id, approved: true } }
        : part,
    );
    const stored = previouslyClaimed ? [decisions[0], pending[1]] : pending;
    await db.insert(messages).values([
      { id: "batch-user", conversation_id: "conversation-turns", role: "user", content: "Write both", created_at: 1 },
      { id: "batch-assistant", conversation_id: "conversation-turns", role: "assistant", content: "", tool_calls: JSON.stringify(stored), created_at: 2 },
    ]);
    await expect(resolveChatTurn({
      conversationId: "conversation-turns",
      trigger: "submit-message",
      userId: USER_ID,
      uiMessages: [{ id: "batch-assistant", role: "assistant", parts: previouslyClaimed ? decisions : [decisions[0], pending[1]] }],
    })).rejects.toMatchObject({ status: 400 });
    expect((await orderedMessages())[1].tool_calls).toBe(JSON.stringify(stored));
  });

  it("resolves approval continuation by updating the assistant turn", async () => {
    const approvalPart = {
      type: "tool-WriteTable",
      toolCallId: "call-write",
      state: "approval-requested",
      input: { table: "pages", data: { title: "Draft" } },
      approval: { id: "approval-1" },
    } satisfies UIMessage["parts"][number];
    const respondedPart = {
      ...approvalPart,
      state: "approval-responded",
      approval: { id: "approval-1", approved: true },
    } as UIMessage["parts"][number];

    await db.insert(messages).values([
      {
        id: "approval-user",
        conversation_id: "conversation-turns",
        role: "user",
        content: "Write this",
        tool_calls: JSON.stringify([{ type: "text", text: "Write this" }]),
        created_at: 1,
      },
      {
        id: "approval-assistant",
        conversation_id: "conversation-turns",
        role: "assistant",
        content: "",
        tool_calls: JSON.stringify([approvalPart]),
        created_at: 2,
      },
    ]);

    const turn = await resolveChatTurn({
      conversationId: "conversation-turns",
      messageId: "approval-assistant",
      trigger: "submit-message",
      uiMessages: [
        {
          id: "approval-user",
          role: "user",
          parts: [{ type: "text", text: "Write this" }],
        },
        {
          id: "approval-assistant",
          role: "assistant",
          parts: [respondedPart],
        },
      ],
      userId: USER_ID,
    });

    turn.claimApproval?.();
    const assistant = await db.query.messages.findFirst({
      where: eq(messages.id, "approval-assistant"),
    });
    const parts = deserializeMessageParts(assistant?.tool_calls);

    expect(turn.userText).toBe("Write this");
    expect(turn.continuation?.id).toBe("approval-assistant");
    expect(parts).toEqual([respondedPart]);
  });
});

function orderedMessages() {
  return db.query.messages.findMany({
    where: eq(messages.conversation_id, "conversation-turns"),
    orderBy: [asc(messages.created_at)],
  });
}
