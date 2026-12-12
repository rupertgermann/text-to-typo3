import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ConversationPage from "./page";
import { db, setupTestDatabase, type TestDatabase } from "@/test/database";
import {
  LOCAL_TOKEN_USER_ID,
  seedLocalTokenUser,
  stubTokenAuthEnv,
} from "@/test/auth";
import { conversations, messages } from "@/lib/db/schema";

vi.mock("next/navigation", () => ({
  useRouter: () => ({}),
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));

describe("conversation page", () => {
  let testDatabase: TestDatabase | null = null;

  beforeEach(async () => {
    testDatabase = setupTestDatabase();
    stubTokenAuthEnv();
    await seedLocalTokenUser();
    await db.insert(conversations).values({
      id: "owned",
      user_id: LOCAL_TOKEN_USER_ID,
      title: "Owned",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    testDatabase?.cleanup();
    testDatabase = null;
  });

  it("renders Logout as a submit button in the header logout form", async () => {
    const page = await ConversationPage({
      params: Promise.resolve({ id: "owned" }),
    });
    const header = renderToStaticMarkup(page).match(/<header\b[\s\S]*?<\/header>/)?.[0];

    expect(header).toMatch(
      /<form[^>]* action="\/api\/auth\/logout"[^>]*>\s*<button[^>]* type="submit"[^>]*>Logout<\/button>/,
    );
  });

  it("renders assistant token totals from the SQL aggregate", async () => {
    await db.insert(messages).values([
      {
        conversation_id: "owned",
        role: "user",
        content: "Ignore user usage",
        input_tokens: 999,
        output_tokens: 999,
      },
      {
        conversation_id: "owned",
        role: "assistant",
        content: "First assistant response",
        input_tokens: 120,
        output_tokens: 30,
      },
      {
        conversation_id: "owned",
        role: "assistant",
        content: "Second assistant response",
        input_tokens: 40,
        output_tokens: 12,
      },
    ]);

    const page = await ConversationPage({
      params: Promise.resolve({ id: "owned" }),
    });

    expect(renderToStaticMarkup(page)).toContain(
      "Conversation workspace · 160 in, 42 out",
    );
  });
});
