import { deferred } from "@/test/deferred";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import { DefaultChatTransport, isToolUIPart, type UIMessage } from "ai";
import { Chat } from "@ai-sdk/react";
import { NextRequest } from "next/server";
import { POST } from "./route";
import { deriveQueuedWorkspaceChanges } from "@/components/chat/tool-rendering";
import { DELETE as deleteConversation } from "../conversations/[id]/route";
import * as authentication from "@/lib/auth";
import { GET as exportConversation } from "../conversations/[id]/export/route";
import { db, setupTestDatabase, type TestDatabase } from "@/test/database";
import { conversations, messages, userSettings, users } from "@/lib/db/schema";
import { deserializeMessageParts } from "@/lib/chat-message-parts";
import { encrypt } from "@/lib/crypto";
import * as chatPersistence from "@/lib/chat-turn-persistence";
import { resetMcpCachesForTests } from "@/lib/mcp";
import { startFakeMcpServer, type FakeMcpServer } from "@/test/fake-mcp-server";
import {
  createToolCallResponse,
  createTextResponse,
  startFakeOpenAICompatibleServer,
  type FakeOpenAICompatibleServer,
} from "@/test/fake-openai-compatible-server";

const LOCAL_USER_ID = "local-token-user";

describe("chat route integration", () => {
  let testDatabase: TestDatabase | null = null;
  let fakeMcp: FakeMcpServer | null = null;
  let fakeModel: FakeOpenAICompatibleServer | null = null;

  beforeEach(() => {
    testDatabase = setupTestDatabase();
    vi.stubEnv(
      "ENCRYPTION_KEY",
      "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    );
    vi.stubEnv("SESSION_SECRET", "complex_password_at_least_32_characters_long");
    vi.stubEnv("TYPO3_LOCAL_USER_NAME", "Local Test Editor");
  });

  afterEach(async () => {
    await fakeModel?.close();
    await fakeMcp?.close();
    fakeModel = null;
    fakeMcp = null;
    resetMcpCachesForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    testDatabase?.cleanup();
    testDatabase = null;
  });

  it.each(["ReadTable", "WriteTable"])("keeps a confirmed write when a later %s reuses its call ID", async (secondTool) => {
    const conversationId = "repeated-tool-id";
    let writes = 0;
    fakeMcp = await startFakeMcpServer({ toolResults: {
      get WriteTable() {
        return ++writes === 1 ? { table: "pages", uid: 123 } : { isError: true, message: "Missing title" };
      },
    } });
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      createToolCallResponse({ toolCallId: "call_0", toolName: "WriteTable", argumentsJson: JSON.stringify({ action: "create", table: "pages", data: { title: "Page" } }) }),
      createToolCallResponse({ toolCallId: "call_0", toolName: secondTool, argumentsJson: JSON.stringify({ table: "pages", uid: 123 }) }),
      createTextResponse({ text: "Finished" }),
    ] });
    await seedTokenModeConversation({ conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Pages", autoApproveWrites: true });

    const chat = new Chat({ transport: stoppableTransport(conversationId, { autoApproveWrites: true }) });
    await chat.sendMessage({ text: "Create a page" });
    expect(chat.error).toBeUndefined();
    const saved = await persistedUiMessages(conversationId);
    for (const transcript of [chat.messages, saved]) {
      const calls = transcript.at(-1)?.parts.filter(isToolUIPart) ?? [];
      expect(calls.map((part) => part.type)).toEqual(["tool-WriteTable", `tool-${secondTool}`]);
      expect(calls[0].toolCallId).not.toBe(calls[1].toolCallId);
      expect(calls[0]).toMatchObject({ state: "output-available", output: { uid: 123 } });
      expect(deriveQueuedWorkspaceChanges(transcript, fakeMcp.url).count).toBe(1);
    }
    const retry = await postChatMessages({ conversationId, messageId: saved[0].id, expectedLastMessageId: saved.at(-1)?.id, messages: [saved[0]] });
    expect(retry.status).toBe(409);
    expect(await retry.text()).toContain("completed_tool_results");
    expect(fakeMcp.toolCalls.map(({ name }) => name)).toEqual(["WriteTable", secondTool]);
  });

  it.each(["MCP result", "model reply"])("protects a write on restart while waiting for the %s", async (waitingFor) => {
    const conversationId = "interrupted";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      createToolCallResponse({ toolCallId: "create-page", toolName: "WriteTable", argumentsJson: JSON.stringify({ action: "create", table: "pages" }) }),
      createTextResponse({ text: "Created." }),
    ] });
    await seedTokenModeConversation({ conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Pages", autoApproveWrites: true });

    const paused = deferred<void>();
    const resume = deferred<void>();
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      const response = await realFetch(...args);
      if (waitingFor === "MCP result"
        ? String(args[0]).startsWith(fakeMcp!.url) && fakeMcp!.toolCalls.length === 1
        : String(args[0]).startsWith(fakeModel!.url) && fakeModel!.chatRequests.length === 2) {
        paused.resolve();
        await resume.promise;
      }
      return response;
    });
    const request = { conversationId, text: "Create a page", autoApproveWrites: true };
    const original = await postChat(request);
    const finished = original.text();
    await paused.promise;

    // Load fresh routes with their own SQLite connection and no process-local lock.
    vi.resetModules();
    const { resetDatabaseForTests } = await import("@/lib/db");
    try {
      const { GET } = await import("../conversations/[id]/route");
      const { POST: replay } = await import("./route");
      const response = await GET(new NextRequest("http://localhost/api/conversations/interrupted"), {
        params: Promise.resolve({ id: conversationId }),
      });
      const { messages: saved } = await response.json();
      expect(saved).toHaveLength(2);
      expect(JSON.parse(saved[1].tool_calls)).toMatchObject([{
        toolCallId: "create-page", state: "output-available",
        output: waitingFor === "MCP result" ? { _meta: { outcome: "unknown" } } : { uid: 123 },
      }]);
      for (const action of ["Retry", "Edit", "Regenerate"]) {
        const regenerate = action === "Regenerate";
        const retry = await replay(new NextRequest("http://localhost/api/chat", {
          method: "POST",
          body: JSON.stringify({
            conversationId,
            autoApproveWrites: true,
            expectedLastMessageId: saved.at(-1)?.id,
            messageId: saved[regenerate ? 1 : 0].id,
            trigger: regenerate ? "regenerate-message" : "submit-message",
            messages: [{ role: "user", id: saved[0].id, parts: [{ type: "text", text: action === "Edit" ? "Change it" : saved[0].content }] }],
          }),
        }));
        expect(retry.status).toBe(409);
        expect(await retry.text()).toContain(waitingFor === "MCP result" ? "Check the TYPO3 workspace" : "Completed TYPO3 changes");
      }
      expect(fakeMcp.toolCalls).toHaveLength(1);
    } finally {
      resetDatabaseForTests();
      resume.resolve();
      await finished;
    }
  });

  it.each(["provider failure", "success"])("pairs an edited request with its write before dispatch and after %s", async (outcome) => {
    const conversationId = "write-from-edit";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      createToolCallResponse({ toolCallId: "create", toolName: "WriteTable", argumentsJson: JSON.stringify({ action: "create", table: "pages" }) }),
      outcome === "success" ? createTextResponse({ text: "Created" })
        : { chunks: [{ error: { message: "Reply lost", type: "server_error", code: "server_error" } }] },
    ] });
    await seedTokenModeConversation({ conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Pages", autoApproveWrites: true });
    await db.insert(messages).values([
      { id: "original", conversation_id: conversationId, role: "user", content: "Inspect page", created_at: 1 },
      { id: "answer", conversation_id: conversationId, role: "assistant", content: "Inspected", created_at: 2 },
      { id: "other", conversation_id: conversationId, role: "user", content: "List files", created_at: 3 },
      { id: "later", conversation_id: conversationId, role: "assistant", content: "No files", created_at: 4 },
    ]);
    const before = await persistedUiMessages(conversationId);
    const realFetch = globalThis.fetch;
    let checkpoint: UIMessage[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith(fakeMcp!.url) && String(init?.body).includes('"tools/call"')) {
        checkpoint = await persistedUiMessages(conversationId);
      }
      return realFetch(input, init);
    });
    const chat = new Chat({ messages: before, transport: stoppableTransport(conversationId, { autoApproveWrites: true }) });
    const parts: UIMessage["parts"] = [{ type: "text", text: "Create a page instead" }];
    await chat.sendMessage({ messageId: "original", parts }, replacementOptions(chat));

    expect(checkpoint.slice(0, before.length)).toEqual(before);
    expect(checkpoint.at(-2)).toMatchObject({ role: "user", parts });
    expect(checkpoint.at(-1)?.parts).toMatchObject([{ toolCallId: "create", output: { _meta: { outcome: "unknown" } } }]);
    await vi.waitFor(async () => {
      const saved = await persistedUiMessages(conversationId);
      if (outcome === "success") {
        expect(saved.map((message) => message.id)).toEqual(["original", checkpoint.at(-1)?.id]);
        expect(saved[0].parts).toEqual(parts);
      } else {
        expect(saved.slice(0, -1)).toEqual(checkpoint.slice(0, -1));
      }
      expect(saved.at(-1)?.parts).toContainEqual(expect.objectContaining({
        toolCallId: "create", output: expect.objectContaining({ uid: 123 }),
      }));
    });
    expect(fakeMcp.toolCalls).toHaveLength(1);
  });

  it.each(["INSERT", "UPDATE"])("stops the queue if SQLite rejects the first write checkpoint on %s", async (operation) => {
    const conversationId = "failed-checkpoint";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [{ chunks: [
      { choices: [{ index: 0, delta: { role: "assistant", tool_calls: ["first", "queued"].map((id, index) => ({
        index, id, type: "function", function: { name: "WriteTable", arguments: JSON.stringify({ action: "create", table: "pages" }) },
      })) }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ] }] });
    await seedTokenModeConversation({ conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Pages", autoApproveWrites: true });
    db.run(sql.raw(`
      CREATE TEMP TRIGGER fail_first_save BEFORE ${operation} ON messages
      WHEN NEW.role = 'assistant' AND json_array_length(NEW.tool_calls) = 1
      BEGIN SELECT RAISE(FAIL, 'could not save checkpoint'); END;
    `));
    const request = { conversationId, text: "Create pages", autoApproveWrites: true };
    const response = await postChat(request);
    await response.text();
    expect(fakeMcp.toolCalls).toHaveLength(operation === "INSERT" ? 0 : 1);
    expect(fakeModel.chatRequests).toHaveLength(1);
    expect((await latestAssistantMessage(conversationId))?.tool_calls).toContain('"outcome":"blocked"');
  });

  it.each([false, true])("releases a stalled model request on Stop (after a completed write: %s)", async (afterWrite) => {
    const conversationId = afterWrite ? "stop-after-write" : "stop-before-headers";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      ...(afterWrite ? [createToolCallResponse({ toolCallId: "created", toolName: "WriteTable", argumentsJson: JSON.stringify({ action: "create", table: "pages" }) })] : []),
      { chunks: [], stall: "before-headers" },
      createTextResponse({ text: "New turn" }),
    ] });
    await seedTokenModeConversation({ conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Stop", autoApproveWrites: true });
    const chat = new Chat({ transport: stoppableTransport(conversationId, { autoApproveWrites: true }) });
    const sending = chat.sendMessage({ text: "Create a page" });
    await vi.waitFor(() => expect(fakeModel!.chatRequests).toHaveLength(afterWrite ? 2 : 1));
    await chat.stop();
    await sending;

    const later = await vi.waitFor(async () => {
      const response = await postChat({ conversationId, text: "New turn" });
      expect(response.status).toBe(200);
      return response;
    });
    expect(await later.text()).toContain("New turn");
    expect(fakeMcp.toolCalls).toHaveLength(afterWrite ? 1 : 0);
    if (afterWrite) {
      expect((await persistedUiMessages(conversationId))[1]?.parts).toContainEqual(
        expect.objectContaining({ toolCallId: "created", state: "output-available", output: expect.objectContaining({ uid: 123 }) }),
      );
    }
  });

  it.each(["before-headers", "after-chunks"] as const)("ends a stalled provider at its deadline without Stop (%s)", async (stall) => {
    const conversationId = `deadline-${stall}`;
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      { ...createToolCallResponse({ toolCallId: "created", toolName: "WriteTable", argumentsJson: JSON.stringify({ action: "create", table: "pages" }) }), stall },
      createTextResponse({ text: "Next prompt" }),
    ] });
    await seedTokenModeConversation({ conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Deadline", autoApproveWrites: true });
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const chat = new Chat({ transport: stoppableTransport(conversationId, { autoApproveWrites: true }) });
    const sending = chat.sendMessage({ text: "Create a page" });
    await vi.waitFor(() => expect(fakeModel!.chatRequests).toHaveLength(1));
    if (stall === "after-chunks") {
      await vi.waitFor(() => expect(chat.lastMessage?.parts).toContainEqual(
        expect.objectContaining({ toolCallId: "created", state: "output-available" }),
      ));
    }
    deadline.abort(new DOMException("Deadline expired", "TimeoutError"));
    await vi.waitFor(() => expect(chat.status).toBe("error"));
    await sending;
    expect(chat.error?.message).toContain("timed out");
    const later = await postChat({ conversationId, text: "New turn" });
    expect(later.status).toBe(200);
    expect(await later.text()).toContain("Next prompt");
    expect(fakeMcp.toolCalls).toHaveLength(stall === "after-chunks" ? 1 : 0);
  });

  it.each(["new", "edit", "regenerate", "deadline"])("retains an in-flight write and blocks queued writes on interruption (%s)", async (kind) => {
    const deadline = new AbortController();
    if (kind === "deadline") vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      { stall: kind === "new" || kind === "deadline" ? "after-chunks" : undefined, chunks: [
        { choices: [{ index: 0, delta: { role: "assistant", tool_calls: ["sent", "queued"].map((id, index) => ({
          index, id, type: "function", function: { name: "WriteTable", arguments: JSON.stringify({ action: "create", table: "pages" }) },
        })) }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ] },
      createTextResponse({ text: "New turn" }),
    ] });
    await seedTokenModeConversation({ conversationId: "stop-flight", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Stop", autoApproveWrites: true });
    if (kind === "edit" || kind === "regenerate") await db.insert(messages).values([
      { id: "stop-user", conversation_id: "stop-flight", role: "user", content: "Original question", created_at: 1 },
      { id: "stop-answer", conversation_id: "stop-flight", role: "assistant", content: "Original answer", created_at: 2 },
    ]);
    const before = await persistedUiMessages("stop-flight");
    const entered = deferred<void>();
    const resume = deferred<void>();
    const persisting = deferred<void>();
    const save = deferred<void>();
    const persist = chatPersistence.persistResponseMessage;
    vi.spyOn(chatPersistence, "persistResponseMessage").mockImplementationOnce(async (input) => {
      persisting.resolve();
      await save.promise;
      return persist(input);
    });
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await realFetch(input, init);
      if (String(input).startsWith(fakeMcp!.url) && String(init?.body).includes('"tools/call"')) {
        entered.resolve();
        await resume.promise;
        if (kind === "regenerate") {
          await response.text();
          throw new TypeError("Response lost after commit");
        }
      }
      return response;
    });
    const chat = new Chat({ transport: stoppableTransport("stop-flight", { autoApproveWrites: true }), messages: before });
    const sending = kind === "regenerate"
      ? chat.regenerate({ messageId: "stop-answer" })
      : chat.sendMessage({ ...(kind === "edit" ? { messageId: "stop-user" } : {}), text: "Create pages" }, replacementOptions(chat));
    await entered.promise;
    try {
      if (kind === "deadline") deadline.abort(new DOMException("Deadline expired", "TimeoutError"));
      else await chat.stop();
      await sending;
      expect(chat.status).toBe(kind === "deadline" ? "error" : "ready");
      expect(fakeMcp.toolCalls).toHaveLength(1);
      expect((await postChat({ conversationId: "stop-flight", text: "Too early" })).status).toBe(409);
      expect((await deleteChat("stop-flight")).status).toBe(409);
      resume.resolve();
      await persisting.promise;
      expect((await postChat({ conversationId: "stop-flight", text: "Still saving" })).status).toBe(409);
      expect((await deleteChat("stop-flight")).status).toBe(409);
    } finally {
      resume.resolve();
      save.resolve();
    }
    await vi.waitFor(async () => expect((await latestAssistantMessage("stop-flight"))?.tool_calls).toContain('"toolCallId":"queued"'));
    const saved = await persistedUiMessages("stop-flight");
    expect(saved.slice(0, before.length)).toEqual(before);
    if (kind === "edit") expect(saved.at(-2)).toMatchObject({ role: "user", parts: [{ text: "Create pages" }] });
    expect(saved.at(-1)?.parts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolCallId: "sent", state: "output-available", output: expect.objectContaining(kind === "regenerate" ? { _meta: { operation: "write", outcome: "unknown", changeTarget: "workspace" } } : { uid: 123 }) }),
      expect.objectContaining({ toolCallId: "queued", state: "output-available", output: expect.objectContaining({ _meta: { operation: "write", outcome: "blocked", changeTarget: "workspace" } }) }),
    ]));
    expect(fakeMcp.toolCalls).toHaveLength(1);
    expect(fakeModel.chatRequests).toHaveLength(1);
    const later = await vi.waitFor(async () => {
      const response = await postChat({ conversationId: "stop-flight", text: "New turn" });
      expect(response.status).toBe(200);
      return response;
    });
    await later.text();
    expect((await latestAssistantMessage("stop-flight"))?.content).toBe("New turn");
    expect((await deleteChat("stop-flight")).status).toBe(204);
  });

  it.each(["edit", "regenerate"])("preserves original history when Stop interrupts a text-only %s", async (kind) => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [{
      chunks: createTextResponse({ text: "Partial replacement" }).chunks.slice(0, 1),
      stall: "after-chunks",
    }] });
    await seedTokenModeConversation({ conversationId: "stop-history", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Stop" });
    await db.insert(messages).values([
      { id: "original-user", conversation_id: "stop-history", role: "user", content: "Original question", created_at: 1 },
      { id: "original-answer", conversation_id: "stop-history", role: "assistant", content: "Original answer", created_at: 2 },
    ]);
    const before = await persistedUiMessages("stop-history");
    const chat = new Chat({ transport: stoppableTransport("stop-history"), messages: before });
    const sending = kind === "edit"
      ? chat.sendMessage({ messageId: "original-user", text: "Changed question" }, replacementOptions(chat))
      : chat.regenerate({ messageId: "original-answer" });
    await vi.waitFor(() => expect(chat.messages.at(-1)?.parts).toContainEqual(
      expect.objectContaining({ type: "text", text: "Partial replacement" }),
    ));
    await chat.stop();
    await sending;
    await vi.waitFor(async () => expect((await latestAssistantMessage("stop-history"))?.content).toBe("Partial replacement"));
    expect((await persistedUiMessages("stop-history")).slice(0, 2)).toEqual(before);
    expect(fakeMcp.toolCalls).toHaveLength(0);
  });

  it("does not start the model when Stop occurs during tool discovery", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [] });
    await seedTokenModeConversation({ conversationId: "stop-setup", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Stop" });
    const controller = new AbortController();
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await realFetch(input, init);
      if (String(init?.body).includes('"tools/list"')) controller.abort();
      return response;
    });
    const response = await POST(new Request("http://localhost/api/chat", {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "stop-setup", messages: [{ id: "setup-user", role: "user", parts: [{ type: "text", text: "Create a page" }] }] }),
    }) as never);
    expect(response.status).toBe(204);
    expect(fakeModel.chatRequests).toHaveLength(0);
    expect(fakeMcp.toolCalls).toHaveLength(0);
    expect((await deleteChat("stop-setup")).status).toBe(204);
  });

  it.each([false, true])("rejects deletion during generation and preserves the write result when response is lost=%s", async (lostResponse) => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      createToolCallResponse({ toolCallId: "protected-write", toolName: "WriteTable", argumentsJson: JSON.stringify({ action: "create", table: "pages", data: { title: "Tracked write" } }) }),
      createTextResponse({ text: "Created with a saved result" }),
    ] });
    await seedTokenModeConversation({ conversationId: "delete-active", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Delete active", autoApproveWrites: true });
    await db.insert(conversations).values({ id: "idle", user_id: LOCAL_USER_ID, title: "Idle" });
    const entered = deferred<void>();
    const resume = deferred<void>();
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith(fakeModel!.url) && String(input).endsWith("/chat/completions")) {
        entered.resolve();
        await resume.promise;
      }
      const response = await realFetch(input, init);
      if (lostResponse && String(input).startsWith(fakeMcp!.url) && String(init?.body).includes('"tools/call"')) {
        await response.text();
        throw new TypeError("Response lost after commit");
      }
      return response;
    });
    const response = await postChat({ conversationId: "delete-active", text: "Create a page", autoApproveWrites: true });
    const finished = lostResponse ? response.body?.cancel() : response.text();
    await entered.promise;
    try {
      const rejected = await deleteChat("delete-active");
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toEqual({ error: { code: "conversation_busy", message: expect.any(String) } });
      expect(fakeMcp.toolCalls).toHaveLength(0);
      expect((await deleteChat("idle")).status).toBe(204);
      const auth = await authentication.getAuthenticatedUser();
      if (!auth) throw new Error("Expected authenticated test user");
      vi.spyOn(authentication, "getAuthenticatedUser").mockResolvedValueOnce({ ...auth, user: { ...auth.user, id: "another-user" } });
      expect((await deleteChat("delete-active")).status).toBe(404);
    } finally {
      resume.resolve();
      await finished;
    }
    await vi.waitFor(() => expect(fakeMcp!.toolCalls).toHaveLength(1));
    const saved = await latestAssistantMessage("delete-active");
    expect(saved?.tool_calls).toContain('"state":"output-available"');
    if (lostResponse) expect(saved?.tool_calls).toContain('"outcome":"unknown"');
    else expect(saved?.content).toBe("Created with a saved result");
    await vi.waitFor(async () => expect((await deleteChat("delete-active")).status).toBe(204));
    expect(await persistedUiMessages("delete-active")).toEqual([]);
  });

  it("blocks a new turn while deletion owns the conversation lookup", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [] });
    await seedTokenModeConversation({ conversationId: "delete-first", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Delete first", autoApproveWrites: true });
    const entered = deferred<void>();
    const resume = deferred<void>();
    const findFirst = db.query.conversations.findFirst.bind(db.query.conversations);
    vi.spyOn(db.query.conversations, "findFirst").mockImplementationOnce((...args) => {
      const query = findFirst(...args);
      const execute = query.execute.bind(query);
      vi.spyOn(query, "execute").mockImplementationOnce(async () => {
        const conversation = await execute();
        entered.resolve();
        await resume.promise;
        return conversation;
      });
      return query;
    });
    const deletion = deleteChat("delete-first");
    await entered.promise;
    try {
      expect((await postChat({ conversationId: "delete-first", text: "Create a page", autoApproveWrites: true })).status).toBe(409);
      expect((await deleteChat("delete-first")).status).toBe(409);
    } finally {
      resume.resolve();
      await deletion;
    }
    expect((await deletion).status).toBe(204);
    expect((await postChat({ conversationId: "delete-first", text: "Too late" })).status).toBe(404);
    expect(fakeModel.chatRequests).toEqual([]);
    expect(fakeMcp.toolCalls).toEqual([]);
    expect(await persistedUiMessages("delete-first")).toEqual([]);
  });

  it("uses the app bridge for a fresh nano turn and stops after a lost write response", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [] });
    await seedTokenModeConversation({ conversationId: "nano-bridge", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Nano", autoApproveWrites: true });
    await db.update(userSettings).set({ model_id: "gpt-5.4-nano", lmstudio_model_id: null, lmstudio_base_url: null });
    vi.stubEnv("OPENAI_API_KEY", "synthetic");
    const realFetch = globalThis.fetch;
    const providerRequests: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://api.openai.com/")) {
        providerRequests.push(String(init?.body));
        const argumentsJson = JSON.stringify({ action: "create", table: "pages" });
        const item = { type: "function_call", id: "function-item", call_id: "nano-write", name: "WriteTable", arguments: "" };
        const events = [
          { type: "response.created", response: { id: "nano-response", created_at: 1, model: "gpt-5.4-nano" } },
          { type: "response.output_item.added", output_index: 0, item },
          { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: argumentsJson },
          { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: argumentsJson, status: "completed" } },
          { type: "response.completed", response: { id: "nano-response", usage: { input_tokens: 10, output_tokens: 10 }, incomplete_details: null } },
        ];
        return new Response(events.map((value) => `data: ${JSON.stringify(value)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
      }
      const response = await realFetch(input, init);
      if (String(input).startsWith(fakeMcp!.url) && String(init?.body).includes('"tools/call"')) {
        await response.text();
        throw new TypeError("Response lost after commit");
      }
      return response;
    });
    const chat = new Chat({ transport: new DefaultChatTransport({ api: "http://localhost/api/chat", body: { conversationId: "nano-bridge", autoApproveWrites: true }, fetch: async (input, init) => POST(new Request(String(input), init) as never) }) });
    await chat.sendMessage({ text: "Create a page" });
    expect(chat.error).toBeUndefined();
    expect(fakeMcp.toolCalls, JSON.stringify(chat.messages)).toHaveLength(1);
    expect(providerRequests).toHaveLength(1);
    const wire = JSON.parse(providerRequests[0]);
    expect(wire.model).toBe("gpt-5.4-nano");
    expect(wire.tools).toEqual(expect.arrayContaining([expect.objectContaining({ type: "function", name: "WriteTable" })]));
    expect(wire.tools.some((tool: { type: string }) => tool.type === "mcp")).toBe(false);
    expect(JSON.stringify(await persistedUiMessages("nano-bridge"))).toContain('"outcome":"unknown"');
  });

  it.each(["read", "validation"])("allows recovery after a definite %s failure", async (kind) => {
    fakeMcp = await startFakeMcpServer();
    const toolName = kind === "read" ? "GetPageTree" : "WriteTable";
    const input = kind === "read" ? { startPage: 0 } : { action: "create", table: "pages" };
    const call = (toolCallId: string) => createToolCallResponse({ toolCallId, toolName, argumentsJson: JSON.stringify(input) });
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [call("failed"), call("corrected"), createTextResponse({ text: "Recovered" })] });
    await seedTokenModeConversation({ conversationId: "recoverable", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Recovery", autoApproveWrites: true });
    const realFetch = globalThis.fetch;
    let failed = false;
    vi.stubGlobal("fetch", async (request: RequestInfo | URL, init?: RequestInit) => {
      if (!failed && String(request).startsWith(fakeMcp!.url) && String(init?.body).includes('"tools/call"')) {
        failed = true;
        if (kind === "read") throw new TypeError("Read connection interrupted");
        return Response.json({ jsonrpc: "2.0", id: "rejected", error: { code: -32602, message: "Missing required field" } });
      }
      return realFetch(request, init);
    });
    const chat = new Chat({ transport: new DefaultChatTransport({ api: "http://localhost/api/chat", body: { conversationId: "recoverable", autoApproveWrites: true }, fetch: async (input, init) => POST(new Request(String(input), init) as never) }) });
    await chat.sendMessage({ text: kind === "read" ? "Read the tree" : "Create a page" });
    expect(chat.error).toBeUndefined();
    expect(fakeMcp.toolCalls).toHaveLength(1);
    expect(fakeModel.chatRequests).toHaveLength(3);
    expect(chat.lastMessage?.parts).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: "Recovered" })]));
  });

  it.each([
    { failure: "truncated HTTPS response", options: { https: true, truncateToolResponses: true } },
    { failure: "empty result", options: { toolResults: { WriteTable: {} } } },
    { failure: "partial write", options: { toolResults: { WriteTable: {
      isError: true, content: [{ type: "text", text: "Parent record created but error creating child records: Missing title" }],
    } } } },
    { failure: "inline validation after parent creation", options: { toolResults: { WriteTable: {
      isError: true, content: [{ type: "text", text: "Invalid input: Inline relation links.parent at index 0 references uid 42 which does not belong to the current parent record. Embedded relations cannot be moved between parents." }],
    } } } },
  ])("protects the first write and blocks its queued write after receiving an invalid reply ($failure)", async ({ options }) => {
    fakeMcp = await startFakeMcpServer(options);
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      { chunks: [
        { choices: [{ index: 0, delta: { role: "assistant", tool_calls: ["sent", "queued"].map((id, index) => ({
          index, id, type: "function", function: { name: "WriteTable", arguments: JSON.stringify({ action: "create", table: "pages" }) },
        })) }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ] },
      createTextResponse({ text: "Next turn" }),
    ] });
    await seedTokenModeConversation({ conversationId: "queued-writes", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Queued writes", autoApproveWrites: true });
    const transport = new DefaultChatTransport({ api: "http://localhost/api/chat", body: { conversationId: "queued-writes", autoApproveWrites: true }, fetch: async (input, init) => POST(new NextRequest(String(input), { ...init, signal: init?.signal ?? undefined })) });
    const chat = new Chat({ transport });
    await chat.sendMessage({ text: "Create two pages" });

    expect(chat.error).toBeUndefined();
    expect(fakeMcp.toolCalls).toHaveLength(1);
    expect(fakeModel.chatRequests).toHaveLength(1);
    expect(deriveQueuedWorkspaceChanges(chat.messages, fakeMcp.url).count).toBe(0);
    expect(JSON.stringify(chat.lastMessage?.parts)).toContain("The TYPO3 write outcome is unknown");
    const saved = await persistedUiMessages("queued-writes");
    expect(deriveQueuedWorkspaceChanges(saved, fakeMcp.url).count).toBe(0);
    expect(saved.at(-1)?.parts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolCallId: "sent", state: "output-available", output: expect.objectContaining({ _meta: { operation: "write", outcome: "unknown", changeTarget: "workspace" } }) }),
      expect.objectContaining({ toolCallId: "queued", state: "output-available", output: expect.objectContaining({ _meta: { operation: "write", outcome: "blocked", changeTarget: "workspace" } }) }),
    ]));
    const exported = await exportConversation(new NextRequest("http://localhost/api/conversations/queued-writes/export"), {
      params: Promise.resolve({ id: "queued-writes" }),
    });
    expect(await exported.text()).toContain("The TYPO3 write outcome is unknown");
    for (const action of ["retry", "edit", "regenerate"]) {
      const reloaded = new Chat({ transport, messages: saved });
      if (action === "regenerate") await reloaded.regenerate({ messageId: saved.at(-1)?.id, ...replacementOptions(reloaded) });
      else await reloaded.sendMessage({ messageId: saved[0].id, parts: action === "retry" ? saved[0].parts : [{ type: "text", text: "Change it" }] }, replacementOptions(reloaded));
      expect(reloaded.error?.message).toContain("Check the TYPO3 workspace");
    }
    const next = await postChat({ conversationId: "queued-writes", text: "Continue" });
    expect(next.status).toBe(200);
    expect(await next.text()).toContain("Next turn");
    expect(fakeMcp.toolCalls).toHaveLength(1);
  }, 6_500);

  it.each(["new", "edit", "regenerate"])("retains an uncertain write from a %s turn and blocks replay after reload", async (kind) => {
    fakeMcp = await startFakeMcpServer();
    const write = (id: string) => createToolCallResponse({ toolCallId: id, toolName: "WriteTable", argumentsJson: JSON.stringify({ action: "create", table: "pages", data: { title: "Lost write" } }) });
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [write("uncertain-write"), write("automatic-repeat"), createTextResponse({ text: "Repeated" })] });
    await seedTokenModeConversation({ conversationId: "uncertain", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Uncertain", autoApproveWrites: true });
    if (kind !== "new") await db.insert(messages).values([
      { id: "uncertain-user", conversation_id: "uncertain", role: "user", content: "Original question", created_at: 1 },
      { id: "original-answer", conversation_id: "uncertain", role: "assistant", content: "Original answer", created_at: 2 },
    ]);
    const before = await persistedUiMessages("uncertain");
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await realFetch(input, init);
      if (String(input).startsWith(fakeMcp!.url) && String(init?.body).includes('"tools/call"')) {
        await response.text();
        throw new TypeError("Lost response after server commit");
      }
      return response;
    });
    const transport = new DefaultChatTransport({ api: "http://localhost/api/chat", body: { conversationId: "uncertain", autoApproveWrites: true }, fetch: async (input, init) => POST(new Request(String(input), init) as never) });
    const chat = new Chat({ transport, messages: before });
    if (kind === "regenerate") await chat.regenerate({ messageId: "original-answer" });
    else if (kind === "edit") await chat.sendMessage({ messageId: "uncertain-user", text: "Create a different page" }, replacementOptions(chat));
    else await chat.sendMessage({ text: "Create a page" });
    expect(chat.error).toBeUndefined();
    expect(fakeMcp.toolCalls).toHaveLength(1);
    expect(fakeModel.chatRequests).toHaveLength(1);
    const saved = await persistedUiMessages("uncertain");
    expect(saved.slice(0, before.length)).toEqual(before);
    expect(saved.at(-1)?.parts).toEqual(expect.arrayContaining([expect.objectContaining({ state: "output-available", output: expect.objectContaining({ isError: true, _meta: expect.objectContaining({ operation: "write", outcome: "unknown" }) }) })]));
    for (const action of ["retry", "edit", "regenerate"]) {
      const reloaded = new Chat({ transport, messages: saved });
      if (action === "regenerate") await reloaded.regenerate({ messageId: saved.at(-1)?.id });
      else await reloaded.sendMessage({ messageId: saved[0].id, parts: action === "retry" ? saved[0].parts : [{ type: "text", text: "Changed request" }] }, replacementOptions(reloaded));
      expect(reloaded.error?.message).toContain("new message");
      expect(await persistedUiMessages("uncertain")).toEqual(saved);
    }
    const exported = await exportConversation(new Request("http://localhost/api/conversations/uncertain/export") as never, { params: Promise.resolve({ id: "uncertain" }) });
    expect(await exported.text()).toContain("unknown");
    expect(fakeMcp.toolCalls).toHaveLength(1);
  });

  it.each(["new", "edit", "regenerate"])("preserves completed mutations after a failed %s turn and refuses destructive replay", async (kind) => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      createToolCallResponse({ toolCallId: "completed-write", toolName: "WriteTable", argumentsJson: JSON.stringify({ action: "create", table: "pages", data: { title: "Created" } }) }),
      { chunks: [{ error: { message: "Later model failure", type: "server_error", code: "server_error" } }] },
    ] });
    await seedTokenModeConversation({ conversationId: "failed-write", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Writes", autoApproveWrites: true });
    if (kind !== "new") await db.insert(messages).values({ id: "write-user", conversation_id: "failed-write", role: "user", content: "Create a page", created_at: 1 });
    if (kind !== "new") await db.insert(messages).values({ id: "old-answer", conversation_id: "failed-write", role: "assistant", content: "Original answer", created_at: 2 });
    const before = await persistedUiMessages("failed-write");
    const response = await POST(new Request("http://localhost/api/chat", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "failed-write", autoApproveWrites: true, expectedLastMessageId: before.at(-1)?.id, trigger: kind === "regenerate" ? "regenerate-message" : "submit-message", messageId: kind === "new" ? undefined : kind === "regenerate" ? "old-answer" : "write-user", messages: kind === "new" ? [{ id: "write-user", role: "user", parts: [{ type: "text", text: "Create a page" }] }] : kind === "edit" ? [{ ...before[0], parts: [{ type: "text", text: "Changed question" }] }] : before }),
    }) as never);
    expect(await response.text()).toContain('"type":"error"');
    const saved = await persistedUiMessages("failed-write");
    expect(saved.slice(0, before.length)).toEqual(before);
    expect(saved.at(-1)?.parts).toEqual(expect.arrayContaining([expect.objectContaining({ toolCallId: "completed-write", state: "output-available" })]));
    const reloaded = new Chat({ messages: saved, transport: new DefaultChatTransport({ api: "http://localhost/api/chat", body: { conversationId: "failed-write", autoApproveWrites: true }, fetch: async (input, init) => POST(new Request(String(input), init) as never) }) });
    await reloaded.sendMessage({ messageId: "write-user", parts: saved[0].parts }, replacementOptions(reloaded));
    expect(reloaded.error?.message).toContain("new message");
    expect(await persistedUiMessages("failed-write")).toEqual(saved);
    const regenerate = await POST(new Request("http://localhost/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ conversationId: "failed-write", autoApproveWrites: true, trigger: "regenerate-message", messageId: saved.at(-1)?.id, messages: saved }) }) as never);
    expect(regenerate.status).toBe(409);
    expect(await regenerate.text()).toContain("new message");
    expect(fakeMcp.toolCalls).toHaveLength(1);
  });

  it("rejects an overlapping submission before inserting it and permits other conversations", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [createTextResponse({ text: "Answer" }), createTextResponse({ text: "Other answer" }), createTextResponse({ text: "Later answer" })] });
    await seedTokenModeConversation({ conversationId: "busy", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Busy" });
    await db.insert(conversations).values({ id: "independent", user_id: LOCAL_USER_ID, title: "Independent" });
    const responses = await Promise.all([postChat({ conversationId: "busy", text: "ALPHA" }), postChat({ conversationId: "busy", text: "BETA" }), postChat({ conversationId: "independent", text: "GAMMA" })]);
    expect(responses.map((response) => response.status)).toEqual([200, 409, 200]);
    await Promise.all(responses.map((response) => response.text()));
    expect((await persistedUiMessages("busy")).filter((message) => message.role === "user")).toHaveLength(1);
    expect(JSON.stringify(fakeModel.chatRequests)).not.toContain("BETA");
    const later = await postChat({ conversationId: "busy", text: "DELTA" });
    expect(later.status).toBe(200);
    await later.text();
  });

  it("retains partial text after provider failure", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [{ chunks: [...createTextResponse({ text: "Partial answer" }).chunks.slice(0, 1), { error: { message: "Later failure", type: "server_error", code: "server_error" } }] }] });
    await seedTokenModeConversation({ conversationId: "partial", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Partial" });
    const response = await postChat({ conversationId: "partial", text: "Question" });
    await response.text();
    expect((await latestAssistantMessage("partial"))?.content).toBe("Partial answer");
  });

  it("blocks chat for an incomplete saved LM Studio selection even with an OpenAI key", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [createTextResponse({ text: "Continued" })] });
    const conversationId = "incomplete-local";
    await seedTokenModeConversation({
      conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: "", title: "Local only",
    });
    await db.update(userSettings).set({
      model_id: "gpt-6.2-sol", lmstudio_model_id: "gpt-6.2-sol", lmstudio_base_url: null,
    });
    await db.insert(messages).values({
      conversation_id: conversationId, role: "user", content: "Synthetic local draft",
    });
    vi.stubEnv("OPENAI_API_KEY", "synthetic");
    const realFetch = globalThis.fetch;
    const outbound = vi.fn(async () => new Response(null, { status: 400 }));
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).startsWith(fakeMcp!.url) || String(input).startsWith(fakeModel!.url)
        ? realFetch(input, init) : outbound(),
    );

    const response = await postChat({ conversationId, text: "Continue the draft" });
    const body = await response.text();

    expect(outbound).not.toHaveBeenCalled();
    expect(response.status).toBe(400);
    expect(await persistedUiMessages(conversationId)).toHaveLength(1);
    expect(JSON.parse(body).error).toMatchObject({
      code: "missing_lm_studio_url", message: expect.stringMatching(/LM Studio.*URL.*another provider/i),
    });

    await db.update(userSettings).set({ lmstudio_base_url: fakeModel.url });
    const resubmitted = await postChat({ conversationId, text: "Continue the draft" });
    await resubmitted.text();
    expect((await persistedUiMessages(conversationId)).map((row) => row.parts)).toMatchObject([
      [{ text: "Synthetic local draft" }],
      [{ text: "Continue the draft" }],
      expect.arrayContaining([expect.objectContaining({ text: "Continued" })]),
    ]);
    expect(outbound).not.toHaveBeenCalled();
  });

  it.each(["WriteTable", "UploadFile"])("retires a saved hosted %s approval and accepts a fresh turn", async (name) => {
    fakeMcp = await startFakeMcpServer(name === "WriteTable" ? {
      tools: [{ name: "UploadFile", description: "Upload to storage.", inputSchema: { type: "object" } }],
    } : undefined);
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [createTextResponse({ text: "Fresh reply" })] });
    await seedTokenModeConversation({ conversationId: "legacy-hosted", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Hosted" });
    await db.update(userSettings).set({ model_id: "gpt-5.4-nano" });
    vi.stubEnv("OPENAI_API_KEY", "synthetic");
    const realFetch = globalThis.fetch;
    const hosted = vi.fn(() => { throw new Error("Unexpected hosted provider call"); });
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => (
      String(input).startsWith("https://api.openai.com/") ? hosted() : realFetch(input, init)
    ));
    const pending = {
      type: "dynamic-tool", toolName: `mcp.${name}`, state: "approval-requested",
      toolCallId: "hosted-call", input: {}, approval: { id: "hosted-approval" }, providerExecuted: true,
    } satisfies UIMessage["parts"][number];
    await db.insert(messages).values([
      { id: "hosted-user", conversation_id: "legacy-hosted", role: "user", content: "Previous request", created_at: 1 },
      { id: "hosted-assistant", conversation_id: "legacy-hosted", role: "assistant", content: "", tool_calls: JSON.stringify([pending]), created_at: 2 },
    ]);
    const chat = new Chat({
      transport: stoppableTransport("legacy-hosted"),
      messages: await persistedUiMessages("legacy-hosted"),
    });
    await chat.addToolApprovalResponse({ id: "hosted-approval", approved: name === "WriteTable" });
    await chat.sendMessage();
    expect(chat.error).toBeUndefined();
    expect(chat.lastMessage?.parts).toMatchObject([
      { state: "output-denied", toolCallId: "hosted-call" },
      { type: "text", text: expect.stringContaining("new message") },
    ]);
    expect(hosted).not.toHaveBeenCalled();
    expect(fakeMcp.toolCalls).toHaveLength(0);
    expect((await persistedUiMessages("legacy-hosted")).at(-1)?.parts).toMatchObject([
      { state: "output-denied", approval: { approved: false } },
      { type: "text", text: expect.stringContaining("new message") },
    ]);

    await db.update(userSettings).set({ model_id: "fake-typo3-model" });
    const next = await postChat({ conversationId: "legacy-hosted", text: "Fresh request" });
    expect(next.status).toBe(200);
    expect(await next.text()).toContain("Fresh reply");
    expect(JSON.stringify(fakeModel.chatRequests)).not.toContain("hosted-call");
  });

  it.each(["reload approval", "mixed read approval", "denial", "uncertain", "missing output", "provider failure"])("persists built-in MCP %s through the SDK and export", async (mode) => {
    const includeRead = mode === "mixed read approval";
    const approved = mode !== "denial";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [] });
    await seedTokenModeConversation({ conversationId: "dynamic", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Dynamic" });
    await db.update(userSettings).set({ model_id: "gpt-5.4-nano", lmstudio_model_id: null, lmstudio_base_url: null });
    vi.stubEnv("OPENAI_API_KEY", "synthetic");
    const realFetch = globalThis.fetch;
    const providerRequests: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith("https://api.openai.com/")) return realFetch(input, init);
      providerRequests.push(String(init?.body));
      if (mode === "provider failure") throw new TypeError("Lost provider response after approval");
      const item = { type: "mcp_call", status: "completed", id: "completed-item", approval_request_id: "approval-item", server_label: "typo3", name: "WriteTable", arguments: JSON.stringify({ action: "create", table: "pages", data: { title: "Created" } }), output: mode === "uncertain" || mode === "missing output" ? null : JSON.stringify({ uid: 123 }), error: mode === "uncertain" ? "Connection lost" : null };
      const events = [
        { type: "response.created", response: { id: "resp_test", created_at: 1, model: "gpt-5.4-nano" } },
        ...(approved ? [
          { type: "response.output_item.added", output_index: 1, item },
          { type: "response.output_item.done", output_index: 1, item },
        ] : []),
        { type: "response.completed", response: { id: "resp_test", usage: { input_tokens: 10, output_tokens: 10 }, incomplete_details: null } },
      ];
      return new Response(events.map((value) => `data: ${JSON.stringify(value)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
    });
    const transport = new DefaultChatTransport({ api: "http://localhost/api/chat", body: { conversationId: "dynamic" }, fetch: async (input, init) => POST(new Request(String(input), init) as never) });
    const storedParts: UIMessage["parts"] = [
      ...(includeRead ? [{ type: "dynamic-tool" as const, toolName: "mcp.GetPageTree", toolCallId: "completed-read", state: "output-available" as const, input: {}, output: { name: "GetPageTree", output: { title: "Home" } }, providerExecuted: true }] : []),
      { type: "dynamic-tool", toolName: "mcp.WriteTable", toolCallId: "approval-item", state: "approval-requested", input: { action: "create", table: "pages", data: { title: "Created" } }, approval: { id: "approval-item" }, providerExecuted: true },
    ];
    await db.insert(messages).values([
      { id: "native-user", conversation_id: "dynamic", role: "user", content: "Create a page", created_at: 1 },
      { id: "native-assistant", conversation_id: "dynamic", role: "assistant", content: "", tool_calls: JSON.stringify(storedParts), created_at: 2 },
    ]);
    const chat = new Chat({ transport, messages: await persistedUiMessages("dynamic") });
    const pending = await persistedUiMessages("dynamic");
    expect(pending.at(-1)?.id).toBe(chat.lastMessage?.id);
    expect(pending.at(-1)?.parts).toEqual(expect.arrayContaining([expect.objectContaining({ type: "dynamic-tool", state: "approval-requested" })]));
    const reloaded = includeRead ? chat : new Chat({ transport, messages: pending });
    await reloaded.addToolApprovalResponse({ id: "approval-item", approved });
    await reloaded.sendMessage();
    if (mode === "provider failure") {
      expect(reloaded.error).toBeDefined();
      await vi.waitFor(async () => expect(JSON.stringify(await persistedUiMessages("dynamic"))).toContain('"outcome":"unknown"'));
      expect(JSON.stringify(reloaded.lastMessage?.parts)).toContain('"outcome":"unknown"');
    }
    else expect(reloaded.error).toBeUndefined();
    const completed = await persistedUiMessages("dynamic");
    expect(completed).toHaveLength(2);
    expect(completed.at(-1)?.id).toBe(pending.at(-1)?.id);
    expect(providerRequests[0]).toContain(`"approve":${approved}`);
    expect(JSON.parse(providerRequests[0]).tools).toEqual([expect.objectContaining({ type: "mcp", require_approval: "always", allowed_tools: ["WriteTable"] })]);
    if (!approved) {
      expect(completed.at(-1)?.parts).toEqual(expect.arrayContaining([expect.objectContaining({ type: "dynamic-tool", approval: { id: "approval-item", approved: false } })]));
      expect(completed.at(-1)?.parts.some((part) => isToolUIPart(part) && part.state === "output-available")).toBe(false);
      return;
    }
    expect(completed.at(-1)?.parts).toEqual(expect.arrayContaining([expect.objectContaining({ type: "dynamic-tool", state: "output-available", output: expect.objectContaining(mode === "provider failure" ? { _meta: { operation: "write", outcome: "unknown", changeTarget: "workspace" } } : { name: "WriteTable" }) })]));
    const exported = await exportConversation(new Request("http://localhost/api/conversations/dynamic/export") as never, { params: Promise.resolve({ id: "dynamic" }) });
    const markdown = await exported.text();
    expect(markdown).toContain("WriteTable");
    expect(markdown).toContain(["uncertain", "missing output", "provider failure"].includes(mode) ? "unknown" : "123");
    await reloaded.sendMessage({ messageId: completed[0].id, parts: completed[0].parts }, replacementOptions(reloaded));
    expect(reloaded.error?.message).toContain("new message");
    expect(providerRequests).toHaveLength(1);
    expect(await persistedUiMessages("dynamic")).toEqual(completed);
  });

  it.each(["edit", "regenerate"])("allows %s after a completed read-only tool", async (kind) => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [createToolCallResponse({ toolCallId: "read", toolName: "GetPageTree", argumentsJson: "{}" }), createTextResponse({ text: "Read complete" }), createTextResponse({ text: "Replacement" })] });
    await seedTokenModeConversation({ conversationId: "readonly", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Read" });
    const chat = new Chat({ transport: new DefaultChatTransport({ api: "http://localhost/api/chat", body: { conversationId: "readonly" }, fetch: async (input, init) => POST(new Request(String(input), init) as never) }) });
    await chat.sendMessage({ text: "Read the page tree" });
    expect(chat.error).toBeUndefined();
    if (kind === "edit") await chat.sendMessage({ messageId: chat.messages[0].id, text: "Read it differently" }, replacementOptions(chat));
    else await chat.regenerate({ messageId: chat.lastMessage?.id });
    expect(chat.error).toBeUndefined();
    expect((await latestAssistantMessage("readonly"))?.content).toBe("Replacement");
  });

  it("regenerates appended partial text without overwriting the retained original assistant", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      { chunks: [...createTextResponse({ text: "Partial replacement" }).chunks.slice(0, 1), { error: { message: "Later failure", type: "server_error", code: "server_error" } }] },
      createTextResponse({ text: "Complete replacement" }),
    ] });
    await seedTokenModeConversation({ conversationId: "partial-replacement", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Partial" });
    await db.insert(messages).values([
      { id: "partial-user", conversation_id: "partial-replacement", role: "user", content: "Original question", created_at: 1 },
      { id: "original-assistant", conversation_id: "partial-replacement", role: "assistant", content: "Original answer", created_at: 2 },
    ]);
    const transport = new DefaultChatTransport({ api: "http://localhost/api/chat", body: { conversationId: "partial-replacement" }, fetch: async (input, init) => POST(new Request(String(input), init) as never) });
    const chat = new Chat({ messages: await persistedUiMessages("partial-replacement"), transport });
    await chat.sendMessage({ messageId: "partial-user", text: "Edited question" }, replacementOptions(chat));
    expect(chat.error).toBeDefined();
    await vi.waitFor(async () => expect(await persistedUiMessages("partial-replacement")).toHaveLength(3));
    const saved = await persistedUiMessages("partial-replacement");
    expect(saved).toHaveLength(3);
    const reloaded = new Chat({ messages: saved, transport });
    await reloaded.regenerate({ messageId: saved.at(-1)?.id });
    expect(reloaded.error).toBeUndefined();
    const completed = await persistedUiMessages("partial-replacement");
    expect(completed).toHaveLength(3);
    expect(completed[1]).toEqual(saved[1]);
    expect(completed.at(-1)?.id).toBe(reloaded.lastMessage?.id);
    expect(completed.at(-1)?.parts).toEqual(expect.arrayContaining([{ type: "text", text: "Complete replacement", state: "done" }]));
  });

  it.each([false, true])("holds the conversation through persistence and releases when persistence throws=%s", async (throws) => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [createTextResponse({ text: "First" }), createTextResponse({ text: "Later" })] });
    await seedTokenModeConversation({ conversationId: "persist-lock", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Lock" });
    const entered = deferred<void>();
    const resume = deferred<void>();
    const persist = chatPersistence.persistResponseMessage;
    vi.spyOn(chatPersistence, "persistResponseMessage").mockImplementationOnce(async (input) => {
      entered.resolve();
      await resume.promise;
      if (throws) throw new Error("Persistence failed");
      return persist(input);
    });
    const first = await postChat({ conversationId: "persist-lock", text: "First" });
    const finished = first.text().catch((error: unknown) => error);
    await entered.promise;
    const overlap = await postChat({ conversationId: "persist-lock", text: "Rejected" });
    expect(overlap.status).toBe(409);
    expect((await deleteChat("persist-lock")).status).toBe(409);
    resume.resolve();
    await finished;
    const later = await postChat({ conversationId: "persist-lock", text: "Later" });
    expect(later.status).toBe(200);
    await later.text();
    expect((await persistedUiMessages("persist-lock")).filter((message) => message.role === "user")).toHaveLength(2);
  });

  it("persists the response and releases its conversation when the client cancels the stream", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [createTextResponse({ text: "Completed in background" }), createTextResponse({ text: "Later" })] });
    await seedTokenModeConversation({ conversationId: "abort-lock", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Abort" });
    const entered = deferred<void>();
    const resume = deferred<void>();
    const realFetch = globalThis.fetch;
    let intercept = true;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/chat/completions") && intercept) {
        intercept = false;
        entered.resolve();
        await resume.promise;
      }
      return realFetch(input, init);
    });
    const response = await postChat({ conversationId: "abort-lock", text: "First" });
    await entered.promise;
    const cancelled = response.body?.cancel();
    expect((await postChat({ conversationId: "abort-lock", text: "While finishing" })).status).toBe(409);
    resume.resolve();
    await cancelled;
    await vi.waitFor(async () => expect((await latestAssistantMessage("abort-lock"))?.content).toBe("Completed in background"));
    const later = await postChat({ conversationId: "abort-lock", text: "Later" });
    expect(later.status).toBe(200);
    await later.text();
  });

  it("retains edited image parts through the API and reload, including explicit replacement", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [createTextResponse({ text: "Revised answer" }), createTextResponse({ text: "New image answer" })] });
    await seedTokenModeConversation({ conversationId: "edit-images", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Images" });
    const originalImage = { type: "file", mediaType: "image/png", filename: "original.png", url: "data:image/png;base64," + Buffer.alloc(8000).toString("base64") } satisfies UIMessage["parts"][number];
    const newImage = { ...originalImage, filename: "replacement.png", url: "data:image/png;base64,bmV3" };
    await db.insert(messages).values({ id: "image-user", conversation_id: "edit-images", role: "user", content: "Original question", tool_calls: JSON.stringify([{ type: "text", text: "Original question" }, originalImage]) });
    const transport = new DefaultChatTransport({ api: "http://localhost/api/chat", body: { conversationId: "edit-images" }, fetch: async (input, init) => POST(new Request(String(input), init) as never) });
    const chat = new Chat({ transport, messages: await persistedUiMessages("edit-images") });
    await chat.sendMessage({ messageId: "image-user", parts: [{ type: "text", text: "Revised question" }, originalImage] }, replacementOptions(chat));
    expect(chat.error).toBeUndefined();
    const saved = await persistedUiMessages("edit-images");
    expect(saved[0].parts).toEqual([{ type: "text", text: "Revised question" }, originalImage]);
    const reloaded = new Chat({ transport, messages: saved });
    await reloaded.sendMessage({ messageId: "image-user", parts: [newImage] }, replacementOptions(reloaded));
    expect(reloaded.error).toBeUndefined();
    expect((await persistedUiMessages("edit-images"))[0].parts).toEqual([newImage]);
  });

  it("hands off an approved local file without exposing TYPO3's upload ticket", async () => {
    const uploadToken = "test-private-upload-bearer";
    const uploadUrl = "https://typo3.example.test/mcp_upload";
    fakeMcp = await startFakeMcpServer({
      tools: [{ name: "UploadFile", description: "Upload to storage.", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }],
      toolResults: { UploadFile: { content: [{ type: "text", text: JSON.stringify({
        uploadUrl,
        uploadToken,
        fileName: null,
        targetFolder: "1:/user_upload/",
        validUntil: new Date(Date.now() + 60_000).toISOString(),
        instructions: `curl -H 'Authorization: Bearer ${uploadToken}' ${uploadUrl}`,
      }) }] } },
    });
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      createToolCallResponse({ toolCallId: "local-upload", toolName: "UploadFile", argumentsJson: "{}" }),
      createTextResponse({ text: "Choose a file in the tool result." }),
      createTextResponse({ text: "Still waiting for the file." }),
    ] });
    await seedTokenModeConversation({
      conversationId: "local-upload", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Local upload",
    });
    const chat = new Chat({ transport: stoppableTransport("local-upload") });
    await chat.sendMessage({ text: "Upload a local file" });
    expect(chat.error).toBeUndefined();
    expect(fakeMcp.toolCalls).toHaveLength(0);
    const pending = chat.lastMessage?.parts.find(isToolUIPart);
    if (pending?.state !== "approval-requested") throw new Error("Expected upload approval");

    await chat.addToolApprovalResponse({ id: pending.approval.id, approved: true });
    await chat.sendMessage();
    expect(chat.error).toBeUndefined();
    expect(fakeMcp.toolCalls).toEqual([{ name: "UploadFile", arguments: {} }]);
    const handoff = chat.lastMessage?.parts.find(isToolUIPart);
    expect(handoff).toMatchObject({
      state: "output-available",
      output: { _meta: { operation: "write", changeTarget: "storage", outcome: "pending",
        upload: { id: expect.any(String), fileName: null, targetFolder: "1:/user_upload/" },
      } },
    });

    await chat.sendMessage({ text: "Is the file in TYPO3 yet?" });
    expect(chat.error).toBeUndefined();
    const modelInputs = JSON.stringify(fakeModel.chatRequests.slice(1));
    const stored = JSON.stringify(await persistedUiMessages("local-upload"));
    const exported = await exportConversation(new Request("http://localhost/api/conversations/local-upload/export") as never,
      { params: Promise.resolve({ id: "local-upload" }) });
    const markdown = await exported.text();
    for (const payload of [JSON.stringify(chat.messages), stored, modelInputs, markdown]) {
      expect(payload).not.toContain(uploadToken);
      expect(payload).not.toContain(uploadUrl);
      expect(payload).not.toContain("curl");
      expect(payload).toContain("No file has been uploaded yet");
    }
    expect(modelInputs).not.toContain("_meta");
    expect(markdown).not.toContain("_meta");
    expect(fakeModel.chatRequests[1]).toMatchObject({ tool_choice: "none" });
  });

  it("keeps SDK message IDs through send, edit, regenerate and approval without reloading", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [
        createTextResponse({ text: "First answer" }),
        createTextResponse({ text: "Edited answer" }),
        createTextResponse({ text: "Regenerated answer" }),
        createToolCallResponse({ toolCallId: "sdk-write", toolName: "WriteTable", argumentsJson: JSON.stringify({ table: "pages", data: { title: "Approved" } }) }),
        createTextResponse({ text: "Write complete" }),
      ],
    });
    await seedTokenModeConversation({ conversationId: "sdk", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "SDK" });
    const chat = new Chat({
      transport: new DefaultChatTransport({
        api: "http://localhost/api/chat",
        body: { conversationId: "sdk" },
        fetch: async (input, init) => POST(new Request(String(input), init) as never),
      }),
    });
    const expectStoredIds = async () => {
      expect(chat.error).toBeUndefined();
      const stored = await persistedUiMessages("sdk");
      expect(chat.messages.map((message) => message.id)).toEqual(stored.map((message) => message.id));
    };
    await chat.sendMessage({ text: "First question" });
    await expectStoredIds();
    await chat.sendMessage({ messageId: chat.messages[0].id, text: "Edited question" }, replacementOptions(chat));
    await expectStoredIds();
    await chat.regenerate({ messageId: chat.lastMessage?.id });
    await expectStoredIds();
    expect(JSON.stringify(fakeModel.chatRequests[2])).not.toContain("Edited answer");
    await chat.sendMessage({ text: "Create a page" });
    await expectStoredIds();
    const pending = chat.lastMessage?.parts.find((part) => isToolUIPart(part) && part.state === "approval-requested");
    if (!pending || !isToolUIPart(pending) || pending.state !== "approval-requested") throw new Error("Expected pending approval");
    const assistantId = chat.lastMessage?.id;
    await chat.addToolApprovalResponse({ id: pending.approval.id, approved: true });
    await chat.sendMessage();
    await expectStoredIds();
    expect(chat.lastMessage?.id).toBe(assistantId);
    expect(fakeMcp.toolCalls).toEqual([{ name: "WriteTable", arguments: { table: "pages", data: { title: "Approved" } } }]);
  });

  it.each(["provider setup", "MCP setup", "provider stream"])("retains regeneration and edit history after %s failure", async (failure) => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [], chatStatus: 500 });
    await seedTokenModeConversation({ conversationId: "retained", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Keep history" });
    await db.insert(messages).values([
      { id: "keep-user", conversation_id: "retained", role: "user", content: "Original question", created_at: 1 },
      { id: "keep-assistant", conversation_id: "retained", role: "assistant", content: "Original answer", created_at: 2 },
    ]);
    if (failure === "provider setup") {
      vi.stubEnv("OPENAI_API_KEY", "");
      await db.update(userSettings).set({ model_id: "gpt-4o", lmstudio_model_id: null, lmstudio_base_url: null }).where(eq(userSettings.user_id, LOCAL_USER_ID));
    }
    if (failure === "MCP setup") vi.stubEnv("TYPO3_MCP_URL", `${fakeModel.url}/missing`);
    const before = await persistedUiMessages("retained");
    for (const trigger of ["regenerate-message", "submit-message"]) {
      const response = await POST(new Request("http://localhost/api/chat", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "retained", trigger, expectedLastMessageId: before.at(-1)?.id, messageId: trigger === "regenerate-message" ? "keep-assistant" : "keep-user", messages: trigger === "regenerate-message" ? before : [{ ...before[0], parts: [{ type: "text", text: "Changed question" }] }] }),
      }) as never);
      await response.text();
      expect(await persistedUiMessages("retained")).toEqual(before);
    }
  });

  it("keeps a second client from displacing pending decisions and accepts the follow-up after denial", async () => {
    const conversationId = "pending-follow-up";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      createToolCallResponse({ toolCallId: "pending", toolName: "WriteTable", argumentsJson: JSON.stringify({ table: "pages" }) }),
      createTextResponse({ text: "Cancelled." }),
      createTextResponse({ text: "Next answer." }),
    ] });
    await seedTokenModeConversation({ conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Pages", modelContextWindow: 16_000 });
    const transport = stoppableTransport(conversationId);
    const chat = new Chat({ transport });
    await chat.sendMessage({ text: "Create a page" });
    const saved = await persistedUiMessages(conversationId);
    const proposal = saved.at(-1)?.parts.find(isToolUIPart);
    if (proposal?.state !== "approval-requested") throw new Error("Expected approval");

    const blocked = await postChat({ conversationId, text: "What next?", autoApproveWrites: true });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: "approval_pending" } });
    expect(await persistedUiMessages(conversationId)).toEqual(saved);
    expect(fakeModel.chatRequests).toHaveLength(1);

    const reloaded = new Chat({ transport, messages: saved });
    await reloaded.addToolApprovalResponse({ id: proposal.approval.id, approved: false });
    await reloaded.sendMessage();
    expect(reloaded.error).toBeUndefined();
    await reloaded.sendMessage({ text: "What next?" });
    expect(reloaded.error).toBeUndefined();
    expect(reloaded.lastMessage?.parts).toContainEqual(expect.objectContaining({ text: "Next answer." }));
    expect(fakeMcp.toolCalls).toEqual([]);
  });

  it("only accepts a complete denial of a stranded batch and continues without executing it", async () => {
    const conversationId = "stranded";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [createTextResponse({ text: "Next answer." })] });
    await seedTokenModeConversation({ conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Pages", modelContextWindow: 16_000 });
    const pending = ["one", "two"].map((id) => ({
      type: "tool-WriteTable" as const, toolCallId: id, state: "approval-requested" as const,
      input: { table: "pages", data: { title: id } }, approval: { id },
    }));
    await db.insert(messages).values([
      { id: "original", conversation_id: conversationId, role: "user", content: "Create pages", created_at: 1 },
      { id: "proposal", conversation_id: conversationId, role: "assistant", content: "", tool_calls: JSON.stringify(pending), created_at: 2 },
      { id: "later", conversation_id: conversationId, role: "user", content: "What next?", created_at: 3 },
    ]);
    const before = await persistedUiMessages(conversationId);
    const decide = (...decisions: boolean[]) => postChatMessages({
      conversationId, messageId: "proposal", expectedLastMessageId: "later",
      messages: [{ id: "proposal", role: "assistant", parts: decisions.map((approved, i) => ({
        ...pending[i], state: "approval-responded", approval: { id: pending[i].approval.id, approved },
      })) }],
    });
    expect((await postChat({ conversationId, text: "Hello" })).status).toBe(409);
    expect((await decide(false)).status).toBe(400);
    expect((await decide(false, true)).status).toBe(400);
    expect(await persistedUiMessages(conversationId)).toEqual(before);
    expect((await decide(false, false)).status).toBe(204);
    const after = await persistedUiMessages(conversationId);
    expect(after[1].parts.slice(0, 2)).toMatchObject([
      { state: "output-denied", approval: { id: "one", approved: false } },
      { state: "output-denied", approval: { id: "two", approved: false } },
    ]);
    expect(after.at(-1)).toEqual(before.at(-1));
    expect(fakeModel.chatRequests).toEqual([]);
    const next = await postChat({ conversationId, text: "Hello" });
    expect(await next.text()).toContain("Next answer.");
    expect(fakeMcp.toolCalls).toEqual([]);
  });

  it.each([false, true])("claims an approval once across concurrent requests and later provider failure=%s", async (providerFails) => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [providerFails ? { chunks: [{ error: { message: "Provider failed", type: "server_error", code: "server_error" } }] } : createTextResponse({ text: "Write complete" }), createTextResponse({ text: "Next answer" })] });
    await seedTokenModeConversation({ conversationId: "approval-race", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Approval" });
    const pending = { type: "tool-WriteTable", toolCallId: "race-call", state: "approval-requested", input: { table: "pages", data: { title: "Approved" } }, approval: { id: "race-approval" } } satisfies UIMessage["parts"][number];
    await db.insert(messages).values([
      { id: "race-user", conversation_id: "approval-race", role: "user", content: "Create a page", created_at: 1 },
      { id: "race-assistant", conversation_id: "approval-race", role: "assistant", content: "", tool_calls: JSON.stringify([pending]), created_at: 2 },
    ]);
    const responded = await persistedUiMessages("approval-race", (part) => isToolUIPart(part) && part.state === "approval-requested" ? { ...part, state: "approval-responded", approval: { id: part.approval.id, approved: true } } : part);
    const request = () => postChatMessages({ conversationId: "approval-race", messageId: "race-assistant", messages: responded });
    const responses = await Promise.all([request(), request()]);
    await Promise.all(responses.map((response) => response.text()));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const completed = await latestAssistantMessage("approval-race");
    expect(deserializeMessageParts(completed?.tool_calls)).toEqual(expect.arrayContaining([expect.objectContaining({ toolCallId: "race-call", state: "output-available" })]));
    const replay = await request();
    await replay.text();
    expect(replay.status).toBe(400);
    const next = await postChat({ conversationId: "approval-race", text: "What next?" });
    await next.text();
    expect(fakeMcp.toolCalls).toHaveLength(1);
  });

  it.each(["approval ID", "tool call ID", "input", "tool name", "prior output"])("rejects approval changes to %s", async (field) => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [] });
    await seedTokenModeConversation({ conversationId: "approval-tamper", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Approval" });
    const pending = { type: "tool-WriteTable", toolCallId: "pending-call", state: "approval-requested", input: { table: "pages", data: { title: "Approved" } }, approval: { id: "pending-approval" } } satisfies UIMessage["parts"][number];
    const completed = { type: "tool-GetPageTree", toolCallId: "read-call", state: "output-available", input: {}, output: { title: "Real output" } } satisfies UIMessage["parts"][number];
    await db.insert(messages).values([
      { id: "tamper-user", conversation_id: "approval-tamper", role: "user", content: "Create a page", created_at: 1 },
      { id: "tamper-assistant", conversation_id: "approval-tamper", role: "assistant", content: "", tool_calls: JSON.stringify([completed, pending]), created_at: 2 },
    ]);
    const before = await persistedUiMessages("approval-tamper");
    const responded = await persistedUiMessages("approval-tamper", (part) => {
      if (!isToolUIPart(part) || part.type === "dynamic-tool") return part;
      if (part.state === "output-available" && field === "prior output") return { ...part, output: { title: "Forged output" } };
      if (part.state !== "approval-requested") return part;
      return {
        ...part,
        type: field === "tool name" ? "tool-DeleteTable" : part.type,
        toolCallId: field === "tool call ID" ? "unknown-call" : part.toolCallId,
        input: field === "input" ? { table: "pages", data: { title: "Injected" } } : part.input,
        state: "approval-responded",
        approval: { id: field === "approval ID" ? "unknown-approval" : part.approval.id, approved: true },
      };
    });
    const response = await postChatMessages({ conversationId: "approval-tamper", messages: responded });
    expect(response.status).toBe(400);
    expect(await persistedUiMessages("approval-tamper")).toEqual(before);
    expect(fakeMcp.toolCalls).toEqual([]);
    expect(fakeModel.chatRequests).toEqual([]);
  });

  it("rejects incoming IDs owned by another conversation without changing it", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [] });
    await seedTokenModeConversation({ conversationId: "owned", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Owned" });
    await db.insert(users).values({ id: "other-user", typo3_uid: "other-user", display_name: "Other user" });
    await db.insert(conversations).values({ id: "foreign", user_id: "other-user", title: "Private" });
    await db.insert(messages).values({ id: "foreign-message", conversation_id: "foreign", role: "user", content: "Private original" });
    const before = await persistedUiMessages("foreign");
    const incoming: UIMessage[] = [{ id: "foreign-message", role: "user", parts: [{ type: "text", text: "Overwrite" }] }];
    expect((await postChatMessages({ conversationId: "owned", messages: incoming })).status).toBe(400);
    expect((await postChatMessages({ conversationId: "owned", messageId: "foreign-message", messages: incoming })).status).toBe(404);
    expect(await persistedUiMessages("foreign")).toEqual(before);
    expect(await persistedUiMessages("owned")).toEqual([]);
  });

  it("rejects stale edits and retries before any tool or model work, then accepts a reviewed replacement", async () => {
    const conversationId = "two-tabs";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: ["First answer", "Unseen answer", "Revised answer"].map((text) => createTextResponse({ text })),
    });
    await seedTokenModeConversation({ conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Two tabs" });
    await (await postChat({ conversationId, text: "First question" })).text();
    const firstTab = await persistedUiMessages(conversationId);
    await (await postChat({ conversationId, text: "Unseen question" })).text();
    const secondTab = await persistedUiMessages(conversationId);
    expect(secondTab).toHaveLength(4);
    resetMcpCachesForTests();
    const requests = fakeMcp.requests.length;
    const edit = { ...firstTab[0], parts: [{ type: "text" as const, text: "Revised question" }] };
    const replace = (message: UIMessage, expectedLastMessageId?: string) =>
      postChatMessages({ conversationId, messageId: message.id, expectedLastMessageId, messages: [message] });

    for (const message of [edit, firstTab[0]]) {
      const stale = await replace(message, firstTab.at(-1)?.id);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: { code: "conversation_changed" } });
      expect(await persistedUiMessages(conversationId)).toEqual(secondTab);
    }
    expect(fakeMcp.requests).toHaveLength(requests);
    expect(fakeModel.chatRequests).toHaveLength(2);

    const reviewed = await replace(edit, secondTab.at(-1)?.id);
    expect(reviewed.status).toBe(200);
    await reviewed.text();
    expect(await persistedUiMessages(conversationId)).toMatchObject([
      edit,
      { role: "assistant", parts: expect.arrayContaining([expect.objectContaining({ text: "Revised answer" })]) },
    ]);
  });

  it("never infers the editor's last seen message from the server's current history", async () => {
    const conversationId = "missing-precondition";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [] });
    await seedTokenModeConversation({ conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "History" });
    await db.insert(messages).values([
      { id: "question", conversation_id: conversationId, role: "user", content: "Question", created_at: 1 },
      { id: "answer", conversation_id: conversationId, role: "assistant", content: "Answer", created_at: 2 },
    ]);
    const saved = await persistedUiMessages(conversationId);
    for (const request of [
      { trigger: "submit-message", messageId: "question" },
      { trigger: "regenerate-message" },
      { trigger: "regenerate-message", messageId: "stale-answer" },
    ]) {
      const response = await POST(new NextRequest("http://localhost/api/chat", {
        method: "POST",
        body: JSON.stringify({ conversationId, ...request, messages: [saved[0]] }),
      }));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "conversation_changed" } });
    }
    expect(await persistedUiMessages(conversationId)).toEqual(saved);
    expect(fakeMcp.requests).toEqual([]);
    expect(fakeModel.chatRequests).toEqual([]);
  });

  it("retries the initial SDK message after missing provider configuration is fixed", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [createTextResponse({ text: "Retry succeeded" })] });
    await seedTokenModeConversation({ conversationId: "sdk-retry", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Retry" });
    vi.stubEnv("OPENAI_API_KEY", "");
    await db.update(userSettings).set({ model_id: "gpt-4o", lmstudio_model_id: null, lmstudio_base_url: null }).where(eq(userSettings.user_id, LOCAL_USER_ID));
    const chat = new Chat({ transport: new DefaultChatTransport({ api: "http://localhost/api/chat", body: { conversationId: "sdk-retry" }, fetch: async (input, init) => POST(new Request(String(input), init) as never) }) });
    await chat.sendMessage({ text: "First question" });
    expect(chat.error).toBeDefined();
    const [storedUser] = await persistedUiMessages("sdk-retry");
    expect(storedUser.id).toBe(chat.messages[0].id);
    await db.update(userSettings).set({ model_id: "fake-typo3-model", lmstudio_model_id: "fake-typo3-model", lmstudio_base_url: fakeModel.url }).where(eq(userSettings.user_id, LOCAL_USER_ID));
    await chat.sendMessage({ parts: chat.messages[0].parts, messageId: chat.messages[0].id }, replacementOptions(chat));
    expect(chat.error).toBeUndefined();
    expect(chat.messages.map((message) => message.id)).toEqual((await persistedUiMessages("sdk-retry")).map((message) => message.id));
    expect(chat.messages).toHaveLength(2);
  });

  it("keeps an approval pending when provider setup fails", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [] });
    await seedTokenModeConversation({ conversationId: "approval-setup", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Approval" });
    const pending = { type: "tool-WriteTable", toolCallId: "setup-call", state: "approval-requested", input: { table: "pages", data: { title: "Approved" } }, approval: { id: "setup-approval" } } satisfies UIMessage["parts"][number];
    await db.insert(messages).values([
      { id: "setup-user", conversation_id: "approval-setup", role: "user", content: "Create a page", created_at: 1 },
      { id: "setup-assistant", conversation_id: "approval-setup", role: "assistant", content: "", tool_calls: JSON.stringify([pending]), created_at: 2 },
    ]);
    vi.stubEnv("OPENAI_API_KEY", "");
    await db.update(userSettings).set({ model_id: "gpt-4o", lmstudio_model_id: null, lmstudio_base_url: null }).where(eq(userSettings.user_id, LOCAL_USER_ID));
    const before = await persistedUiMessages("approval-setup");
    const responded = await persistedUiMessages("approval-setup", (part) => isToolUIPart(part) && part.state === "approval-requested" ? { ...part, state: "approval-responded", approval: { id: part.approval.id, approved: true } } : part);
    const response = await postChatMessages({ conversationId: "approval-setup", messages: responded });
    expect(response.status).toBe(400);
    expect(await persistedUiMessages("approval-setup")).toEqual(before);
  });

  it("commits only one replacement when two regenerations race", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [createTextResponse({ text: "First replacement" }), createTextResponse({ text: "Second replacement" })] });
    await seedTokenModeConversation({ conversationId: "regen-race", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Regeneration" });
    await db.insert(messages).values([
      { id: "regen-race-user", conversation_id: "regen-race", role: "user", content: "Try again", created_at: 1 },
      { id: "regen-race-assistant", conversation_id: "regen-race", role: "assistant", content: "Original", created_at: 2 },
    ]);
    const history = await persistedUiMessages("regen-race");
    const request = () => POST(new Request("http://localhost/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ conversationId: "regen-race", trigger: "regenerate-message", messageId: "regen-race-assistant", messages: history }) }) as never);
    const responses = await Promise.all([request(), request()]);
    await Promise.allSettled(responses.map((response) => response.text()));
    expect((await persistedUiMessages("regen-race")).filter((message) => message.role === "assistant")).toHaveLength(1);
  });

  it("rejects unauthenticated OAuth-mode chat requests", async () => {
    vi.stubEnv("TYPO3_BASE_URL", "https://typo3.example.test");
    vi.stubEnv("TYPO3_MCP_URL", "");
    vi.stubEnv("TYPO3_MCP_ACCESS_TOKEN", "");

    const response = await POST(
      new Request("http://localhost/api/chat", {
        method: "POST",
        body: JSON.stringify({
          conversationId: "missing",
          messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Hi" }] }],
        }),
      }) as never,
    );

    expect(response.status).toBe(401);
  });

  it("streams a tool-call response through fake model and MCP servers in token mode", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [
        createToolCallResponse({
          toolCallId: "call-page-tree",
          toolName: "GetPageTree",
          argumentsJson: "{}",
        }),
        createTextResponse({
          text: "The TYPO3 page tree starts with Home.",
          usage: { inputTokens: 42, outputTokens: 9 },
        }),
      ],
      models: [{ id: "fake-typo3-model", context_length: 4096 }],
    });

    vi.stubEnv("TYPO3_BASE_URL", "https://typo3.example.test");
    vi.stubEnv("TYPO3_MCP_URL", fakeMcp.url);
    vi.stubEnv("TYPO3_MCP_ACCESS_TOKEN", "test-mcp-token");

    await db.insert(users).values({
      id: LOCAL_USER_ID,
      typo3_uid: LOCAL_USER_ID,
      display_name: "Local Test Editor",
    });
    await db.insert(conversations).values({
      id: "conversation-1",
      user_id: LOCAL_USER_ID,
      title: "New conversation",
    });
    await db.insert(userSettings).values({
      user_id: LOCAL_USER_ID,
      model_id: "fake-typo3-model",
      model_context_window: 4096,
      lmstudio_model_id: "fake-typo3-model",
      lmstudio_base_url: fakeModel.url,
    });
    await db.insert(messages).values({
      id: "previous-user-message",
      conversation_id: "conversation-1",
      role: "user",
      content: "Show me the page tree",
      tool_calls: JSON.stringify([
        { type: "text", text: "Show me the page tree" },
      ]),
    });

    const response = await POST(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "conversation-1",
          messages: [
            {
              id: "user-message",
              role: "user",
              parts: [{ type: "text", text: "Read the page tree" }],
            },
          ],
        }),
      }) as never,
    );

    expect(response.status).toBe(200);
    const streamBody = await response.text();

    const rows = await db.query.messages.findMany({
      where: eq(messages.conversation_id, "conversation-1"),
      orderBy: [asc(messages.created_at)],
    });
    const assistant = rows.findLast((message) => message.role === "assistant");
    const localUser = await db.query.users.findFirst({
      where: eq(users.id, LOCAL_USER_ID),
    });

    expect(streamBody).toContain("The TYPO3 page tree starts with Home.");
    expect(localUser?.display_name).toBe("Local Test Editor");
    expect(fakeModel.chatRequests).toMatchObject([
      { stream: true },
      { stream: true },
      { messages: expect.arrayContaining([expect.objectContaining({ content: expect.stringContaining("conversation title") })]) },
    ]);
    expect(fakeModel.modelsRequests).toHaveLength(0);
    expect(fakeMcp.toolCalls).toEqual([
      { name: "GetPageTree", arguments: {} },
    ]);
    expect(assistant?.content).toBe("The TYPO3 page tree starts with Home.");
    expect(assistant?.input_tokens).toBe(42);
    expect(assistant?.output_tokens).toBe(9);
    expect(JSON.stringify(deserializeMessageParts(assistant?.tool_calls))).toContain(
      "GetPageTree",
    );
  });

  it("persists null token usage when the provider reports no usage", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [createTextResponse({ text: "Usage was not reported." })],
      models: [{ id: "fake-typo3-model", context_length: 4096 }],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-no-usage",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
    });

    const response = await postChat({
      conversationId: "conversation-no-usage",
      text: "Answer without usage",
    });

    expect(response.status).toBe(200);
    await response.text();

    const assistant = await latestAssistantMessage("conversation-no-usage");
    expect(assistant?.content).toBe("Usage was not reported.");
    expect(assistant?.input_tokens).toBeNull();
    expect(assistant?.output_tokens).toBeNull();
  });

  it.each([
    { contextWindow: 4096, outputTokens: 512 },
    { contextWindow: 128000, outputTokens: 4096 },
  ])("retains a short exchange and reserves reply space on a $contextWindow-token model", async ({ contextWindow, outputTokens }) => {
    const conversationId = "short-history";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [
        createTextResponse({ text: "The page is Home." }),
        createTextResponse({ text: "Yes." }),
      ],
    });
    await seedTokenModeConversation({
      conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url,
      modelContextWindow: contextWindow, title: "Pages",
    });

    await (await postChat({ conversationId, text: "Which page?" })).text();
    await (await postChat({ conversationId, text: "Is it published?" })).text();

    expect(fakeModel.chatRequests[1]).toMatchObject({
      messages: [
        { role: "system" },
        { role: "user", content: "Which page?" },
        { role: "assistant", content: "The page is Home." },
        { role: "user", content: "Is it published?" },
      ],
      max_tokens: outputTokens,
    });
  });

  it("rejects a turn that cannot fit alongside instructions and tools without saving it", async () => {
    const conversationId = "over-budget";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [] });
    await seedTokenModeConversation({
      conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url,
    });

    const response = await postChat({ conversationId, text: "x".repeat(4200) });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatchObject({
      code: "context_window_exceeded",
      message: expect.stringMatching(/shorten.*larger context/i),
    });
    expect(fakeModel.chatRequests).toEqual([]);
    expect(await persistedUiMessages(conversationId)).toEqual([]);
  });

  it.each(["context limit", "missing provider", "MCP outage"])("allows a denial and a fresh turn when blocked by %s", async (failure) => {
    const conversationId = "large-denial";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      createToolCallResponse({
        toolCallId: "pending", toolName: "WriteTable",
        argumentsJson: JSON.stringify({ table: "pages", data: { title: "Page", description: "A".repeat(900) } }),
      }),
      createTextResponse({ text: "Next answer." }),
    ] });
    await seedTokenModeConversation({
      conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Pages", modelContextWindow: 4096,
    });
    const chat = new Chat({ transport: stoppableTransport(conversationId) });
    await chat.sendMessage({ text: failure === "context limit" ? "Create a page " + "A".repeat(1200) : "Create a page" });
    const proposal = chat.lastMessage?.parts.find(isToolUIPart);
    if (proposal?.state !== "approval-requested") throw new Error("Expected approval");

    const reason = failure === "missing provider" ? "Keep the old page." : undefined;
    if (failure === "missing provider") await db.update(userSettings).set({ lmstudio_base_url: null });
    if (failure === "MCP outage") {
      resetMcpCachesForTests();
      vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    }
    await chat.addToolApprovalResponse({ id: proposal.approval.id, approved: false, reason });
    await chat.sendMessage();

    expect(chat.error).toBeUndefined();
    expect(chat.lastMessage?.parts.find(isToolUIPart)).toMatchObject({ state: "output-denied" });
    expect((await persistedUiMessages(conversationId)).at(-1)?.parts.find(isToolUIPart)).toMatchObject({
      state: "output-denied", approval: { approved: false, ...(reason ? { reason } : {}) },
    });
    expect(fakeModel.chatRequests).toHaveLength(1);
    if (failure === "missing provider") await db.update(userSettings).set({ lmstudio_base_url: fakeModel.url });
    if (failure === "MCP outage") vi.unstubAllGlobals();
    await chat.sendMessage({ text: "What next?" });
    expect(chat.lastMessage?.parts).toContainEqual(expect.objectContaining({ text: "Next answer." }));
    expect(fakeMcp.toolCalls).toEqual([]);
  });

  it.each([true, false])("keeps an oversized batch pending if any write is approved (all approved: %s)", async (allApproved) => {
    const conversationId = "large-approval";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [] });
    await seedTokenModeConversation({
      conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Pages",
    });
    const pending = ["one", "two"].map((id) => ({
      type: "tool-WriteTable", toolCallId: id, state: "approval-requested",
      input: { table: "pages", data: { description: "x".repeat(7000) } }, approval: { id },
    } as const));
    await db.insert(messages).values([
      { id: "question", conversation_id: conversationId, role: "user", content: "Create a page", created_at: 1 },
      { id: "reply", conversation_id: conversationId, role: "assistant", content: "", tool_calls: JSON.stringify(pending), created_at: 2 },
    ]);
    const before = await persistedUiMessages(conversationId);
    const response = await postChatMessages({
      conversationId,
      messages: [{ ...before[1], parts: pending.map((part, index) => ({
        ...part, state: "approval-responded",
        approval: { id: part.approval.id, approved: allApproved || index === 1 },
      })) }],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "context_window_exceeded" } });
    expect(await persistedUiMessages(conversationId)).toEqual(before);
    expect(fakeMcp.toolCalls).toEqual([]);
    expect(fakeModel.chatRequests).toEqual([]);
  });

  it("stops before another model call when a new tool result makes the current turn too large", async () => {
    const conversationId = "large-result";
    const records = "x".repeat(16000);
    fakeMcp = await startFakeMcpServer({ toolResults: { ReadTable: { records } } });
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [
        createToolCallResponse({ toolCallId: "read", toolName: "ReadTable", argumentsJson: "{}" }),
        createTextResponse({ text: "Unexpected second call" }),
      ],
    });
    await seedTokenModeConversation({
      conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Pages",
    });

    const response = await postChat({ conversationId, text: "List all records" });
    const stream = await response.text();

    expect(fakeModel.chatRequests).toHaveLength(1);
    expect(stream).toMatch(/fewer records.*larger context/i);
    expect((await latestAssistantMessage(conversationId))?.tool_calls).toContain(records);
  });

  it("budgets oversized tool history out of the model request without changing persisted rows", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [createTextResponse({ text: "Budgeted answer." })],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-budget",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
    });
    const hugeToolOutput = "very-large-tool-output ".repeat(1000);
    await db.insert(messages).values({
      id: "old-user-message",
      conversation_id: "conversation-budget",
      role: "user",
      content: "Read many old rows",
      tool_calls: JSON.stringify([{ type: "text", text: "Read many old rows" }]),
    });
    await db.insert(messages).values({
      id: "old-assistant-tool-output",
      conversation_id: "conversation-budget",
      role: "assistant",
      content: "",
      tool_calls: JSON.stringify([
        {
          type: "tool-ReadTable",
          toolCallId: "call-huge-read",
          state: "output-available",
          input: { table: "tt_content" },
          output: { records: hugeToolOutput },
        },
      ]),
    });

    const response = await postChat({
      conversationId: "conversation-budget",
      text: "Newest question should stay",
    });

    expect(response.status).toBe(200);
    await response.text();

    const firstModelRequest = fakeModel.chatRequests[0] as {
      messages?: unknown[];
    };
    const requestPayload = JSON.stringify(firstModelRequest.messages);
    const persistedHugeMessage = await db.query.messages.findFirst({
      where: eq(messages.id, "old-assistant-tool-output"),
    });

    expect(firstModelRequest.messages).toMatchObject([
      { role: "system" },
      { role: "user", content: "Read many old rows" },
      { role: "assistant", tool_calls: [{ id: "call-huge-read" }] },
      { role: "tool", tool_call_id: "call-huge-read", content: expect.stringContaining("condensed") },
      { role: "user", content: "Newest question should stay" },
    ]);
    expect(requestPayload).not.toContain("very-large-tool-output");
    expect(fakeModel.modelsRequests).toHaveLength(0);
    expect(persistedHugeMessage?.tool_calls).toContain("very-large-tool-output");
  });

  it("regenerates only the latest assistant response for the preceding user turn", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [createTextResponse({ text: "Regenerated answer." })],
      models: [{ id: "fake-typo3-model", context_length: 4096 }],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-regenerate",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
    });
    await db.insert(messages).values({
      id: "regen-user-message",
      conversation_id: "conversation-regenerate",
      role: "user",
      content: "Try this again",
      tool_calls: JSON.stringify([{ type: "text", text: "Try this again" }]),
    });
    await db.insert(messages).values({
      id: "regen-assistant-message",
      conversation_id: "conversation-regenerate",
      role: "assistant",
      content: "First answer.",
      tool_calls: JSON.stringify([{ type: "text", text: "First answer." }]),
    });

    const response = await POST(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "conversation-regenerate",
          trigger: "regenerate-message",
          messageId: "regen-assistant-message",
          messages: [
            {
              id: "regen-user-message",
              role: "user",
              parts: [{ type: "text", text: "Try this again" }],
            },
            {
              id: "regen-assistant-message",
              role: "assistant",
              parts: [{ type: "text", text: "First answer." }],
            },
          ],
        }),
      }) as never,
    );

    expect(response.status).toBe(200);
    await response.text();

    const rows = await db.query.messages.findMany({
      where: eq(messages.conversation_id, "conversation-regenerate"),
      orderBy: [asc(messages.created_at)],
    });
    const assistantMessages = rows.filter((message) => message.role === "assistant");

    expect(fakeModel.chatRequests).toMatchObject([
      { stream: true },
      { messages: expect.arrayContaining([expect.objectContaining({ content: expect.stringContaining("conversation title") })]) },
    ]);
    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0]?.content).toBe("Regenerated answer.");
  });

  it("replaces the default first-words title with a generated title after the first exchange", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [
        createTextResponse({ text: "I can help with that." }),
        createTextResponse({ text: "TYPO3 Landing Page Work" }),
      ],
      models: [{ id: "fake-typo3-model", context_length: 4096 }],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-title",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
    });

    const response = await postChat({
      conversationId: "conversation-title",
      text: "Create a landing page draft",
    });

    expect(response.status).toBe(200);
    await response.text();

    await expectConversationTitle(
      "conversation-title",
      "TYPO3 Landing Page Work",
    );
  });

  it("keeps pasted and echoed preview URLs out of the title generation request", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      createTextResponse({ text: "Review https://site.test/page?ADMCMD_prev=assistant-secret" }),
      createTextResponse({ text: "Draft review" }),
    ] });
    await seedTokenModeConversation({ conversationId: "preview-title", fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url });
    const response = await postChat({ conversationId: "preview-title", text: "Review https://site.test/page?ADMCMD_prev=user-secret" });
    expect(response.status).toBe(200);
    await response.text();
    await expectConversationTitle("preview-title", "Draft review");
    const requests = JSON.stringify(fakeModel.chatRequests);
    expect(requests).toContain("single-line conversation title");
    expect(requests).not.toContain("assistant-secret");
    expect(requests).not.toContain("user-secret");
  });

  it("keeps the first-words fallback when title generation fails", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [createTextResponse({ text: "I can help with that." })],
      models: [{ id: "fake-typo3-model", context_length: 4096 }],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-title-fallback",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
    });

    const response = await postChat({
      conversationId: "conversation-title-fallback",
      text: "Create a landing page draft with teaser copy",
    });

    expect(response.status).toBe(200);
    await response.text();

    await expectConversationTitle(
      "conversation-title-fallback",
      "Create a landing page draft with",
    );
  });

  it("does not generate a title for an already renamed conversation", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [
        createTextResponse({ text: "I can help with that." }),
        createTextResponse({ text: "Should Not Be Used" }),
      ],
      models: [{ id: "fake-typo3-model", context_length: 4096 }],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-renamed",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
      title: "Editorial Planning",
    });

    const response = await postChat({
      conversationId: "conversation-renamed",
      text: "Create a landing page draft",
    });

    expect(response.status).toBe(200);
    await response.text();

    await expectConversationTitle("conversation-renamed", "Editorial Planning");
    expect(fakeModel.chatRequests).toHaveLength(1);
  });

  it("does not persist an assistant message when the provider stream fails", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [],
      chatStatus: 500,
      models: [{ id: "fake-typo3-model", context_length: 4096 }],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-provider-error",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
    });

    const response = await postChat({
      conversationId: "conversation-provider-error",
      text: "Trigger a provider error",
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Model provider error");
    const assistant = await latestAssistantMessage("conversation-provider-error");
    expect(assistant).toBeNull();
  });

  it("returns sanitized MCP connection errors before streaming starts", async () => {
    fakeMcp = await startFakeMcpServer({ statusByMethod: { "tools/list": 401 } });
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [createTextResponse({ text: "Should not be used." })],
      models: [{ id: "fake-typo3-model", context_length: 4096 }],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-mcp-error",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
    });

    const response = await postChat({
      conversationId: "conversation-mcp-error",
      text: "Read the page tree",
    });
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body.error).toEqual({
      code: "upstream_error",
      message: "TYPO3 MCP authentication failed. Check the configured token.",
    });
    expect(JSON.stringify(body)).not.toContain("test-mcp-token");
  });

  it("returns a categorized MCP error when the MCP server hangs", async () => {
    fakeMcp = await startFakeMcpServer({ hangMethods: ["tools/list"] });
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [createTextResponse({ text: "Should not be used." })],
      models: [{ id: "fake-typo3-model", context_length: 4096 }],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-mcp-hang",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
    });

    const startedAt = Date.now();
    const response = await postChat({
      conversationId: "conversation-mcp-hang",
      text: "Read the page tree",
    });
    const body = await response.json();

    expect(Date.now() - startedAt).toBeLessThan(6_500);
    expect(response.status).toBe(502);
    expect(body.error).toEqual({
      code: "upstream_error",
      message: "TYPO3 MCP endpoint unreachable. Check Settings.",
    });
    expect(fakeModel.chatRequests).toHaveLength(0);
  }, 10_000);

  it.each([
    { outcome: "validation failure", choice: "required" },
    { outcome: "lost response", choice: "none" },
  ])("selects tools after an approved write with a $outcome", async ({ outcome, choice }) => {
    const conversationId = "approved-write-error";
    const lostResponse = outcome === "lost response";
    fakeMcp = await startFakeMcpServer({
      truncateToolResponses: lostResponse,
      toolResults: { WriteTable: { isError: true, content: [{ type: "text", text: "Missing title" }] } },
    });
    fakeModel = await startFakeOpenAICompatibleServer({ chatResponses: [
      createToolCallResponse({ toolCallId: "initial", toolName: "WriteTable", argumentsJson: '{"table":"pages"}' }),
      lostResponse
        ? createTextResponse({ text: "Check the workspace before continuing." })
        : createToolCallResponse({ toolCallId: "corrected", toolName: "WriteTable", argumentsJson: '{"table":"pages","data":{"title":"New"}}' }),
    ] });
    await seedTokenModeConversation({ conversationId, fakeMcpUrl: fakeMcp.url, fakeModelUrl: fakeModel.url, title: "Pages" });
    const chat = new Chat({ transport: stoppableTransport(conversationId) });
    await chat.sendMessage({ text: "Create a page" });
    const pending = chat.lastMessage?.parts.find(isToolUIPart);
    if (pending?.state !== "approval-requested") throw new Error("Expected write approval");
    await chat.addToolApprovalResponse({ id: pending.approval.id, approved: true });
    await chat.sendMessage();

    expect(chat.error).toBeUndefined();
    expect(fakeMcp.toolCalls).toHaveLength(1);
    expect(fakeModel.chatRequests[1]).toMatchObject({ tool_choice: choice });
    expect(chat.lastMessage?.parts).toContainEqual(expect.objectContaining(lostResponse
      ? { toolCallId: "initial", output: expect.objectContaining({ _meta: expect.objectContaining({ outcome: "unknown" }) }) }
      : { toolCallId: "corrected", state: "approval-requested" }));
  });

  it("pauses write tools until the user approves them", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [
        createToolCallResponse({
          toolCallId: "call-write-approval",
          toolName: "WriteTable",
          argumentsJson: JSON.stringify({
            table: "tt_content",
            data: { header: "Approved headline" },
          }),
        }),
        createTextResponse({ text: "Approved write completed." }),
      ],
      models: [{ id: "fake-typo3-model", context_length: 4096 }],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-write-approval",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
      title: "Approval work",
    });

    const firstResponse = await postChat({
      conversationId: "conversation-write-approval",
      text: "Create a content element",
    });

    expect(firstResponse.status).toBe(200);
    await firstResponse.text();
    expect(fakeMcp.toolCalls).toEqual([]);

    const pendingAssistant = await latestAssistantMessage(
      "conversation-write-approval",
    );
    const pendingParts = deserializeMessageParts(pendingAssistant?.tool_calls) ?? [];
    const pendingWrite = pendingParts.find(
      (part) =>
        typeof part === "object" &&
        part !== null &&
        (part as { type?: string }).type === "tool-WriteTable",
    ) as {
      approval?: { id: string };
      input?: unknown;
      state?: string;
    } | undefined;

    expect(pendingWrite?.state).toBe("approval-requested");
    expect(pendingWrite?.input).toEqual({
      table: "tt_content",
      data: { header: "Approved headline" },
    });

    const approvedMessages = await persistedUiMessages(
      "conversation-write-approval",
      (part) => {
        if (
          !isToolUIPart(part) ||
          part.type !== "tool-WriteTable" ||
          part.state !== "approval-requested"
        ) {
          return part;
        }

        return {
          ...part,
          state: "approval-responded",
          approval: {
            id: part.approval.id,
            approved: true,
          },
        } as UIMessage["parts"][number];
      },
    );
    const approvalResponse = await postChatMessages({
      conversationId: "conversation-write-approval",
      messageId: pendingAssistant!.id,
      messages: approvedMessages,
    });

    expect(approvalResponse.status).toBe(200);
    await approvalResponse.text();

    expect(fakeModel.chatRequests[0]).toMatchObject({ tool_choice: "required" });
    expect(fakeModel.chatRequests[1]).toMatchObject({ tool_choice: "auto" });
    expect(fakeMcp.toolCalls).toEqual([
      {
        name: "WriteTable",
        arguments: {
          table: "tt_content",
          data: { header: "Approved headline" },
        },
      },
    ]);
    expect(
      (await latestAssistantMessage("conversation-write-approval"))?.content,
    ).toBe("Approved write completed.");

    const approvalRows = await db.query.messages.findMany({
      where: eq(messages.conversation_id, "conversation-write-approval"),
      orderBy: [asc(messages.created_at)],
    });
    const assistantRows = approvalRows.filter(
      (message) => message.role === "assistant",
    );

    expect(assistantRows).toHaveLength(1);
    expect(assistantRows[0]?.id).toBe(pendingAssistant?.id);
    expect(assistantRows[0]?.tool_calls).toContain("output-available");
    expect(assistantRows[0]?.tool_calls).not.toContain("approval-responded");
  });

  it("rejects writes without calling MCP and redacts private links in feedback for the model and export", async () => {
    const preview = "https://site.test/draft?ADMCMD_prev=private-feedback-token";
    const publicLink = "https://site.test/style-guide";
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [
        createToolCallResponse({
          toolCallId: "call-write-reject",
          toolName: "WriteTable",
          argumentsJson: JSON.stringify({
            table: "tt_content",
            data: { header: "Rejected headline" },
          }),
        }),
        createTextResponse({ text: "I will adjust the write." }),
        createTextResponse({ text: "Here is the revised proposal." }),
      ],
      models: [{ id: "fake-typo3-model", context_length: 8192 }],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-write-reject",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
      title: "Rejection work",
      modelContextWindow: 8192,
    });

    const firstResponse = await postChat({
      conversationId: "conversation-write-reject",
      text: "Create a content element",
    });
    expect(firstResponse.status).toBe(200);
    await firstResponse.text();

    const pendingAssistant = await latestAssistantMessage(
      "conversation-write-reject",
    );
    const pendingParts = deserializeMessageParts(pendingAssistant?.tool_calls) ?? [];
    const pendingWrite = pendingParts.find(
      (part) =>
        typeof part === "object" &&
        part !== null &&
        (part as { type?: string }).type === "tool-WriteTable",
    ) as { approval?: { id: string }; state?: string } | undefined;

    expect(pendingWrite?.state).toBe("approval-requested");

    const rejectedMessages = await persistedUiMessages(
      "conversation-write-reject",
      (part) => {
        if (
          !isToolUIPart(part) ||
          part.type !== "tool-WriteTable" ||
          part.state !== "approval-requested"
        ) {
          return part;
        }

        return {
          ...part,
          state: "approval-responded",
          approval: {
            id: part.approval.id,
            approved: false,
            reason: `Use the draft workspace first. Compare ${preview} with ${publicLink}`,
          },
        } as UIMessage["parts"][number];
      },
    );
    const rejectionResponse = await postChatMessages({
      conversationId: "conversation-write-reject",
      messageId: pendingAssistant!.id,
      messages: rejectedMessages,
    });

    expect(rejectionResponse.status).toBe(200);
    await rejectionResponse.text();

    expect(fakeModel.chatRequests[1]).toMatchObject({ tool_choice: "auto" });
    expect(fakeMcp.toolCalls).toEqual([]);
    expect(
      (await latestAssistantMessage("conversation-write-reject"))?.content,
    ).toBe("I will adjust the write.");

    const replay = await postChat({
      conversationId: "conversation-write-reject",
      text: "What do you suggest instead?",
    });
    expect(await replay.text()).toContain("Here is the revised proposal.");
    const exported = await exportConversation(
      new NextRequest("http://localhost/api/conversations/conversation-write-reject/export"),
      { params: Promise.resolve({ id: "conversation-write-reject" }) },
    );
    for (const disclosure of [
      JSON.stringify(fakeModel.chatRequests[1]),
      JSON.stringify(fakeModel.chatRequests[2]),
      await exported.text(),
    ]) {
      expect(disclosure).toContain("Use the draft workspace first. Compare");
      expect(disclosure).toContain(`with ${publicLink}`);
      expect(disclosure).not.toContain("https://site.test/draft");
      expect(disclosure).not.toContain("private-feedback-token");
    }
  });

  it.each([
    { saved: true, tab: false },
    { saved: false, tab: true },
    { saved: true, tab: undefined },
    { saved: true, tab: "true" },
  ])("pauses writes for approval when saved=$saved and tab=$tab", async ({ saved, tab }) => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [
        createToolCallResponse({
          toolCallId: "call-write-pending",
          toolName: "WriteTable",
          argumentsJson: JSON.stringify({ table: "tt_content", data: { header: "Review me" } }),
        }),
      ],
    });
    await seedTokenModeConversation({
      conversationId: "write-pending",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
      title: "Approval required",
      autoApproveWrites: saved,
    });

    const response = await postChat({
      conversationId: "write-pending",
      text: "Create a content element",
      autoApproveWrites: tab,
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"type":"tool-approval-request"');
    expect(fakeMcp.toolCalls).toEqual([]);
  });

  it("executes a write when the conversation and the submitting tab both opt in", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [
        createToolCallResponse({
          toolCallId: "call-write-auto",
          toolName: "WriteTable",
          argumentsJson: JSON.stringify({
            table: "tt_content",
            data: { header: "Auto-approved headline" },
          }),
        }),
        createTextResponse({ text: "Auto-approved write completed." }),
      ],
      models: [{ id: "fake-typo3-model", context_length: 4096 }],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-write-auto",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
      title: "Auto work",
      autoApproveWrites: true,
    });

    const response = await postChat({
      conversationId: "conversation-write-auto",
      text: "Create a content element",
      autoApproveWrites: true,
    });

    expect(response.status).toBe(200);
    await response.text();

    const assistant = await latestAssistantMessage("conversation-write-auto");
    expect(fakeMcp.toolCalls).toEqual([
      {
        name: "WriteTable",
        arguments: {
          table: "tt_content",
          data: { header: "Auto-approved headline" },
        },
      },
    ]);
    expect(assistant?.content).toBe("Auto-approved write completed.");
    expect(assistant?.tool_calls).not.toContain("approval-requested");
  });

  it("streams a tool-call response through a selected custom provider", async () => {
    fakeMcp = await startFakeMcpServer();
    fakeModel = await startFakeOpenAICompatibleServer({
      chatResponses: [
        createToolCallResponse({
          toolCallId: "call-page-tree-custom",
          toolName: "GetPageTree",
          argumentsJson: "{}",
        }),
        createTextResponse({
          text: "Custom provider read the TYPO3 page tree.",
          usage: { inputTokens: 15, outputTokens: 6 },
        }),
      ],
      models: [{ id: "custom-chat", context_length: 4096 }],
    });
    await seedTokenModeConversation({
      conversationId: "conversation-custom-provider",
      fakeMcpUrl: fakeMcp.url,
      fakeModelUrl: fakeModel.url,
      customProvider: {
        id: "custom-one",
        displayName: "Custom One",
        remoteModelId: "custom-chat",
        apiKey: "custom-secret",
      },
    });

    const response = await postChat({
      conversationId: "conversation-custom-provider",
      text: "Read the page tree using custom provider",
    });

    expect(response.status).toBe(200);
    await response.text();

    const assistant = await latestAssistantMessage("conversation-custom-provider");
    const firstRequest = fakeModel.chatRequests[0] as {
      model?: string;
      tools?: unknown[];
    };

    expect(firstRequest.model).toBe("custom-chat");
    expect(firstRequest.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          function: expect.objectContaining({ name: "GetPageTree" }),
        }),
      ]),
    );
    expect(fakeMcp.toolCalls).toEqual([
      { name: "GetPageTree", arguments: {} },
    ]);
    expect(assistant?.content).toBe("Custom provider read the TYPO3 page tree.");
  });
});

