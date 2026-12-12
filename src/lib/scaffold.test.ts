import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  for (const command of ["ddev", "composer", "php", "shell"]) {
    writeFileSync(path.join(bin, command), `#!/bin/sh
echo "$0 $*" >> "$CALLS"
if [ "$1 $2" = "composer create-project" ]; then
  # DDEV checks the project root and skips its own configuration directory.
  for entry in * .[!.]* ..?*; do
    [ -e "$entry" ] || continue
    case "$entry" in
      .ddev|.git|.idea|.vscode|.claude|.devcontainer|.DS_Store|.tarballs|public) ;;
      *) echo "Unexpected project entry: $entry" >&2; exit 1 ;;
    esac
  done
  if [ -f "$CALLS.fail-create" ]; then exit 1; fi
fi
if [ "$ECHO_SECRETS" ]; then
  echo "$TYPO3_SETUP_ADMIN_PASSWORD"
  echo "$TYPO3_BE_USER_PASSWORD $TYPO3_OAUTH_CLIENT_SECRET" >&2
fi
if [ "$2" = "extension:setup" ] && [ -f "$CALLS.fail" ]; then exit 1; fi
`, { mode: 0o755 });
  }
  const invoke = (...args: string[]) => {
    const result = spawnSync(process.execPath, [scaffoldScript, ...args], {
      cwd: directory,
      env: {
        NODE_ENV: "test",
        PATH: bin,
        SHELL: path.join(bin, "shell"),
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
  const scaffoldDir = path.join(directory, "typo3-instance", ".codex-scaffold");
  return {
    directory, calls, invoke, run,
    envPath: path.join(directory, ".env.local"),
    summaryPath: path.join(scaffoldDir, "summary.md"),
    statePath: path.join(scaffoldDir, "state.json"),
  };
}

describe("scaffold lifecycle", () => {
  it("writes private files and prints only where to find credentials, even when a command echoes them", () => {
    const secret = randomUUID();
    const { invoke, statePath, envPath, summaryPath } = scaffoldFixture({
      ECHO_SECRETS: "1",
      TYPO3_OAUTH_CLIENT_SECRET: secret,
      TYPO3_SCAFFOLD_OAUTH_CLIENT_COMMAND: `register ${secret}`,
    });
    const preview = invoke("--dry-run");
    const result = invoke();
    expect(result.status).toBe(0);
    const { credentials } = JSON.parse(readFileSync(statePath, "utf8"));
    const logs = result.stdout + result.stderr + preview.stdout + preview.stderr;
    for (const password of [secret, credentials.adminPassword, credentials.editorPassword]) {
      expect(logs.includes(password)).toBe(false);
    }
    expect(result.stdout).toContain(".codex-scaffold/state.json");
    for (const file of [envPath, statePath, summaryPath]) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("refreshes a completed scaffold from saved credentials without running commands or hooks", () => {
    const { run, calls, envPath, summaryPath } = scaffoldFixture({
      TYPO3_OAUTH_CLIENT_ID: "",
      TYPO3_OAUTH_CLIENT_SECRET: "",
      TYPO3_SCAFFOLD_DEMO_CONTENT_COMMAND: "seed-demo",
    });
    run("--project-name", "custom");
    const original = readFileSync(envPath, "utf8");
    const summary = readFileSync(summaryPath, "utf8");
    const provisioned = readFileSync(calls, "utf8");
    expect(provisioned).toContain("seed-demo");
    writeFileSync(envPath, "SESSION_SECRET=untouched\nTYPO3_TEST_EDITOR_PASSWORD=stale\n");
    writeFileSync(summaryPath, "stale");

    run("--force");

    expect(readFileSync(calls, "utf8")).toBe(provisioned);
    const restored = parseEnv(readFileSync(envPath, "utf8"));
    expect(restored).toEqual({ ...parseEnv(original), SESSION_SECRET: "untouched" });
    expect(readFileSync(summaryPath, "utf8")).toBe(summary);
  });

  it("resumes a failed Composer install without leaving credentials at the project root", () => {
    const { directory, invoke, run, calls, statePath } = scaffoldFixture();
    writeFileSync(`${calls}.fail-create`, "");
    const failed = invoke();
    expect(failed.status).toBe(1);
    const earlyPath = path.join(directory, "typo3-instance", ".ddev", ".codex-scaffold.json");
    expect(failed.stdout).toContain(earlyPath);
    expect(statSync(earlyPath).mode & 0o777).toBe(0o600);
    const early = JSON.parse(readFileSync(earlyPath, "utf8"));

    rmSync(`${calls}.fail-create`);
    writeFileSync(calls, "");
    run();
    expect(readFileSync(calls, "utf8")).not.toContain("config --auto");
    expect(existsSync(earlyPath)).toBe(false);
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({
      status: "complete", credentials: early.credentials,
    });
  });

  it("keeps credentials after a late failure and resumes without recreating accounts", () => {
    const { invoke, run, calls, statePath, envPath } = scaffoldFixture({
      TYPO3_OAUTH_CLIENT_ID: "",
      TYPO3_OAUTH_CLIENT_SECRET: "",
    });
    writeFileSync(`${calls}.fail`, "");
    const failed = invoke();
    expect(failed.status).toBe(1);
    expect(readFileSync(calls, "utf8")).toContain("backend:user:create");
    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    expect(saved.status).toBe("incomplete");
    expect(Boolean(saved.credentials.adminPassword && saved.credentials.editorPassword)).toBe(true);
    expect(existsSync(envPath)).toBe(false);

    rmSync(`${calls}.fail`);
    writeFileSync(calls, "");
    run();

    const retry = readFileSync(calls, "utf8");
    expect(retry).toContain("extension:setup");
    expect(retry).not.toMatch(/create-project|setup --force|backend:user:create/);
    const completed = JSON.parse(readFileSync(statePath, "utf8"));
    expect(completed.status).toBe("complete");
    expect(completed.credentials).toEqual(saved.credentials);
    const settings = parseEnv(readFileSync(envPath, "utf8"));
    expect(settings.TYPO3_TEST_EDITOR_PASSWORD).toBe(saved.credentials.editorPassword);
    expect(settings.TYPO3_OAUTH_CLIENT_SECRET).toBe(saved.oauthClientSecret);
  });

  it("stops without printing or overwriting damaged credential state", () => {
    const { invoke, calls, statePath } = scaffoldFixture();
    const secret = randomUUID();
    mkdirSync(path.dirname(statePath), { recursive: true });
    writeFileSync(statePath, secret);
    const result = invoke("--force");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("state.json");
    expect(result.stderr.includes(secret.slice(0, 6))).toBe(false);
    expect(readFileSync(calls, "utf8")).toBe("");
    expect(readFileSync(statePath, "utf8")).toBe(secret);
  });
});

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
