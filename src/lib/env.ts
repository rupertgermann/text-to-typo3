export function getEnv() {
  return {
    TYPO3_BASE_URL: process.env.TYPO3_BASE_URL || "",
    TYPO3_MCP_URL: process.env.TYPO3_MCP_URL || "",
    TYPO3_MCP_ACCESS_TOKEN: process.env.TYPO3_MCP_ACCESS_TOKEN?.trim() || "",
    TYPO3_LOCAL_USER_NAME: process.env.TYPO3_LOCAL_USER_NAME || "Local TYPO3 Token",
    TYPO3_OAUTH_MODE: process.env.TYPO3_OAUTH_MODE === "mcp" ? "mcp" : "legacy",
    TYPO3_OAUTH_CLIENT_ID: process.env.TYPO3_OAUTH_CLIENT_ID || "",
    TYPO3_OAUTH_CLIENT_SECRET: process.env.TYPO3_OAUTH_CLIENT_SECRET || "",
    OPENAI_API_KEY: process.env.OPENAI_API_KEY || "",
    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY || "",
    SESSION_SECRET: process.env.SESSION_SECRET || "",
    APP_URL: process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000",
    TYPO3_MCP_SYSTEM_PROMPT: process.env.TYPO3_MCP_SYSTEM_PROMPT || "",
  };
}

export function isTokenAuthMode(env = getEnv()) {
  if (env.TYPO3_MCP_ACCESS_TOKEN) return true;
  const value = env.TYPO3_MCP_URL;
  if (!/^https?:\/\/[^/\\?#\s][^\\\s]*$/i.test(value)) return false;

  try {
    // URLSearchParams silently accepts broken percent escapes and invalid UTF-8.
    if (/\p{Cc}/u.test(decodeURI(value))) return false;
    const url = new URL(value);
    if (url.username || url.password) return false;
    const tokens = url.searchParams.getAll("token");
    return tokens.length === 1 && Boolean(tokens[0].trim());
  } catch {
    return false;
  }
}