async function seedTokenModeConversation({
  conversationId,
  fakeMcpUrl,
  fakeModelUrl,
  customProvider,
  modelContextWindow = 4096,
  title = "New conversation",
  autoApproveWrites = false,
}: {
  conversationId: string;
  fakeMcpUrl: string;
  fakeModelUrl: string;
  autoApproveWrites?: boolean;
  customProvider?: {
    apiKey: string;
    displayName: string;
    id: string;
    remoteModelId: string;
  };
  modelContextWindow?: number | null;
  title?: string;
}) {
  vi.stubEnv("TYPO3_BASE_URL", "https://typo3.example.test");
  vi.stubEnv("TYPO3_MCP_URL", fakeMcpUrl);
  vi.stubEnv("TYPO3_MCP_ACCESS_TOKEN", "test-mcp-token");

  await db.insert(users).values({
    id: LOCAL_USER_ID,
    typo3_uid: LOCAL_USER_ID,
    display_name: "Local Test Editor",
  });
  await db.insert(conversations).values({
    id: conversationId,
    user_id: LOCAL_USER_ID,
    title,
    auto_approve_writes: autoApproveWrites ? 1 : 0,
  });
  await db.insert(userSettings).values({
    user_id: LOCAL_USER_ID,
    model_id: customProvider
      ? `custom:${customProvider.id}:${customProvider.remoteModelId}`
      : "fake-typo3-model",
    model_context_window: modelContextWindow,
    lmstudio_model_id: customProvider ? null : "fake-typo3-model",
    lmstudio_base_url: customProvider ? null : fakeModelUrl,
    custom_providers: customProvider
      ? JSON.stringify([
          {
            id: customProvider.id,
            displayName: customProvider.displayName,
            baseUrl: fakeModelUrl,
            apiKey: encrypt(customProvider.apiKey),
          },
        ])
      : null,
  });
}

