#!/usr/bin/env node
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rename, writeFile, access } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import nextEnv from "@next/env";

const DEFAULT_INSTANCE_DIR = "typo3-instance";
const DEFAULT_TEST_EDITOR_USERNAME = "editor";
const DEFAULT_TEST_EDITOR_EMAIL = "editor@example.com";
const DEFAULT_ADMIN_USERNAME = "admin";
const DEFAULT_ADMIN_EMAIL = "admin@example.com";
const DEFAULT_PHP_VERSION = "8.3";
const SCAFFOLD_STATE_VERSION = 3;

function parseArgs(argv) {
  const options = {
    dryRun: false,
    force: false,
    instanceDir: DEFAULT_INSTANCE_DIR,
    phpVersion: DEFAULT_PHP_VERSION,
    projectName: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (arg === "--force") {
      options.force = true;
      continue;
    }
    if (arg === "--instance-dir" || arg === "-i") {
      const value = argv[++i];
      if (!value) throw new Error("--instance-dir requires a value");
      options.instanceDir = value;
      continue;
    }
    if (arg === "--php-version") {
      const value = argv[++i];
      if (!value) throw new Error("--php-version requires a value");
      options.phpVersion = value;
      continue;
    }
    if (arg === "--project-name") {
      const value = argv[++i];
      if (!value) throw new Error("--project-name requires a value");
      options.projectName = value;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  return options;
}

function shellQuote(value) {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function commandString(command, args = []) {
  return [command, ...args].map(shellQuote).join(" ");
}

function humanList(values) {
  if (values.length === 0) return "";
  if (values.length === 1) return values[0];
  if (values.length === 2) return `${values[0]} and ${values[1]}`;
  return `${values.slice(0, -1).join(", ")}, and ${values.at(-1)}`;
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function ensureDir(dirPath) {
  await mkdir(dirPath, { recursive: true });
}

async function run(command, args, { cwd, env, secrets }) {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["inherit", "pipe", "pipe"],
    });

    // Redact complete lines so a password split between chunks cannot leak.
    for (const [input, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      createInterface({ input }).on("line", (line) => {
        for (const secret of secrets) line = line.replaceAll(secret, "[redacted]");
        output.write(`${line}\n`);
      });
    }

    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal) {
        reject(new Error(`${command} was terminated by ${signal}`));
        return;
      }
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${command} exited with code ${code}`));
    });
  });
}

async function runShell(commandLine, options = {}) {
  return run(process.env.SHELL || "bash", ["-lc", commandLine], options);
}

async function canRun(command) {
  return await new Promise((resolve) => {
    const child = spawn(command, ["--version"], {
      stdio: "ignore",
      shell: false,
    });
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
}

function generateSecret(prefix) {
  return `${prefix}_${crypto.randomBytes(18).toString("base64url")}`;
}

function normalizeCommandHook(value) {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function writeFileIfChanged(filePath, content) {
  const existing = (await fileExists(filePath)) ? await readFile(filePath, "utf8") : null;
  if (existing !== null) await chmod(filePath, 0o600);
  if (existing === content) {
    return false;
  }

  await ensureDir(path.dirname(filePath));
  await writeFile(filePath, content, { mode: 0o600 });
  return true;
}

async function loadState(filePath) {
  try {
    const saved = JSON.parse(await readFile(filePath, "utf8"));
    // Version 2 only wrote state after provisioning succeeded.
    if (saved?.version === 2) saved.status = "complete";
    if (saved?.version === 2 || saved?.version === SCAFFOLD_STATE_VERSION) {
      if (saved.status === "complete" && saved.envFile && saved.summaryMarkdown) return saved;
      if (saved.status === "incomplete" && saved.credentials?.adminPassword &&
          saved.credentials.editorPassword && saved.oauthClientId && saved.oauthClientSecret) return saved;
    }
  } catch (error) {
    if (error.code === "ENOENT") return null;
    // JSON parser errors can include the contents of the credential file.
  }
  throw new Error(`Cannot safely use the saved scaffold. Check ${filePath} before retrying.`);
}

async function saveState(filePath, state) {
  // Keep the last checkpoint intact if writing the next one fails.
  const pending = `${filePath}.${crypto.randomUUID()}.tmp`;
  await writeFile(pending, JSON.stringify(state, null, 2), { mode: 0o600, flag: "wx" });
  await rename(pending, filePath);
}

function readDevelopmentEnv(repoRoot) {
  // Next loads files into process.env. Keep app secrets and hooks out of child commands.
  const shell = process.env;
  try {
    process.env = { ...shell, NODE_ENV: "development" };
    for (const key of ["TYPO3_BASE_URL", "TYPO3_MCP_URL", "TYPO3_MCP_ACCESS_TOKEN", "TYPO3_OAUTH_MODE"]) {
      delete process.env[key];
    }
    return nextEnv.loadEnvConfig(repoRoot, true, {
      error() { throw new Error("Cannot read the app's development env files. Check them before scaffolding."); },
    }, true).parsedEnv ?? {};
  } finally {
    process.env = shell;
  }
}

function checkScaffoldConnection(repoRoot, siteUrl) {
  const conflicts = new Set();
  for (const env of [readDevelopmentEnv(repoRoot), process.env]) {
    if (env.TYPO3_BASE_URL && env.TYPO3_BASE_URL.replace(/\/+$/, "") !== siteUrl) {
      conflicts.add("TYPO3_BASE_URL");
    }
    if (env.TYPO3_MCP_URL && env.TYPO3_MCP_URL !== `${siteUrl}/mcp`) {
      conflicts.add("TYPO3_MCP_URL");
    }
    if (env.TYPO3_MCP_ACCESS_TOKEN) conflicts.add("TYPO3_MCP_ACCESS_TOKEN");
    if (env.TYPO3_OAUTH_MODE === "mcp") conflicts.add("TYPO3_OAUTH_MODE");
  }
  if (conflicts.size) {
    throw new Error(
      `Scaffold requires legacy OAuth for ${siteUrl}. Back up your settings and clear ${humanList([...conflicts])} in .env.local, other development env files and your shell before retrying.`,
    );
  }
}

async function writeScaffoldEnvFile(filePath, content) {
  let merged = (await fileExists(filePath)) ? await readFile(filePath, "utf8") : "";
  for (const assignment of content.split("\n")) {
    const key = assignment.slice(0, assignment.indexOf("="));
    const pattern = new RegExp(`^([\\t ]*(?:export[\\t ]+)?)${key}[\\t ]*=.*$`, "gm");
    if (pattern.test(merged)) {
      merged = merged.replace(pattern, (_line, prefix) => `${prefix}${assignment}`);
    } else {
      merged += `${merged && !merged.endsWith("\n") ? "\n" : ""}${assignment}\n`;
    }
  }
  return writeFileIfChanged(filePath, merged);
}

function resolveProjectName(instanceDir, overrideName) {
  if (overrideName) return overrideName;
  const base = path.basename(path.resolve(instanceDir));
  return base
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "typo3-instance";
}

function createShellStep(name, commandLine, env = {}) {
  return {
    name,
    shellCommandLine: commandLine,
    env,
  };
}

function createNoteStep(name, note) {
  return { name, note };
}

function buildScaffoldSummary({
  projectName,
  instanceDir,
  backendUrl,
  credentials,
  oauthClientId,
  oauthClientSecret,
  hooks,
}) {
  const hookLines = [
    `- OAuth client registration hook: ${hooks.oauthClientCommand ? "configured" : "not configured"}`,
    `- Workspace creation hook: ${hooks.workspaceCommand ? "configured" : "not configured"}`,
    `- Demo content hook: ${hooks.demoContentCommand ? "configured" : "not configured"}`,
    `- News seeding hook: ${hooks.newsCommand ? "configured" : "not configured"}`,
  ];

  const manualSteps = [];
  if (!hooks.workspaceCommand) {
    manualSteps.push("Set TYPO3_SCAFFOLD_WORKSPACE_COMMAND to create the editorial workspace automatically.");
  }
  if (!hooks.demoContentCommand) {
    manualSteps.push("Set TYPO3_SCAFFOLD_DEMO_CONTENT_COMMAND to seed real pages and content elements.");
  }
  if (!hooks.newsCommand) {
    manualSteps.push("Set TYPO3_SCAFFOLD_NEWS_COMMAND if EXT:news is available and you want a demo article.");
  }
  if (!hooks.oauthClientCommand) {
    manualSteps.push("Set TYPO3_SCAFFOLD_OAUTH_CLIENT_COMMAND to register the OAuth client automatically.");
  }

  return [
    "# TYPO3 Scaffold Summary",
    "",
    `- Project name: ${projectName}`,
    `- Instance dir: ${instanceDir}`,
    `- TYPO3 backend URL: ${backendUrl}`,
    `- Chat app start command: pnpm dev`,
    `- OAuth client ID: ${oauthClientId}`,
    `- OAuth client secret: ${oauthClientSecret}`,
    `- Test editor username: ${credentials.editorUsername}`,
    `- Test editor password: ${credentials.editorPassword}`,
    "",
    "## Automation Hooks",
    "",
    ...hookLines,
    "",
    "## Manual Follow-Up",
    "",
    manualSteps.length > 0
      ? manualSteps.map((line) => `- ${line}`)
      : ["- All scaffold hooks are configured."],
    "",
  ]
    .flat()
    .join("\n");
}

function buildPlan(config, saved) {
  const siteUrl = config.siteUrl;
  const backendUrl = `${siteUrl}/typo3/`;
  const credentials = saved?.credentials ?? {
    adminUsername: process.env.TYPO3_SETUP_ADMIN_USERNAME || DEFAULT_ADMIN_USERNAME,
    adminPassword: process.env.TYPO3_SETUP_ADMIN_PASSWORD || generateSecret("Admin"),
    adminEmail: process.env.TYPO3_SETUP_ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL,
    editorUsername: process.env.TYPO3_TEST_EDITOR_USERNAME || DEFAULT_TEST_EDITOR_USERNAME,
    editorPassword:
      process.env.TYPO3_TEST_EDITOR_PASSWORD || generateSecret("Editor"),
    editorEmail: process.env.TYPO3_TEST_EDITOR_EMAIL || DEFAULT_TEST_EDITOR_EMAIL,
  };

  const oauthClientId = saved?.oauthClientId ??
    (process.env.TYPO3_OAUTH_CLIENT_ID || generateSecret("client"));
  const oauthClientSecret = saved?.oauthClientSecret ??
    (process.env.TYPO3_OAUTH_CLIENT_SECRET || generateSecret("secret"));
  const hooks = {
    workspaceCommand: normalizeCommandHook(
      process.env.TYPO3_SCAFFOLD_WORKSPACE_COMMAND,
    ),
    demoContentCommand: normalizeCommandHook(
      process.env.TYPO3_SCAFFOLD_DEMO_CONTENT_COMMAND,
    ),
    newsCommand: normalizeCommandHook(process.env.TYPO3_SCAFFOLD_NEWS_COMMAND),
    oauthClientCommand: normalizeCommandHook(
      process.env.TYPO3_SCAFFOLD_OAUTH_CLIENT_COMMAND,
    ),
  };
  const runtimeEnv = {
    TYPO3_BASE_URL: siteUrl,
    TYPO3_OAUTH_CLIENT_ID: oauthClientId,
    TYPO3_OAUTH_CLIENT_SECRET: oauthClientSecret,
    TYPO3_TEST_EDITOR_USERNAME: credentials.editorUsername,
    TYPO3_TEST_EDITOR_PASSWORD: credentials.editorPassword,
    TYPO3_TEST_EDITOR_EMAIL: credentials.editorEmail,
    TYPO3_SCAFFOLD_PROJECT_NAME: config.projectName,
    TYPO3_SCAFFOLD_INSTANCE_DIR: config.instanceDir,
    TYPO3_SCAFFOLD_BACKEND_URL: backendUrl,
    TYPO3_SCAFFOLD_SITE_NAME:
      process.env.TYPO3_SCAFFOLD_SITE_NAME || config.projectName,
    TYPO3_SCAFFOLD_WORKSPACE_NAME:
      process.env.TYPO3_SCAFFOLD_WORKSPACE_NAME || "Editorial Workspace",
  };

  const envFile = [
    `TYPO3_BASE_URL=${siteUrl}`,
    `TYPO3_OAUTH_CLIENT_ID=${oauthClientId}`,
    `TYPO3_OAUTH_CLIENT_SECRET=${oauthClientSecret}`,
    `TYPO3_TEST_EDITOR_USERNAME=${credentials.editorUsername}`,
    `TYPO3_TEST_EDITOR_PASSWORD=${credentials.editorPassword}`,
    `TYPO3_TEST_EDITOR_EMAIL=${credentials.editorEmail}`,
  ].join("\n");

  const summaryMarkdown = buildScaffoldSummary({
    projectName: config.projectName,
    instanceDir: config.instanceDir,
    backendUrl,
    credentials,
    oauthClientId,
    oauthClientSecret,
    hooks,
  });

  const optionalHookSteps = [
    hooks.workspaceCommand
      ? createShellStep(
          "Create editorial workspace",
          hooks.workspaceCommand,
          runtimeEnv,
        )
      : createNoteStep(
          "Create editorial workspace",
          "No TYPO3_SCAFFOLD_WORKSPACE_COMMAND configured. Set it to create the editorial workspace automatically.",
        ),
    hooks.demoContentCommand
      ? createShellStep(
          "Seed page tree and content",
          hooks.demoContentCommand,
          runtimeEnv,
        )
      : createNoteStep(
          "Seed page tree and content",
          "No TYPO3_SCAFFOLD_DEMO_CONTENT_COMMAND configured. Set it to seed real pages and content elements instead of only the styleguide demo data.",
        ),
    hooks.newsCommand
      ? createShellStep("Seed news article", hooks.newsCommand, runtimeEnv)
      : createNoteStep(
          "Seed news article",
          "No TYPO3_SCAFFOLD_NEWS_COMMAND configured. Set it if EXT:news is available.",
        ),
    hooks.oauthClientCommand
      ? createShellStep(
          "Register OAuth client",
          hooks.oauthClientCommand,
          runtimeEnv,
        )
      : createNoteStep(
          "Register OAuth client",
          "No TYPO3_SCAFFOLD_OAUTH_CLIENT_COMMAND configured. Use the generated credentials in .env.local or provide the hook to automate this step.",
        ),
  ];

  return {
    backendUrl,
    siteUrl,
    credentials,
    oauthClientId,
    oauthClientSecret,
    envFile,
    summaryMarkdown,
    steps: [
      {
        name: "Configure DDEV project",
        command: "ddev",
        args: [
          "config",
          "--auto",
          "--project-type=typo3",
          "--docroot=public",
          `--php-version=${config.phpVersion}`,
          `--project-name=${config.projectName}`,
        ],
      },
      { name: "Start DDEV", command: "ddev", args: ["start"] },
      {
        name: "Install TYPO3 base distribution",
        createsProject: true,
        command: "ddev",
        args: [
          "composer",
          "create-project",
          "typo3/cms-base-distribution:^13",
          "--no-interaction",
          "--prefer-dist",
        ],
      },
      {
        name: "Install TYPO3 MCP server",
        command: "ddev",
        args: ["composer", "require", "hn/typo3-mcp-server", "--no-interaction"],
      },
      {
        name: "Run TYPO3 setup",
        command: "ddev",
        args: ["typo3", "setup", "--force", "--no-interaction"],
        env: {
          TYPO3_DB_DRIVER: "mysqli",
          TYPO3_DB_HOST: "db",
          TYPO3_DB_PORT: "3306",
          TYPO3_DB_DBNAME: "db",
          TYPO3_DB_USERNAME: "db",
          TYPO3_DB_PASSWORD: "db",
          TYPO3_SETUP_ADMIN_USERNAME: credentials.adminUsername,
          TYPO3_SETUP_ADMIN_PASSWORD: credentials.adminPassword,
          TYPO3_SETUP_ADMIN_EMAIL: credentials.adminEmail,
          TYPO3_SETUP_CREATE_SITE: `${siteUrl}/`,
          TYPO3_PROJECT_NAME: config.projectName,
          TYPO3_SERVER_TYPE: "other",
        },
      },
      {
        name: "Create backend user groups",
        command: "ddev",
        args: ["typo3", "setup:begroups:default", "-g", "Both", "--no-interaction"],
      },
      {
        name: "Create test editor backend user",
        command: "ddev",
        args: ["typo3", "backend:user:create", "--no-interaction"],
        env: {
          TYPO3_BE_USER_NAME: credentials.editorUsername,
          TYPO3_BE_USER_EMAIL: credentials.editorEmail,
          TYPO3_BE_USER_PASSWORD: credentials.editorPassword,
          TYPO3_BE_USER_ADMIN: "0",
          TYPO3_BE_USER_MAINTAINER: "0",
          TYPO3_BE_USER_GROUPS:
            process.env.TYPO3_SCAFFOLD_EDITOR_GROUP_IDS || "",
        },
      },
      {
        name: "Activate helper extensions",
        command: "ddev",
        args: ["typo3", "extension:setup"],
      },
      {
        name: "Enable indexed_search",
        command: "ddev",
        args: ["typo3", "extension:activate", "indexed_search"],
      },
      {
        name: "Enable styleguide",
        command: "ddev",
        args: ["typo3", "extension:activate", "styleguide"],
      },
      {
        name: "Seed styleguide demo content",
        command: "ddev",
        args: ["typo3", "styleguide:generate", "-c"],
      },
      ...optionalHookSteps,
      {
        name: "Write .env.local",
        writeFile: ".env.local",
        content: envFile,
      },
      {
        name: "Write scaffold summary",
        writeFile: path.join(config.instanceDir, ".codex-scaffold", "summary.md"),
        content: summaryMarkdown,
      },
    ],
  };
}

async function printHelp() {
  console.log(`Usage: pnpm scaffold [--dry-run] [--force] [--instance-dir <dir>] [--php-version <version>] [--project-name <name>]`);
  console.log("");
  console.log("Optional automation hooks:");
  console.log("  TYPO3_SCAFFOLD_WORKSPACE_COMMAND      Shell command that creates the editorial workspace");
  console.log("  TYPO3_SCAFFOLD_DEMO_CONTENT_COMMAND   Shell command that seeds real pages/content");
  console.log("  TYPO3_SCAFFOLD_NEWS_COMMAND           Shell command that seeds an EXT:news article");
  console.log("  TYPO3_SCAFFOLD_OAUTH_CLIENT_COMMAND   Shell command that registers the OAuth client");
}

async function main() {
  const config = parseArgs(process.argv.slice(2));

  if (config.help) {
    await printHelp();
    return;
  }

  const repoRoot = process.cwd();
  const instanceDir = path.resolve(repoRoot, config.instanceDir);
  config.instanceDir = instanceDir;
  const statePath = path.join(instanceDir, ".codex-scaffold", "state.json");
  const envPath = path.join(repoRoot, ".env.local");
  const summaryPath = path.join(instanceDir, ".codex-scaffold", "summary.md");

  // DDEV requires a clean Composer root until create-project finishes.
  const saved = await loadState(statePath);
  let checkpointPath = saved ? statePath : path.join(instanceDir, ".ddev", ".codex-scaffold.json");
  const existing = saved ?? await loadState(checkpointPath);
  config.projectName = existing?.projectName ?? resolveProjectName(instanceDir, config.projectName);
  config.siteUrl = existing?.siteUrl ?? `https://${config.projectName}.ddev.site`;
  checkScaffoldConnection(repoRoot, config.siteUrl);

  if (existing?.status === "complete") {
    console.log(`Scaffold already set up for ${existing.projectName}.`);
    console.log(`Private credentials: ${statePath}`);
    console.log(`TYPO3 backend URL: ${existing.backendUrl}`);
    console.log(`Chat app start command: pnpm dev`);
    if (config.dryRun) {
      console.log("Dry run complete. Nothing was written.");
      return;
    }
    await chmod(statePath, 0o600);
    if (config.force || !(await fileExists(envPath))) {
      await writeScaffoldEnvFile(envPath, existing.envFile);
    }
    if (config.force || !(await fileExists(summaryPath))) {
      await writeFileIfChanged(summaryPath, existing.summaryMarkdown);
    }
    return;
  }

  const plan = buildPlan(config, existing);
  const start = existing ? plan.steps.findIndex((step) => step.name === existing.nextStep) : 0;
  if (start < 0 || (existing && plan.steps[start].note)) {
    throw new Error(`Cannot resume the saved step. Check your scaffold hooks and ${statePath}.`);
  }
  if (existing) console.log(`Resuming incomplete scaffold at "${existing.nextStep}".`);
  const missingPrereqs = [];
  if (!config.dryRun) {
    for (const command of ["ddev", "composer", "php"]) {
      if (!(await canRun(command))) {
        missingPrereqs.push(command);
      }
    }
  }

  if (missingPrereqs.length > 0) {
    console.error(`Missing prerequisite(s): ${humanList(missingPrereqs)}.`);
    console.error("Install them or rerun with --dry-run to preview the scaffold plan.");
    process.exitCode = 1;
    return;
  }

  const state = {
    version: SCAFFOLD_STATE_VERSION,
    projectName: config.projectName,
    instanceDir,
    backendUrl: plan.backendUrl,
    siteUrl: plan.siteUrl,
    oauthClientId: plan.oauthClientId,
    oauthClientSecret: plan.oauthClientSecret,
    credentials: plan.credentials,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  };
  const secrets = [
    plan.credentials.adminPassword,
    plan.credentials.editorPassword,
    plan.oauthClientSecret,
    process.env.TYPO3_SETUP_ADMIN_PASSWORD,
    process.env.TYPO3_TEST_EDITOR_PASSWORD,
    process.env.TYPO3_OAUTH_CLIENT_SECRET,
  ].filter(Boolean);
  if (!config.dryRun) {
    await ensureDir(path.dirname(checkpointPath));
  }

  console.log(`Scaffolding TYPO3 instance in ${instanceDir}`);
  console.log(`Project name: ${config.projectName}`);
  console.log(`Mode: ${config.dryRun ? "dry-run" : "execute"}`);
  console.log(`Private credentials: ${checkpointPath}`);
  console.log("");

  for (const step of plan.steps.slice(start)) {
    if (step.note) {
      console.log(`- ${step.name}: ${step.note}`);
      continue;
    }

    console.log(`- ${step.name}`);
    if (!config.dryRun) {
      await saveState(checkpointPath, { ...state, status: "incomplete", nextStep: step.name });
    }

    if (step.writeFile) {
      const targetPath = path.resolve(repoRoot, step.writeFile);
      console.log(`  write ${targetPath}`);
      if (config.dryRun) {
        continue;
      }
      if (targetPath === envPath) {
        await writeScaffoldEnvFile(targetPath, step.content);
      } else {
        await writeFileIfChanged(targetPath, step.content);
      }
      continue;
    }

    if (step.shellCommandLine) {
      console.log("  Run configured shell hook");
      if (config.dryRun) {
        continue;
      }
      await runShell(step.shellCommandLine, {
        cwd: instanceDir,
        env: step.env,
        secrets,
      });
      continue;
    }

    const commandLine = commandString(step.command, step.args);
    console.log(`  ${commandLine}`);

    if (config.dryRun) {
      continue;
    }

    await run(step.command, step.args, {
      cwd: instanceDir,
      env: step.env,
      secrets,
    });
    if (step.createsProject) {
      await ensureDir(path.dirname(statePath));
      await rename(checkpointPath, statePath);
      checkpointPath = statePath;
      console.log(`Private credentials moved to: ${statePath}`);
    }
  }

  if (config.dryRun) {
    console.log("");
    console.log("Dry run complete. Nothing was written.");
    console.log(`Planned .env.local path: ${envPath}`);
    console.log(`Planned TYPO3 backend URL: ${plan.backendUrl}`);
    return;
  }

  await saveState(statePath, {
    ...state,
    status: "complete",
    envFile: plan.envFile,
    summaryMarkdown: plan.summaryMarkdown,
  });

  console.log("");
  console.log("Scaffold complete.");
  console.log(`TYPO3 backend URL: ${plan.backendUrl}`);
  console.log(`Project directory: ${plan.siteUrl}`);
  console.log(`Chat app start command: pnpm dev`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
