import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getEnv } from "@/lib/env";
import { getMcpAuthorization, getTypo3McpUrl } from "@/lib/mcp";
import { getOAuthEndpoint } from "@/lib/oauth";

const scaffoldScript = fileURLToPath(new URL("../../scripts/scaffold.mjs", import.meta.url));
const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function scaffoldFixture(shellEnv: Record<string, string> = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "scaffold-test-"));
  temporaryDirectories.push(directory);
  const bin = path.join(directory, "bin");
  const calls = path.join(directory, "commands.log");
  writeFileSync(calls, "");
  mkdirSync(bin);
  for (const command of ["ddev", "composer", "php"]) {
    writeFileSync(path.join(bin, command), '#!/bin/sh\necho "$0 $*" >> "$CALLS"\n', { mode: 0o755 });
  }
  const invoke = (...args: string[]) => {
    const result = spawnSync(process.execPath, [scaffoldScript, ...args], {
      cwd: directory,
      env: {
        NODE_ENV: "test",
        PATH: bin,
        CALLS: calls,
        TYPO3_OAUTH_CLIENT_ID: "new-client",
        TYPO3_OAUTH_CLIENT_SECRET: "new-secret",
        ...shellEnv,
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    return result;
  };
  const run = (...args: string[]) => {
    const result = invoke(...args);
    expect(result.status, result.stderr).toBe(0);
  };
  return { directory, calls, invoke, run, envPath: path.join(directory, ".env.local") };
}

describe("scaffold environment file", () => {
  it.each(["setup", "force", "dry-run"])("rejects a different token connection before %s", (mode) => {
    const { directory, calls, envPath, invoke, run } = scaffoldFixture();
    if (mode === "force") run();
    const previousCalls = readFileSync(calls, "utf8");
    const original = [
      "# Preserve the existing site",
      "TYPO3_BASE_URL=https://old.example",
      'export TYPO3_MCP_URL = "https://old.example/mcp?token=private-query" # old endpoint',
      "TYPO3_MCP_ACCESS_TOKEN=private-bearer",
    ].join("\n");
    writeFileSync(envPath, original);

    const result = invoke(...(mode === "setup" ? [] : [`--${mode}`]));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("TYPO3_MCP_URL");
    expect(result.stderr).toContain(".env.local");
    expect(result.stdout + result.stderr).not.toMatch(/private-query|private-bearer/);
    expect(readFileSync(calls, "utf8")).toBe(previousCalls);
    expect(readFileSync(envPath, "utf8")).toBe(original);
    if (mode !== "force") expect(existsSync(path.join(directory, "typo3-instance"))).toBe(false);
  });

  it.each([
    ["TYPO3_MCP_ACCESS_TOKEN", "private-bearer"],
    ["TYPO3_OAUTH_MODE", "mcp"],
    ["TYPO3_BASE_URL", "https://old.example"],
  ])("rejects a conflicting %s on its own", (key, value) => {
    const { envPath, invoke } = scaffoldFixture();
    const original = `${key}=${value}\n`;
    writeFileSync(envPath, original);

    const result = invoke();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(key);
    expect(result.stdout + result.stderr).not.toContain("private-bearer");
    expect(readFileSync(envPath, "utf8")).toBe(original);
  });

  it("rejects an inherited token before the scaffold can pass it to commands", () => {
    const { calls, envPath, invoke } = scaffoldFixture({ TYPO3_MCP_ACCESS_TOKEN: "private-shell-token" });
    const result = invoke();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("TYPO3_MCP_ACCESS_TOKEN");
    expect(result.stdout + result.stderr).not.toContain("private-shell-token");
    expect(readFileSync(calls, "utf8")).toBe("");
    expect(existsSync(envPath)).toBe(false);
  });

  it("checks the app's other development env files before provisioning", () => {
    const { directory, envPath, invoke, calls } = scaffoldFixture();
    writeFileSync(path.join(directory, ".env"), "TYPO3_MCP_URL: https://old.example/mcp?token=private-fallback\n");
    const result = invoke();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("TYPO3_MCP_URL");
    expect(result.stdout + result.stderr).not.toContain("private-fallback");
    expect(readFileSync(calls, "utf8")).toBe("");
    expect(existsSync(envPath)).toBe(false);
  });

  it("resolves the displayed site, sign-in and MCP endpoint to the new project", () => {
    const { run, envPath } = scaffoldFixture();
    run("--project-name", "fresh");
    const settings = parseEnv(readFileSync(envPath, "utf8"));
    for (const key of ["TYPO3_BASE_URL", "TYPO3_MCP_URL", "TYPO3_MCP_ACCESS_TOKEN", "TYPO3_OAUTH_MODE"]) {
      vi.stubEnv(key, settings[key]);
    }

    expect(getEnv().TYPO3_BASE_URL).toBe("https://fresh.ddev.site");
    expect(getOAuthEndpoint(getEnv(), "authorize")).toBe("https://fresh.ddev.site/oauth/authorize");
    expect(getTypo3McpUrl()).toBe("https://fresh.ddev.site/mcp");
    expect(getMcpAuthorization("")).toEqual({});
  });

  it("does not create files or directories during a dry run", () => {
    const { directory, envPath, run } = scaffoldFixture();
    run("--dry-run");
    expect(existsSync(path.join(directory, "typo3-instance"))).toBe(false);
    expect(existsSync(envPath)).toBe(false);
  });

  it.each([false, true])("preserves application secrets and comments with force=%s", (force) => {
    const { envPath, run } = scaffoldFixture();
    if (force) run();
    const applicationSettings = "# Keep application credentials\nENCRYPTION_KEY=existing-encryption\nSESSION_SECRET=existing-session\nOPENAI_API_KEY=existing-api # provider key\n\n";
    writeFileSync(envPath, `${applicationSettings}TYPO3_BASE_URL=https://typo3-instance.ddev.site/\nexport TYPO3_OAUTH_CLIENT_ID =old-client\nTYPO3_OAUTH_CLIENT_ID=old-client`);

    run(...(force ? ["--force"] : []));

    const updated = readFileSync(envPath, "utf8");
    expect(updated).toContain(applicationSettings);
    expect(updated).toContain("TYPO3_BASE_URL=https://typo3-instance.ddev.site");
    expect(updated).toContain("TYPO3_OAUTH_CLIENT_ID=new-client");
    expect(updated).toContain("export TYPO3_OAUTH_CLIENT_ID=new-client");
    expect(updated).toContain("TYPO3_OAUTH_CLIENT_SECRET=new-secret");
    expect(updated.match(/^TYPO3_BASE_URL=/gm)).toHaveLength(1);
    expect(updated).not.toContain("old-client");
    run();
    expect(readFileSync(envPath, "utf8")).toBe(updated);
  });

  it("restores a missing environment file from saved scaffold state", () => {
    const { envPath, run } = scaffoldFixture();
    run();
    const original = readFileSync(envPath, "utf8");
    rmSync(envPath);
    run();
    expect(readFileSync(envPath, "utf8")).toBe(original);
  });
});