async function persistedUiMessages(
  conversationId: string,
  updatePart?: (part: UIMessage["parts"][number]) => UIMessage["parts"][number],
): Promise<UIMessage[]> {
  const rows = await db.query.messages.findMany({
    where: eq(messages.conversation_id, conversationId),
    orderBy: [asc(messages.created_at)],
  });

  return rows.map((message) => ({
    id: message.id,
    role: message.role as UIMessage["role"],
    parts: (deserializeMessageParts(message.tool_calls) ?? [
      { type: "text", text: message.content },
    ]).map((part) => (updatePart ? updatePart(part) : part)),
  }));
}

function replacementOptions(chat: Chat<UIMessage>) {
  return { body: { expectedLastMessageId: chat.lastMessage?.id } };
}

async function postChatMessages({
  conversationId,
  expectedLastMessageId,
  messageId,
  messages: uiMessages,
}: {
  conversationId: string;
  expectedLastMessageId?: string;
  messageId?: string;
  messages: UIMessage[];
}) {
  return POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId,
        expectedLastMessageId,
        messageId,
        messages: uiMessages,
      }),
    }) as never,
  );
}

async function postChat({
  conversationId,
  text,
  autoApproveWrites,
}: {
  conversationId: string;
  text: string;
  autoApproveWrites?: unknown;
}) {
  return POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId,
        autoApproveWrites,
        messages: [
          {
            id: crypto.randomUUID(),
            role: "user",
            parts: [{ type: "text", text }],
          },
        ],
      }),
    }) as never,
  );
}

