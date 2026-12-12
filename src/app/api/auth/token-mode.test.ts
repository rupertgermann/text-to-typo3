import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as login } from "./login/route";
import { GET as logout } from "./logout/route";
import { proxy } from "@/proxy";
import { withAuth } from "@/lib/api-route";
import { LOCAL_TOKEN_USER_ID, stubTokenAuthEnv } from "@/test/auth";
import { setupTestDatabase, type TestDatabase } from "@/test/database";

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, set: () => {} }),
}));

const endpoint = "https://typo3.example.test/mcp";
const origin = "http://localhost:3014";
const cases = [
  { name: "no credentials", mcpUrl: endpoint, local: false },
  { name: "blank bearer", mcpUrl: endpoint, mcpToken: "  \t", local: false },
  { name: "empty token", mcpUrl: `${endpoint}?token=`, local: false },
  { name: "encoded whitespace", mcpUrl: `${endpoint}?token=+%20%09`, local: false },
  { name: "other key", mcpUrl: `${endpoint}?access_token=example`, local: false },
  { name: "nested URL", mcpUrl: `${endpoint}?next=/a?token=example`, local: false },
  { name: "fragment", mcpUrl: `${endpoint}#token=example`, local: false },
  { name: "backslash", mcpUrl: "https://host\\mcp?token=example", local: false },
  { name: "broken key", mcpUrl: `${endpoint}?to\tken=example`, local: false },
  { name: "relative URL", mcpUrl: "/mcp?token=example", local: false },
  { name: "non-HTTP URL", mcpUrl: "file:///mcp?token=example", local: false },
  { name: "missing host", mcpUrl: "https:///mcp?token=example", local: false },
  { name: "invalid host", mcpUrl: "https://[bad/mcp?token=example", local: false },
  { name: "embedded credentials", mcpUrl: "https://user@host/mcp?token=example", local: false },
  { name: "invalid escape", mcpUrl: `${endpoint}?token=example%zz`, local: false },
  { name: "invalid UTF-8", mcpUrl: `${endpoint}?token=%C3`, local: false },
  { name: "null byte", mcpUrl: `${endpoint}?token=%00`, local: false },
  { name: "duplicate token", mcpUrl: `${endpoint}?token=example&token=`, local: false },
  { name: "bearer", mcpUrl: endpoint, mcpToken: "example", local: true },
  { name: "plain token", mcpUrl: "http://localhost/mcp?token=abc.123", local: true },
  { name: "URL token", mcpUrl: `${endpoint}?lang=en&token=a%2Bb%25%3D`, local: true },
];

let database: TestDatabase;

beforeEach(() => {
  database = setupTestDatabase();
});

afterEach(() => {
  vi.unstubAllEnvs();
  database.cleanup();
});

it.each(cases)("uses consistent authentication for $name", async ({ mcpUrl, mcpToken = "", local }) => {
  stubTokenAuthEnv({ mcpUrl, mcpToken });
  vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
  vi.stubEnv("TYPO3_OAUTH_MODE", "mcp");
  vi.stubEnv("TYPO3_OAUTH_CLIENT_ID", "native-client");

  const page = await proxy(new NextRequest(`${origin}/`));
  expect(page.status).toBe(local ? 200 : 307);
  expect(page.headers.get("location")).toBe(local ? null : `${origin}/api/auth/login`);

  const signIn = await login();
  const destination = new URL(signIn.headers.get("location")!);
  expect(destination.origin + destination.pathname).toBe(
    local ? `${origin}/` : "https://typo3.example.test/mcp_oauth/authorize",
  );

  const signOut = await logout(new NextRequest(`${origin}/api/auth/logout`));
  expect(signOut.headers.get("location")).toBe(local ? `${origin}/` : `${origin}/api/auth/login`);

  const handler = withAuth((_, auth) => Response.json({ userId: auth.user.id }));
  const response = await handler(new NextRequest(`${origin}/api/protected`));

  expect(response.status).toBe(local ? 200 : 401);
  expect(await response.json()).toEqual(local
    ? { userId: LOCAL_TOKEN_USER_ID }
    : { error: { code: "unauthorized", message: "Unauthorized" } });
});