async function latestAssistantMessage(conversationId: string) {
  const rows = await db.query.messages.findMany({
    where: eq(messages.conversation_id, conversationId),
    orderBy: [asc(messages.created_at)],
  });

  return rows.findLast((message) => message.role === "assistant") ?? null;
}

async function expectConversationTitle(
  conversationId: string,
  expectedTitle: string,
) {
  const deadline = Date.now() + 1000;

  while (Date.now() < deadline) {
    const conversation = await db.query.conversations.findFirst({
      where: eq(conversations.id, conversationId),
    });

    if (conversation?.title === expectedTitle) {
      expect(conversation.title).toBe(expectedTitle);
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const conversation = await db.query.conversations.findFirst({
    where: eq(conversations.id, conversationId),
  });
  expect(conversation?.title).toBe(expectedTitle);
}

async function deleteChat(conversationId: string) {
  return deleteConversation(
    new Request(`http://localhost/api/conversations/${conversationId}`, { method: "DELETE" }) as never,
    { params: Promise.resolve({ id: conversationId }) },
  );
}

function stoppableTransport(conversationId: string, options?: { autoApproveWrites: boolean }) {
  return new DefaultChatTransport({
    api: "http://localhost/api/chat",
    body: { conversationId, ...options },
    fetch: async (input, init) => {
      const response = await POST(new Request(String(input), init) as never);
      // Browser fetch aborts response reading independently of the server's drain.
      return new Response(response.body?.pipeThrough(new TransformStream(), { signal: init?.signal ?? undefined }), {
        status: response.status,
        headers: response.headers,
      });
    },
  });
}
