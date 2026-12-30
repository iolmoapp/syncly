import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type {
  HostExportBundle,
  HostImportResult,
  HostPluginDescriptor,
  HostSummary,
  PortableFileEntry,
} from "../shared/contracts.ts";
import {
  type HostSettingsSectionId,
  SUPPORTED_LOGIN_PROVIDERS,
  detokenizeHomePaths,
  extractPortablePaseoConfig,
  isSafeId,
  isSafeRelativePath,
  mergePortablePaseoConfig,
  rewriteJsonStrings,
  tokenizeHomePaths,
} from "../shared/host-settings.ts";

const execFileAsync = promisify(execFile);

const MAX_REGULAR_FILE_BYTES = 2 * 1024 * 1024; // 2 MB per config/skill file
const MAX_SKILLS_TOTAL_BYTES = 25 * 1024 * 1024; // 25 MB cap for skill directories
const MAX_PLUGIN_ARCHIVE_FILE_BYTES = 5 * 1024 * 1024; // 5 MB per file in local plugin archive
const MAX_PLUGIN_ARCHIVE_TOTAL_BYTES = 30 * 1024 * 1024; // 30 MB raw source cap per local plugin

function isStrictChildPath(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return (
    rel.length > 0 &&
    rel !== "." &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function resolveSafeChildDir(parentDir: string, segment: string, label: string): string {
  if (!isSafeId(segment)) {
    throw new Error(`Invalid ${label}.`);
  }
  const resolvedParent = path.resolve(parentDir);
  const child = path.resolve(resolvedParent, segment);
  if (!isStrictChildPath(resolvedParent, child)) {
    throw new Error(`Resolved ${label} escapes its parent directory.`);
  }
  return child;
}

function safeRemoveDirWithin(parentDir: string, targetDir: string): void {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetDir);
  if (!isStrictChildPath(resolvedParent, resolvedTarget)) {
    throw new Error("Refusing to remove directory outside its intended parent.");
  }
  if (!fs.existsSync(resolvedTarget)) return;
  if (fs.existsSync(resolvedParent)) {
    const realParent = fs.realpathSync(resolvedParent);
    const realTargetParent = fs.realpathSync(path.dirname(resolvedTarget));
    if (realTargetParent !== realParent && !isStrictChildPath(realParent, realTargetParent)) {
      throw new Error("Refusing to remove directory whose real parent escapes staging root.");
    }
  }
  fs.rmSync(resolvedTarget, { recursive: true, force: true });
}

const EXCLUDED_PLUGIN_DATA_ROOTS = new Set([
  "syncly",
  "voice-kit",
  "paseo-vscode",
  "shared-browser",
  "forkly",
  "token-tally",
  "agent-observatory",
  "antigravity-accounts",
]);

const EXCLUDED_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".turbo",
  "sessions",
  "agy-sessions",
  "uploads",
  "attachments",
  "desktop-attachments",
  "brain",
  "conversations",
  "annotations",
  "media_cas",
  "implicit",
  "cache",
  "crashes",
  "log",
  "logs",
  "daemon",
  "updater",
  "persistent_terminals",
  "plugin_cli_shims",
  "bin",
  "shadow",
  "backups",
  "archived_sessions",
  "file-history",
  "downloads",
]);

const EXCLUDED_PLUGIN_ARCHIVE_DIRS = new Set([
  "node_modules",
  ".git",
  ".turbo",
  ".next",
  ".cache",
  "coverage",
]);

const CLAUDE_JSON_AUTH_KEYS = [
  "oauthAccount",
  "userID",
  "hasCompletedOnboarding",
  "lastOnboardingVersion",
  "autoUpdates",
  "hasSeenAutoDefaultNotice",
  "opusProMigrationComplete",
  "sonnet1m45MigrationComplete",
  "installMethod",
] as const;

const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
const AGY_CRED_SCOPE_LOGICAL_PATH = "__agy_credential_scope__";

export type ExecRunner = (
  file: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export interface HostTransferEnv {
  readonly serverId: string;
  readonly hostname: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly homeDir: string;
  readonly paseoHome: string;
  readonly exec: ExecRunner;
}

export function createDefaultExecRunner(): ExecRunner {
  return async (file, args, opts) => {
    try {
      const res = await execFileAsync(file, args, {
        cwd: opts?.cwd,
        timeout: opts?.timeoutMs ?? 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: opts?.env ?? buildAugmentedEnv(os.homedir()),
      });
      return {
        stdout: typeof res.stdout === "string" ? res.stdout : String(res.stdout ?? ""),
        stderr: typeof res.stderr === "string" ? res.stderr : String(res.stderr ?? ""),
        exitCode: 0,
      };
    } catch (err) {
      const e = err as {
        stdout?: string | Buffer;
        stderr?: string | Buffer;
        code?: number | string;
        message?: string;
      };
      return {
        stdout: e.stdout ? String(e.stdout) : "",
        stderr: e.stderr ? String(e.stderr) : e.message || "Command failed",
        exitCode: typeof e.code === "number" ? e.code : 1,
      };
    }
  };
}

function buildAugmentedEnv(homeDir: string): NodeJS.ProcessEnv {
  const extraDirs = [
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, ".paseo", "bin"),
    path.join(homeDir, ".npm-global", "bin"),
    path.join(homeDir, ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/Applications/Paseo.app/Contents/Resources/bin",
    "/opt/Paseo/resources/bin",
    path.resolve(process.execPath, "..", "..", "Resources", "bin"),
    path.resolve(process.execPath, "..", "resources", "bin"),
    path.dirname(process.execPath),
  ];
  if (process.platform === "win32") {
    if (process.env.LOCALAPPDATA) {
      extraDirs.push(path.join(process.env.LOCALAPPDATA, "Programs", "Paseo", "resources", "bin"));
    }
    if (process.env.APPDATA) {
      extraDirs.push(path.join(process.env.APPDATA, "npm"));
    }
  }
  const curPath = process.env.PATH ?? "";
  const merged = [...extraDirs, ...curPath.split(path.delimiter).filter(Boolean)];
  const deduped = Array.from(new Set(merged));
  return {
    ...process.env,
    PATH: deduped.join(path.delimiter),
  };
}

function resolveExecutable(name: string, homeDir: string, platform: NodeJS.Platform): string | null {
  const candidates: string[] = [];
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const env = buildAugmentedEnv(homeDir);
  const searchDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);

  for (const dir of searchDirs) {
    for (const ext of exts) {
      candidates.push(path.join(dir, `${name}${ext}`));
    }
  }
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        if (platform === "win32") return candidate;
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // Continue searching.
    }
  }
  return null;
}

function atomicWriteFile(targetPath: string, data: string | Buffer, mode?: number): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.syncly.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, data, mode !== undefined ? { mode } : undefined);
  fs.renameSync(tmpPath, targetPath);
  if (mode !== undefined && process.platform !== "win32") {
    try {
      fs.chmodSync(targetPath, mode);
    } catch {
      // Best-effort chmod.
    }
  }
}

function readJsonFileSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isSensitiveFilename(relPath: string): boolean {
  const base = path.basename(relPath).toLowerCase();
  return (
    base.includes("auth") ||
    base.includes("token") ||
    base.includes("cookie") ||
    base.includes("credential") ||
    base === ".env" ||
    base === "api-key" ||
    base === "gateway.env" ||
    base === "session_state.json"
  );
}

function shouldSkipRegularFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === ".ds_store" || lower === "thumbs.db") return true;
  if (
    lower.endsWith(".log") ||
    lower.endsWith(".lock") ||
    lower.endsWith(".db") ||
    lower.endsWith(".db-wal") ||
    lower.endsWith(".db-shm") ||
    lower.endsWith(".sqlite") ||
    lower.endsWith(".tmp") ||
    lower.endsWith(".tgz")
  ) {
    return true;
  }
  if (lower.includes(".bak") || lower.includes(".backup-") || lower.includes(".pre-")) {
    return true;
  }
  return false;
}

function readPortableFile(
  absPath: string,
  relPath: string,
  env: HostTransferEnv,
  opts: { tokenize?: boolean; maxBytes?: number; forceMode?: number } = {},
): PortableFileEntry | null {
  try {
    const stat = fs.lstatSync(absPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    if (stat.size > (opts.maxBytes ?? MAX_REGULAR_FILE_BYTES)) return null;

    const rawBuf = fs.readFileSync(absPath);
    const mode = opts.forceMode ?? (isSensitiveFilename(relPath) ? 0o600 : stat.mode & 0o777);

    // Heuristic: treat as UTF-8 text when tokenize is requested and no NUL bytes exist.
    const looksText = opts.tokenize && !rawBuf.includes(0);
    if (looksText) {
      const text = rawBuf.toString("utf8");
      return {
        relPath,
        encoding: "utf8",
        content: tokenizeHomePaths(text, env.homeDir, env.paseoHome),
        mode,
        tokenizePaths: true,
      };
    }

    return {
      relPath,
      encoding: "base64",
      content: rawBuf.toString("base64"),
      mode,
      tokenizePaths: false,
    };
  } catch {
    return null;
  }
}

function writePortableFile(
  baseDir: string,
  entry: PortableFileEntry,
  env: HostTransferEnv,
): boolean {
  if (!isSafeRelativePath(entry.relPath)) return false;
  const targetPath = path.resolve(baseDir, entry.relPath);
  if (!isStrictChildPath(baseDir, targetPath)) {
    return false;
  }

  const mode =
    entry.mode !== undefined
      ? entry.mode
      : isSensitiveFilename(entry.relPath)
        ? 0o600
        : undefined;

  if (entry.encoding === "utf8") {
    const content = entry.tokenizePaths
      ? detokenizeHomePaths(entry.content, env.homeDir, env.paseoHome)
      : entry.content;
    atomicWriteFile(targetPath, content, mode);
    return true;
  }

  const buf = Buffer.from(entry.content, "base64");
  atomicWriteFile(targetPath, buf, mode);
  return true;
}

interface RawPluginRegistryRef {
  id?: string;
  url?: string;
}

interface RawPluginIdentity {
  kind?: string;
  path?: string;
  remote?: string;
  pluginPath?: string;
  package?: string;
  registry?: RawPluginRegistryRef;
}

interface RawPaseoPluginLsItem {
  id?: string;
  name?: string;
  path?: string;
  enabled?: boolean;
  required?: boolean;
  installation?: {
    identity?: RawPluginIdentity;
    currentRevision?: string;
  };
}

const DEFAULT_PASEO_REGISTRY_HOST = "plugins.paseo.sh";

function formatRegistryInstallSpec(registry?: RawPluginRegistryRef): string | null {
  const id = typeof registry?.id === "string" ? registry.id.trim() : "";
  if (!id) return null;
  const rawUrl = typeof registry?.url === "string" ? registry.url.trim() : "";
  if (!rawUrl) return id;
  try {
    const host = new URL(rawUrl).host.toLowerCase();
    if (host && host !== DEFAULT_PASEO_REGISTRY_HOST) {
      return `${host}/${id}`;
    }
  } catch {
    // Keep bare owner/slug if URL cannot be parsed.
  }
  return id;
}

function isManagedPaseoPluginPath(candidatePath: string, paseoHome: string): boolean {
  if (!candidatePath) return false;
  const managedRoot = path.resolve(paseoHome, "plugins");
  return isStrictChildPath(managedRoot, candidatePath);
}

function readPluginSourcesMap(paseoHome: string): Record<string, RawPluginIdentity> {
  const parsed = readJsonFileSafe(path.join(paseoHome, "plugins", "sources.json"));
  if (!parsed) return {};
  const out: Record<string, RawPluginIdentity> = {};
  for (const [id, val] of Object.entries(parsed)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      out[id] = val as RawPluginIdentity;
    }
  }
  return out;
}

function inferGitSourceFromManagedCheckout(
  pluginPathAbs: string,
  paseoHome: string,
): { remote: string; pluginPath?: string } | null {
  const managedRoot = path.resolve(paseoHome, "plugins");
  let cursor = path.resolve(pluginPathAbs);
  let checkoutRoot: string | null = null;
  while (isStrictChildPath(managedRoot, cursor)) {
    if (fs.existsSync(path.join(cursor, ".git", "config"))) {
      checkoutRoot = cursor;
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (!checkoutRoot) return null;
  try {
    const gitCfg = fs.readFileSync(path.join(checkoutRoot, ".git", "config"), "utf8");
    const originBlock = gitCfg.match(/\[remote\s+"origin"\]([\s\S]*?)(?=\n\[|$)/);
    const urlMatch = originBlock?.[1]?.match(/^\s*url\s*=\s*(.+)$/m);
    const remote = urlMatch?.[1]?.trim();
    if (!remote) return null;
    const relSubdir = path.relative(checkoutRoot, path.resolve(pluginPathAbs)).replace(/\\/g, "/");
    return {
      remote,
      ...(relSubdir && relSubdir !== "." ? { pluginPath: relSubdir } : {}),
    };
  } catch {
    return null;
  }
}

function classifyPluginSource(
  id: string,
  rawPath: string,
  identity: RawPluginIdentity | undefined,
  sourceEntry: RawPluginIdentity | undefined,
  paseoHome: string,
): {
  sourceKind: HostPluginDescriptor["sourceKind"];
  installSpec: string;
  pluginPath?: string;
  hasLocalArchive: boolean;
} | null {
  // 1. Paseo marketplace plugins (both git-backed and npm-backed) always install from Paseo Plugins.
  const registrySpec =
    formatRegistryInstallSpec(identity?.registry) ??
    formatRegistryInstallSpec(sourceEntry?.registry);
  if (registrySpec) {
    return {
      sourceKind: "registry",
      installSpec: registrySpec,
      hasLocalArchive: false,
    };
  }

  // 2. Direct Git plugins install from their Git remote (never cloned as local folders).
  const gitRemote =
    (identity?.kind === "git" && identity.remote) ||
    (sourceEntry?.kind === "git" && sourceEntry.remote) ||
    "";
  if (gitRemote) {
    const rawSub = identity?.pluginPath ?? sourceEntry?.pluginPath;
    const pluginPath = rawSub && rawSub !== "." ? rawSub : undefined;
    return {
      sourceKind: "git",
      installSpec: gitRemote,
      pluginPath,
      hasLocalArchive: false,
    };
  }

  // 3. Direct npm plugins install from npm (never cloned as local folders).
  const npmPkg =
    (identity?.kind === "npm" && identity.package) ||
    (sourceEntry?.kind === "npm" && sourceEntry.package) ||
    "";
  if (npmPkg) {
    return {
      sourceKind: "npm",
      installSpec: npmPkg.startsWith("npm:") ? npmPkg : `npm:${npmPkg}`,
      hasLocalArchive: false,
    };
  }

  const effectivePath = identity?.path || rawPath || "";
  if (!effectivePath) return null;

  // 4. Never clone Paseo's managed <paseoHome>/plugins/ directory as a local folder plugin.
  if (isManagedPaseoPluginPath(effectivePath, paseoHome)) {
    const inferredGit = inferGitSourceFromManagedCheckout(effectivePath, paseoHome);
    if (inferredGit) {
      return {
        sourceKind: "git",
        installSpec: inferredGit.remote,
        pluginPath: inferredGit.pluginPath,
        hasLocalArchive: false,
      };
    }
    return null;
  }

  // 5. True local directory plugin -> clone locally onto target hosts.
  return {
    sourceKind: "directory",
    installSpec: effectivePath,
    hasLocalArchive: id !== "syncly",
  };
}

async function listInstalledPlugins(env: HostTransferEnv): Promise<HostPluginDescriptor[]> {
  const sourcesMap = readPluginSourcesMap(env.paseoHome);
  const paseoBin = resolveExecutable("paseo", env.homeDir, env.platform);
  if (paseoBin) {
    const res = await env.exec(
      paseoBin,
      ["plugin", "ls", "--home", env.paseoHome, "--json"],
      { timeoutMs: 15_000 },
    );
    if (res.exitCode === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout) as unknown;
        if (Array.isArray(parsed)) {
          const out: HostPluginDescriptor[] = [];
          for (const raw of parsed as RawPaseoPluginLsItem[]) {
            if (!raw || typeof raw.id !== "string" || !raw.id) continue;
            const classified = classifyPluginSource(
              raw.id,
              raw.path || "",
              raw.installation?.identity,
              sourcesMap[raw.id],
              env.paseoHome,
            );
            if (!classified) continue;

            out.push({
              id: raw.id,
              name: typeof raw.name === "string" ? raw.name : undefined,
              enabled: raw.enabled !== false,
              required: raw.required === true,
              sourceKind: classified.sourceKind,
              installSpec: classified.installSpec,
              revision:
                typeof raw.installation?.currentRevision === "string"
                  ? raw.installation.currentRevision
                  : undefined,
              pluginPath: classified.pluginPath,
              isSelf: raw.id === "syncly",
              hasLocalArchive: classified.hasLocalArchive,
            });
          }
          if (out.length > 0) return out;
        }
      } catch {
        // Fall back to config.json + plugins/sources.json below.
      }
    }
  }

  // Fallback: inspect config.json `plugins` map enriched with plugins/sources.json.
  const cfg = readJsonFileSafe(path.join(env.paseoHome, "config.json"));
  const plugins =
    cfg?.plugins && typeof cfg.plugins === "object" && !Array.isArray(cfg.plugins)
      ? (cfg.plugins as Record<string, Record<string, unknown>>)
      : {};
  const out: HostPluginDescriptor[] = [];
  for (const [id, entry] of Object.entries(plugins)) {
    const rawPath = typeof entry.path === "string" ? entry.path : "";
    const classified = classifyPluginSource(id, rawPath, undefined, sourcesMap[id], env.paseoHome);
    if (!classified) continue;
    out.push({
      id,
      enabled: entry.enabled !== false,
      required: entry.required === true,
      sourceKind: classified.sourceKind,
      installSpec: classified.installSpec,
      pluginPath: classified.pluginPath,
      isSelf: id === "syncly",
      hasLocalArchive: classified.hasLocalArchive,
    });
  }
  return out;
}

/** Extracts Codex MCP sections (`# mcpsly:start..end` and `[mcp_servers.*]`) from `config.toml`. */
export function extractCodexMcpSections(toml: string): string | null {
  const lines = toml.split(/\r?\n/);
  const captured: string[] = [];
  let inMcpslyBlock = false;
  let inMcpTable = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "# mcpsly:start") {
      inMcpslyBlock = true;
      inMcpTable = false;
      captured.push(line);
      continue;
    }
    if (trimmed === "# mcpsly:end" && inMcpslyBlock) {
      captured.push(line);
      inMcpslyBlock = false;
      continue;
    }
    if (inMcpslyBlock) {
      captured.push(line);
      continue;
    }
    if (/^\[/.test(trimmed)) {
      inMcpTable = /^\[+mcp_servers(\.|\])/.test(trimmed);
      if (inMcpTable) captured.push(line);
      continue;
    }
    if (inMcpTable) {
      captured.push(line);
    }
  }

  const joined = captured.join("\n").trim();
  return joined.length > 0 ? joined : null;
}

/** Replaces existing MCP sections in Codex `config.toml` with incoming MCP block, preserving other settings. */
export function mergeCodexMcpSections(existingToml: string, incomingMcpBlock: string): string {
  const lines = existingToml.split(/\r?\n/);
  const kept: string[] = [];
  let inMcpslyBlock = false;
  let inMcpTable = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "# mcpsly:start") {
      inMcpslyBlock = true;
      continue;
    }
    if (trimmed === "# mcpsly:end" && inMcpslyBlock) {
      inMcpslyBlock = false;
      continue;
    }
    if (inMcpslyBlock) continue;

    if (/^\[/.test(trimmed)) {
      inMcpTable = /^\[+mcp_servers(\.|\])/.test(trimmed);
      if (!inMcpTable) kept.push(line);
      continue;
    }
    if (!inMcpTable) {
      kept.push(line);
    }
  }

  const base = kept.join("\n").trimEnd();
  const block = incomingMcpBlock.trim();
  if (!base) return `${block}\n`;
  if (!block) return `${base}\n`;
  return `${base}\n\n${block}\n`;
}

function agyCredentialScopeAbsPath(homeDir: string, platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "antigravity", "credential-user-scope");
  }
  return path.join(homeDir, ".config", "antigravity", "credential-user-scope");
}

async function detectAvailableLogins(env: HostTransferEnv): Promise<string[]> {
  const detected: string[] = [];

  // 1. Claude (macOS Keychain metadata-only probe — no password prompt — OR Linux credentials file)
  let hasClaude = fs.existsSync(path.join(env.homeDir, ".claude", ".credentials.json"));
  if (!hasClaude && env.platform === "darwin") {
    const secRes = await env.exec(
      "security",
      ["find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE],
      { timeoutMs: 4_000 },
    );
    hasClaude = secRes.exitCode === 0;
  }
  if (!hasClaude) {
    const claudeJson = readJsonFileSafe(path.join(env.homeDir, ".claude.json"));
    if (claudeJson?.oauthAccount) hasClaude = true;
  }
  if (hasClaude) detected.push("Claude");

  // 2. Codex
  if (
    fs.existsSync(path.join(env.homeDir, ".codex", "auth.json")) ||
    fs.existsSync(path.join(env.homeDir, ".codex", ".env"))
  ) {
    detected.push("Codex");
  }

  // 3. OpenCode
  if (fs.existsSync(path.join(env.homeDir, ".local", "share", "opencode", "auth.json"))) {
    detected.push("OpenCode");
  }

  // 4. Pi
  if (fs.existsSync(path.join(env.homeDir, ".pi", "agent", "auth.json"))) {
    detected.push("Pi");
  }

  // 5. Antigravity (system or Antigravitly accounts)
  const agyAccountsDir = path.join(env.paseoHome, "plugin-data", "antigravitly", "accounts");
  let hasAgy =
    fs.existsSync(path.join(env.homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token")) ||
    fs.existsSync(
      path.join(env.homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"),
    );
  let hasGem = fs.existsSync(
    path.join(env.paseoHome, "plugin-data", "antigravitly", "gateway", "cookie.txt"),
  );

  if (fs.existsSync(agyAccountsDir)) {
    try {
      for (const acc of fs.readdirSync(agyAccountsDir)) {
        const accPath = path.join(agyAccountsDir, acc);
        if (!fs.statSync(accPath).isDirectory()) continue;
        if (
          fs.existsSync(
            path.join(accPath, "agy-home", ".gemini", "antigravity-cli", "antigravity-oauth-token"),
          ) ||
          fs.existsSync(
            path.join(
              accPath,
              "agy-home",
              ".gemini",
              "antigravity-cli",
              "antigravity-oauth-token-unified",
            ),
          )
        ) {
          hasAgy = true;
        }
        for (const sub of fs.readdirSync(accPath)) {
          if (sub.startsWith("session-") && fs.existsSync(path.join(accPath, sub, "cookie.txt"))) {
            hasGem = true;
          }
        }
      }
    } catch {
      // Ignore unreadable account dir.
    }
  }

  if (hasAgy) detected.push("Antigravity");
  if (hasGem) detected.push("Gem CLI");

  return detected;
}

function detectInstalledClis(env: HostTransferEnv): string[] {
  const out: string[] = [];
  for (const p of SUPPORTED_LOGIN_PROVIDERS) {
    if (resolveExecutable(p.cliBinary, env.homeDir, env.platform)) {
      out.push(p.cliBinary);
    }
  }
  return out;
}

function countMcpServers(env: HostTransferEnv): number {
  const names = new Set<string>();
  const mcpsly = readJsonFileSafe(path.join(env.paseoHome, "plugin-data", "mcpsly", "state.json"));
  const defaults = mcpsly?.defaults as Record<string, unknown> | undefined;
  if (defaults && typeof defaults === "object") {
    for (const k of Object.keys(defaults)) names.add(k);
  }
  const claudeJson = readJsonFileSafe(path.join(env.homeDir, ".claude.json"));
  const claudeMcps = claudeJson?.mcpServers as Record<string, unknown> | undefined;
  if (claudeMcps && typeof claudeMcps === "object") {
    for (const k of Object.keys(claudeMcps)) names.add(k);
  }
  const agyMcp = readJsonFileSafe(path.join(env.paseoHome, "plugin-data", "antigravitly", "mcp.json"));
  const agyServers = agyMcp?.mcpServers as Record<string, unknown> | undefined;
  if (agyServers && typeof agyServers === "object") {
    for (const k of Object.keys(agyServers)) names.add(k);
  }
  return names.size;
}

function countSkills(env: HostTransferEnv): number {
  const skillNames = new Set<string>();
  const roots = [
    path.join(env.homeDir, ".agents", "skills"),
    path.join(env.homeDir, ".claude", "skills"),
    path.join(env.homeDir, ".codex", "skills"),
    path.join(env.homeDir, ".config", "opencode", "skills"),
    path.join(env.homeDir, ".pi", "agent", "skills"),
  ];
  for (const root of roots) {
    try {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root)) {
        if (entry.startsWith(".")) continue;
        skillNames.add(entry);
      }
    } catch {
      // Ignore unreadable dir.
    }
  }
  return skillNames.size;
}

export async function getHostSummary(env: HostTransferEnv): Promise<HostSummary> {
  const cfg = readJsonFileSafe(path.join(env.paseoHome, "config.json")) ?? {};
  const daemon = (cfg.daemon as Record<string, unknown> | undefined) ?? {};
  const terminalProfiles = Array.isArray(daemon.terminalProfiles) ? daemon.terminalProfiles : [];
  const plugins = await listInstalledPlugins(env);
  const detectedLogins = await detectAvailableLogins(env);
  const detectedClis = detectInstalledClis(env);

  return {
    serverId: env.serverId,
    hostname: env.hostname,
    platform: env.platform,
    arch: env.arch,
    homeDir: env.homeDir,
    paseoHome: env.paseoHome,
    pluginCount: plugins.length,
    enabledPluginCount: plugins.filter((p) => p.enabled).length,
    localPluginCount: plugins.filter((p) => p.sourceKind === "directory" && !p.isSelf).length,
    marketplacePluginCount: plugins.filter((p) => p.sourceKind === "registry").length,
    terminalProfileCount: terminalProfiles.length,
    detectedLogins,
    detectedClis,
    mcpServerCount: countMcpServers(env),
    skillCount: countSkills(env),
  };
}

function walkFilesIntoPortableList(
  rootDir: string,
  relPrefix: string,
  env: HostTransferEnv,
  out: PortableFileEntry[],
  budget: { remainingBytes: number },
  opts: {
    skipDirs?: ReadonlySet<string>;
    tokenize?: boolean;
    maxFileBytes?: number;
    skipSymlinks?: boolean;
  } = {},
): void {
  if (!fs.existsSync(rootDir) || budget.remainingBytes <= 0) return;

  const visit = (dir: string, relBase: string) => {
    if (budget.remainingBytes <= 0) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (budget.remainingBytes <= 0) return;
      const name = entry.name;
      const abs = path.join(dir, name);
      const rel = relBase ? `${relBase}/${name}` : name;

      if (entry.isSymbolicLink()) {
        if (opts.skipSymlinks !== false) continue;
      }

      if (entry.isDirectory()) {
        if ((opts.skipDirs ?? EXCLUDED_DIR_NAMES).has(name)) continue;
        visit(abs, rel);
        continue;
      }

      if (!entry.isFile()) continue;
      if (shouldSkipRegularFile(name)) continue;

      const file = readPortableFile(abs, rel, env, {
        tokenize: opts.tokenize,
        maxBytes: Math.min(opts.maxFileBytes ?? MAX_REGULAR_FILE_BYTES, budget.remainingBytes),
      });
      if (file) {
        budget.remainingBytes -= Buffer.byteLength(file.content, "utf8");
        out.push(file);
      }
    }
  };

  visit(rootDir, relPrefix);
}

function readStrippedStateJson(
  absPath: string,
  relPath: string,
  env: HostTransferEnv,
): PortableFileEntry | null {
  const parsed = readJsonFileSafe(absPath);
  if (!parsed) return null;
  const cleaned: Record<string, unknown> = { ...parsed };
  if ("sessions" in cleaned) {
    cleaned.sessions = {};
  }
  const tokenized = rewriteJsonStrings(cleaned, (s) =>
    tokenizeHomePaths(s, env.homeDir, env.paseoHome),
  );
  return {
    relPath,
    encoding: "utf8",
    content: `${JSON.stringify(tokenized, null, 2)}\n`,
    mode: 0o600,
    tokenizePaths: true,
  };
}

export async function exportHostBundle(
  env: HostTransferEnv,
  input: {
    sections: readonly HostSettingsSectionId[];
    includeLocalPluginArchives: boolean;
  },
): Promise<{ bundle: HostExportBundle; localPluginIdsToTransfer: string[] }> {
  const sectionSet = new Set(input.sections);
  const warnings: string[] = [];
  const detectedLogins: string[] = [];

  const rawCfg = readJsonFileSafe(path.join(env.paseoHome, "config.json")) ?? {};
  const paseoConfig = extractPortablePaseoConfig(rawCfg, input.sections, env.homeDir, env.paseoHome);

  let plugins: HostPluginDescriptor[] | undefined;
  let pluginSettingsFiles: PortableFileEntry[] | undefined;
  let pluginDataFiles: PortableFileEntry[] | undefined;
  const localPluginIdsToTransfer: string[] = [];

  if (sectionSet.has("plugins")) {
    const rawPlugins = await listInstalledPlugins(env);
    plugins = rawPlugins.map((p) =>
      p.sourceKind === "directory"
        ? {
            ...p,
            installSpec: tokenizeHomePaths(p.installSpec, env.homeDir, env.paseoHome),
            hasLocalArchive: !p.isSelf,
          }
        : {
            ...p,
            hasLocalArchive: false,
          },
    );
    if (input.includeLocalPluginArchives) {
      for (const p of rawPlugins) {
        if (p.sourceKind === "directory" && !p.isSelf) {
          localPluginIdsToTransfer.push(p.id);
        }
      }
    }

    // Export all ~/.paseo/plugin-settings/<plugin>/*.json
    pluginSettingsFiles = [];
    const settingsBudget = { remainingBytes: 10 * 1024 * 1024 };
    walkFilesIntoPortableList(
      path.join(env.paseoHome, "plugin-settings"),
      "plugin-settings",
      env,
      pluginSettingsFiles,
      settingsBudget,
      { tokenize: true },
    );

    // Export curated non-session plugin-data files for installed plugins only.
    pluginDataFiles = [];
    const dataBudget = { remainingBytes: 15 * 1024 * 1024 };
    const installedIds = new Set(plugins.map((p) => p.id));
    const pluginDataRoot = path.join(env.paseoHome, "plugin-data");
    if (fs.existsSync(pluginDataRoot)) {
      for (const pluginId of installedIds) {
        if (EXCLUDED_PLUGIN_DATA_ROOTS.has(pluginId)) continue;
        const pDir = path.join(pluginDataRoot, pluginId);
        if (!fs.existsSync(pDir)) continue;

        if (pluginId === "mcpsly" || pluginId === "skillsly") {
          const stripped = readStrippedStateJson(
            path.join(pDir, "state.json"),
            `plugin-data/${pluginId}/state.json`,
            env,
          );
          if (stripped) pluginDataFiles.push(stripped);
          continue;
        }

        if (pluginId === "antigravitly") {
          // Only non-credential settings here; accounts/gateway live under "harnessLogins".
          const rawAgySettings = readJsonFileSafe(path.join(pDir, "settings.json"));
          if (rawAgySettings) {
            const sanitized: Record<string, unknown> = { ...rawAgySettings };
            if (
              typeof sanitized.gemBinaryPath === "string" &&
              path.isAbsolute(sanitized.gemBinaryPath.trim())
            ) {
              sanitized.gemBinaryPath = "";
            }
            const tokenized = rewriteJsonStrings(sanitized, (s) =>
              tokenizeHomePaths(s, env.homeDir, env.paseoHome),
            );
            pluginDataFiles.push({
              relPath: "plugin-data/antigravitly/settings.json",
              encoding: "utf8",
              content: `${JSON.stringify(tokenized, null, 2)}\n`,
              mode: 0o600,
              tokenizePaths: true,
            });
          }
          const mcpFile = readPortableFile(
            path.join(pDir, "mcp.json"),
            "plugin-data/antigravitly/mcp.json",
            env,
            { tokenize: true },
          );
          if (mcpFile) pluginDataFiles.push(mcpFile);
          continue;
        }

        walkFilesIntoPortableList(pDir, `plugin-data/${pluginId}`, env, pluginDataFiles, dataBudget, {
          tokenize: true,
        });
      }
    }
  }

  let mcpFiles: PortableFileEntry[] | undefined;
  let claudeMcpServers: Record<string, unknown> | undefined;
  let codexMcpBlock: string | null | undefined;
  let opencodeMcpConfig: unknown;

  if (sectionSet.has("mcps")) {
    mcpFiles = [];
    const mcpslyState = readStrippedStateJson(
      path.join(env.paseoHome, "plugin-data", "mcpsly", "state.json"),
      ".paseo/plugin-data/mcpsly/state.json",
      env,
    );
    if (mcpslyState) mcpFiles.push(mcpslyState);

    const mcpslySettingsBudget = { remainingBytes: 2 * 1024 * 1024 };
    walkFilesIntoPortableList(
      path.join(env.paseoHome, "plugin-settings", "mcpsly"),
      ".paseo/plugin-settings/mcpsly",
      env,
      mcpFiles,
      mcpslySettingsBudget,
      { tokenize: true },
    );

    const geminiMcp = readPortableFile(
      path.join(env.homeDir, ".gemini", "config", "mcp_config.json"),
      ".gemini/config/mcp_config.json",
      env,
      { tokenize: true },
    );
    if (geminiMcp) mcpFiles.push(geminiMcp);

    const agyMcp = readPortableFile(
      path.join(env.paseoHome, "plugin-data", "antigravitly", "mcp.json"),
      ".paseo/plugin-data/antigravitly/mcp.json",
      env,
      { tokenize: true },
    );
    if (agyMcp) mcpFiles.push(agyMcp);

    const claudeJson = readJsonFileSafe(path.join(env.homeDir, ".claude.json"));
    if (
      claudeJson?.mcpServers &&
      typeof claudeJson.mcpServers === "object" &&
      !Array.isArray(claudeJson.mcpServers)
    ) {
      claudeMcpServers = rewriteJsonStrings(
        claudeJson.mcpServers as Record<string, unknown>,
        (s) => tokenizeHomePaths(s, env.homeDir, env.paseoHome),
      );
    }

    const codexTomlPath = path.join(env.homeDir, ".codex", "config.toml");
    if (fs.existsSync(codexTomlPath)) {
      try {
        const rawToml = fs.readFileSync(codexTomlPath, "utf8");
        const extracted = extractCodexMcpSections(rawToml);
        if (extracted) {
          codexMcpBlock = tokenizeHomePaths(extracted, env.homeDir, env.paseoHome);
        }
      } catch {
        // Ignore unreadable codex config.toml.
      }
    }

    const opencodeJson = readJsonFileSafe(path.join(env.homeDir, ".config", "opencode", "opencode.json"));
    if (opencodeJson && "mcp" in opencodeJson) {
      opencodeMcpConfig = rewriteJsonStrings(opencodeJson.mcp, (s) =>
        tokenizeHomePaths(s, env.homeDir, env.paseoHome),
      );
    }
  }

  let skillFiles: PortableFileEntry[] | undefined;
  if (sectionSet.has("skills")) {
    skillFiles = [];
    const skillslyState = readStrippedStateJson(
      path.join(env.paseoHome, "plugin-data", "skillsly", "state.json"),
      ".paseo/plugin-data/skillsly/state.json",
      env,
    );
    if (skillslyState) skillFiles.push(skillslyState);

    const skillBudget = { remainingBytes: MAX_SKILLS_TOTAL_BYTES };
    const skillDirs: Array<{ abs: string; rel: string }> = [
      { abs: path.join(env.homeDir, ".agents", "skills"), rel: ".agents/skills" },
      { abs: path.join(env.homeDir, ".claude", "skills"), rel: ".claude/skills" },
      { abs: path.join(env.homeDir, ".codex", "skills"), rel: ".codex/skills" },
      { abs: path.join(env.homeDir, ".config", "opencode", "skills"), rel: ".config/opencode/skills" },
      { abs: path.join(env.homeDir, ".pi", "agent", "skills"), rel: ".pi/agent/skills" },
      {
        abs: path.join(env.paseoHome, "plugin-data", "antigravitly", "skills"),
        rel: ".paseo/plugin-data/antigravitly/skills",
      },
    ];
    for (const dir of skillDirs) {
      walkFilesIntoPortableList(dir.abs, dir.rel, env, skillFiles, skillBudget, {
        tokenize: true,
        maxFileBytes: 1024 * 1024,
        skipSymlinks: true,
      });
    }
    if (skillBudget.remainingBytes <= 0) {
      warnings.push("Skill directory export hit the 25 MB safety cap; some large skill assets were skipped.");
    }
  }

  let harnessLoginFiles: PortableFileEntry[] | undefined;
  let claudeKeychainCredentials: string | null | undefined;
  let claudeJsonAuthFields: Record<string, unknown> | undefined;

  if (sectionSet.has("harnessLogins")) {
    harnessLoginFiles = [];

    // 1. Claude Code (Keychain on macOS, .credentials.json on Linux, plus safe ~/.claude.json fields)
    let claudeFound = false;
    const linuxClaudeCreds = path.join(env.homeDir, ".claude", ".credentials.json");
    if (fs.existsSync(linuxClaudeCreds)) {
      try {
        claudeKeychainCredentials = fs.readFileSync(linuxClaudeCreds, "utf8");
        claudeFound = true;
      } catch {
        warnings.push("Could not read ~/.claude/.credentials.json on source host.");
      }
    } else if (env.platform === "darwin") {
      const probe = await env.exec(
        "security",
        ["find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE],
        { timeoutMs: 4_000 },
      );
      if (probe.exitCode === 0) {
        const readRes = await env.exec(
          "security",
          ["find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE, "-w"],
          { timeoutMs: 20_000 },
        );
        if (readRes.exitCode === 0 && readRes.stdout.trim()) {
          claudeKeychainCredentials = readRes.stdout.trim();
          claudeFound = true;
        } else {
          warnings.push(
            "Claude Code Keychain access was denied or timed out on macOS — Claude login was skipped (click 'Always Allow' if prompted).",
          );
        }
      }
    }

    const claudeJson = readJsonFileSafe(path.join(env.homeDir, ".claude.json"));
    if (claudeJson) {
      const picked: Record<string, unknown> = {};
      for (const k of CLAUDE_JSON_AUTH_KEYS) {
        if (k in claudeJson) picked[k] = claudeJson[k];
      }
      if (Object.keys(picked).length > 0) {
        claudeJsonAuthFields = picked;
        if (picked.oauthAccount) claudeFound = true;
      }
    }
    if (claudeFound) detectedLogins.push("Claude");

    // 2. Codex
    let codexFound = false;
    for (const [rel, tokenize] of [
      [".codex/auth.json", false],
      [".codex/.env", true],
      [".codex/config.toml", true],
      [".codex/antigravitly-models.json", false],
    ] as const) {
      const f = readPortableFile(path.join(env.homeDir, rel), rel, env, {
        tokenize,
        forceMode: rel === ".codex/config.toml" || rel === ".codex/antigravitly-models.json" ? 0o644 : 0o600,
      });
      if (f) {
        harnessLoginFiles.push(f);
        if (rel === ".codex/auth.json" || rel === ".codex/.env") codexFound = true;
      }
    }
    if (codexFound) detectedLogins.push("Codex");

    // 3. OpenCode (auth.json + opencode.json; NEVER opencode.db!)
    let opencodeFound = false;
    for (const [rel, tokenize] of [
      [".local/share/opencode/auth.json", false],
      [".config/opencode/opencode.json", true],
    ] as const) {
      const f = readPortableFile(path.join(env.homeDir, rel), rel, env, {
        tokenize,
        forceMode: rel.endsWith("auth.json") ? 0o600 : 0o644,
      });
      if (f) {
        harnessLoginFiles.push(f);
        if (rel.endsWith("auth.json")) opencodeFound = true;
      }
    }
    if (opencodeFound) detectedLogins.push("OpenCode");

    // 4. Pi (auth.json, models.json, settings.json; NO sessions!)
    let piFound = false;
    for (const [rel, tokenize] of [
      [".pi/agent/auth.json", false],
      [".pi/agent/models.json", true],
      [".pi/agent/settings.json", true],
    ] as const) {
      const f = readPortableFile(path.join(env.homeDir, rel), rel, env, {
        tokenize,
        forceMode: rel.endsWith("auth.json") ? 0o600 : 0o644,
      });
      if (f) {
        harnessLoginFiles.push(f);
        if (rel.endsWith("auth.json")) piFound = true;
      }
    }
    if (piFound) detectedLogins.push("Pi");

    // 5. Antigravity (system + Antigravitly multi-account agy-home; NO brain/conversations/logs!)
    let agyFound = false;
    let gemFound = false;

    const systemAgyFiles: Array<[string, string, boolean]> = [
      [
        path.join(env.homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
        ".gemini/antigravity-cli/antigravity-oauth-token",
        false,
      ],
      [
        path.join(env.homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"),
        ".gemini/antigravity-cli/antigravity-oauth-token-unified",
        false,
      ],
      [
        path.join(
          env.homeDir,
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token-unified-session",
        ),
        ".gemini/antigravity-cli/antigravity-oauth-token-unified-session",
        false,
      ],
      [
        path.join(env.homeDir, ".gemini", "antigravity-cli", "settings.json"),
        ".gemini/antigravity-cli/settings.json",
        true,
      ],
      [
        path.join(env.homeDir, ".gemini", "antigravity-unified-session"),
        ".gemini/antigravity-unified-session",
        false,
      ],
      [
        path.join(env.homeDir, ".gemini", "config", "config.json"),
        ".gemini/config/config.json",
        true,
      ],
      [
        agyCredentialScopeAbsPath(env.homeDir, env.platform),
        AGY_CRED_SCOPE_LOGICAL_PATH,
        false,
      ],
    ];
    let systemAgyTokenExported = false;
    for (const [abs, rel, tokenize] of systemAgyFiles) {
      const f = readPortableFile(abs, rel, env, { tokenize, forceMode: 0o600 });
      if (f) {
        harnessLoginFiles.push(f);
        if (rel.includes("antigravity-oauth-token")) {
          agyFound = true;
          systemAgyTokenExported = true;
        }
      }
    }

    // Antigravitly multi-account auth + Gem CLI cookies/gateway (NO sessions/agy-sessions/logs!)
    const agyPluginDataDir = path.join(env.paseoHome, "plugin-data", "antigravitly");
    const agySettingsJson = readJsonFileSafe(path.join(agyPluginDataDir, "settings.json"));
    for (const fname of [".antigravitly-system-agy-email.json", "settings.json"]) {
      if (fname === "settings.json" && agySettingsJson) {
        // Clear host-specific absolute gemBinaryPath so cross-OS targets auto-resolve their own gem binary.
        const sanitizedSettings: Record<string, unknown> = { ...agySettingsJson };
        if (
          typeof sanitizedSettings.gemBinaryPath === "string" &&
          path.isAbsolute(sanitizedSettings.gemBinaryPath.trim())
        ) {
          sanitizedSettings.gemBinaryPath = "";
        }
        const tokenized = rewriteJsonStrings(sanitizedSettings, (s) =>
          tokenizeHomePaths(s, env.homeDir, env.paseoHome),
        );
        harnessLoginFiles.push({
          relPath: `.paseo/plugin-data/antigravitly/${fname}`,
          encoding: "utf8",
          content: `${JSON.stringify(tokenized, null, 2)}\n`,
          mode: 0o600,
          tokenizePaths: true,
        });
        continue;
      }
      const f = readPortableFile(
        path.join(agyPluginDataDir, fname),
        `.paseo/plugin-data/antigravitly/${fname}`,
        env,
        { tokenize: true, forceMode: 0o600 },
      );
      if (f) harnessLoginFiles.push(f);
    }

    const accountsDir = path.join(agyPluginDataDir, "accounts");
    if (fs.existsSync(accountsDir)) {
      try {
        for (const accountId of fs.readdirSync(accountsDir)) {
          if (!isSafeId(accountId)) continue;
          const accAbs = path.join(accountsDir, accountId);
          if (!fs.statSync(accAbs).isDirectory()) continue;
          const accRelPrefix = `.paseo/plugin-data/antigravitly/accounts/${accountId}`;

          // account.json (tokenize paths like sessionDir)
          const accJson = readPortableFile(
            path.join(accAbs, "account.json"),
            `${accRelPrefix}/account.json`,
            env,
            { tokenize: true, forceMode: 0o600 },
          );
          if (accJson) harnessLoginFiles.push(accJson);

          // Isolated agy-home auth files only (zero conversations/brain/log/media_cas)
          const agyHomeAbs = path.join(accAbs, "agy-home");
          const agyHomeFiles: Array<[string, string, boolean]> = [
            [
              path.join(agyHomeAbs, ".antigravitly-agy-email.json"),
              `${accRelPrefix}/agy-home/.antigravitly-agy-email.json`,
              true,
            ],
            [
              path.join(agyHomeAbs, ".gemini", "antigravity-unified-session"),
              `${accRelPrefix}/agy-home/.gemini/antigravity-unified-session`,
              false,
            ],
            [
              path.join(agyHomeAbs, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
              `${accRelPrefix}/agy-home/.gemini/antigravity-cli/antigravity-oauth-token`,
              false,
            ],
            [
              path.join(agyHomeAbs, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"),
              `${accRelPrefix}/agy-home/.gemini/antigravity-cli/antigravity-oauth-token-unified`,
              false,
            ],
            [
              path.join(
                agyHomeAbs,
                ".gemini",
                "antigravity-cli",
                "antigravity-oauth-token-unified-session",
              ),
              `${accRelPrefix}/agy-home/.gemini/antigravity-cli/antigravity-oauth-token-unified-session`,
              false,
            ],
            [
              path.join(agyHomeAbs, ".gemini", "antigravity-cli", "cache", "default_project_id.txt"),
              `${accRelPrefix}/agy-home/.gemini/antigravity-cli/cache/default_project_id.txt`,
              true,
            ],
            [
              path.join(agyHomeAbs, ".gemini", "antigravity-cli", "cache", "onboarding.json"),
              `${accRelPrefix}/agy-home/.gemini/antigravity-cli/cache/onboarding.json`,
              true,
            ],
            [
              path.join(agyHomeAbs, ".gemini", "config", "config.json"),
              `${accRelPrefix}/agy-home/.gemini/config/config.json`,
              true,
            ],
            [
              path.join(agyHomeAbs, ".gemini", "config", "mcp_config.json"),
              `${accRelPrefix}/agy-home/.gemini/config/mcp_config.json`,
              true,
            ],
            [
              agyCredentialScopeAbsPath(agyHomeAbs, env.platform),
              `${accRelPrefix}/agy-home/${AGY_CRED_SCOPE_LOGICAL_PATH}`,
              false,
            ],
          ];

          for (const [abs, rel, tokenize] of agyHomeFiles) {
            const f = readPortableFile(abs, rel, env, { tokenize, forceMode: 0o600 });
            if (f) {
              harnessLoginFiles.push(f);
              if (rel.includes("antigravity-oauth-token")) agyFound = true;
            }
          }

          // Gem CLI per-account auth cookies & session_state (tiny auth files, NOT chat histories)
          for (const sub of fs.readdirSync(accAbs)) {
            if (!sub.startsWith("session-") || !isSafeId(sub)) continue;
            const subAbs = path.join(accAbs, sub);
            if (!fs.statSync(subAbs).isDirectory()) continue;
            for (const fname of ["cookie.txt", "session_state.json"]) {
              const f = readPortableFile(
                path.join(subAbs, fname),
                `${accRelPrefix}/${sub}/${fname}`,
                env,
                { tokenize: false, forceMode: 0o600 },
              );
              if (f) {
                harnessLoginFiles.push(f);
                if (fname === "cookie.txt") gemFound = true;
              }
            }
          }
        }
      } catch {
        warnings.push("Failed to enumerate some Antigravitly accounts during export.");
      }
    }

    // If source host (e.g. macOS Keychain) had no system ~/.gemini/antigravity-cli/antigravity-oauth-token file,
    // also export the active isolated Antigravitly account's token to system path so Linux/Android targets are signed in immediately.
    if (!systemAgyTokenExported && fs.existsSync(accountsDir)) {
      const preferredOrder = [
        typeof agySettingsJson?.activeAgyAccountId === "string"
          ? agySettingsJson.activeAgyAccountId.trim()
          : "",
        typeof agySettingsJson?.defaultAccountId === "string"
          ? agySettingsJson.defaultAccountId.trim()
          : "",
        ...(() => {
          try {
            return fs.readdirSync(accountsDir);
          } catch {
            return [];
          }
        })(),
      ].filter(Boolean);

      for (const accId of preferredOrder) {
        if (!isSafeId(accId)) continue;
        const accAgyHome = path.join(accountsDir, accId, "agy-home");
        const primary = readPortableFile(
          path.join(accAgyHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
          ".gemini/antigravity-cli/antigravity-oauth-token",
          env,
          { tokenize: false, forceMode: 0o600 },
        );
        const unified = readPortableFile(
          path.join(accAgyHome, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"),
          ".gemini/antigravity-cli/antigravity-oauth-token-unified",
          env,
          { tokenize: false, forceMode: 0o600 },
        );
        const tok = primary ?? unified;
        if (!tok) continue;
        harnessLoginFiles.push({
          ...tok,
          relPath: ".gemini/antigravity-cli/antigravity-oauth-token",
        });
        harnessLoginFiles.push({
          ...(unified ?? tok),
          relPath: ".gemini/antigravity-cli/antigravity-oauth-token-unified",
        });
        const emailF = readPortableFile(
          path.join(accAgyHome, ".antigravitly-agy-email.json"),
          ".paseo/plugin-data/antigravitly/.antigravitly-system-agy-email.json",
          env,
          { tokenize: true, forceMode: 0o600 },
        );
        if (emailF) harnessLoginFiles.push(emailF);
        agyFound = true;
        break;
      }
    }

    // 6. Gem CLI gateway credentials/config (NO gateway.log!)
    const gatewayDir = path.join(agyPluginDataDir, "gateway");
    for (const [fname, tokenize] of [
      ["api-key", false],
      ["config.json", true],
      ["cookie.txt", false],
      ["gateway.env", true],
      ["gateway_config.json", true],
      ["session_state.json", false],
    ] as const) {
      const f = readPortableFile(
        path.join(gatewayDir, fname),
        `.paseo/plugin-data/antigravitly/gateway/${fname}`,
        env,
        { tokenize, forceMode: 0o600 },
      );
      if (f) {
        harnessLoginFiles.push(f);
        if (fname === "cookie.txt" || fname === "api-key") gemFound = true;
      }
    }

    if (agyFound) detectedLogins.push("Antigravity");
    if (gemFound) detectedLogins.push("Gem CLI");
  }

  return {
    bundle: {
      schemaVersion: 1,
      exportedAt: Date.now(),
      sourceServerId: env.serverId,
      sourceHostname: env.hostname,
      sourcePlatform: env.platform,
      sections: [...input.sections],
      paseoConfig,
      plugins,
      pluginSettingsFiles,
      pluginDataFiles,
      mcpFiles,
      claudeMcpServers,
      codexMcpBlock,
      opencodeMcpConfig,
      skillFiles,
      harnessLoginFiles,
      claudeKeychainCredentials,
      claudeJsonAuthFields,
      detectedLogins,
      warnings,
    },
    localPluginIdsToTransfer,
  };
}

interface PluginArchivePayload {
  pluginId: string;
  files: Array<{ relPath: string; base64: string; mode?: number }>;
}

/** Packs a local directory plugin into a cross-platform gzipped JSON archive (excluding node_modules/.git). */
export async function exportLocalPluginArchive(
  env: HostTransferEnv,
  pluginId: string,
): Promise<{
  pluginId: string;
  found: boolean;
  gzipBase64?: string;
  fileCount: number;
  byteSize: number;
  error?: string;
}> {
  if (!isSafeId(pluginId)) {
    return { pluginId, found: false, fileCount: 0, byteSize: 0, error: "Invalid plugin id." };
  }

  const plugins = await listInstalledPlugins(env);
  const match = plugins.find(
    (p) =>
      p.id === pluginId &&
      p.sourceKind === "directory" &&
      !isManagedPaseoPluginPath(p.installSpec, env.paseoHome),
  );
  if (!match || !match.installSpec || !fs.existsSync(match.installSpec)) {
    return {
      pluginId,
      found: false,
      fileCount: 0,
      byteSize: 0,
      error: "Local directory plugin not found on source host.",
    };
  }

  const files: PluginArchivePayload["files"] = [];
  let rawBytes = 0;

  const visit = (dir: string, relBase: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, name);
      const rel = relBase ? `${relBase}/${name}` : name;

      if (entry.isDirectory()) {
        if (EXCLUDED_PLUGIN_ARCHIVE_DIRS.has(name)) continue;
        visit(abs, rel);
        continue;
      }
      if (!entry.isFile() || shouldSkipRegularFile(name)) continue;
      const stat = fs.statSync(abs);
      if (stat.size > MAX_PLUGIN_ARCHIVE_FILE_BYTES) continue;
      if (rawBytes + stat.size > MAX_PLUGIN_ARCHIVE_TOTAL_BYTES) {
        throw new Error(`Local plugin '${pluginId}' exceeds 30 MB source archive limit.`);
      }
      const buf = fs.readFileSync(abs);
      rawBytes += buf.length;
      files.push({
        relPath: rel,
        base64: buf.toString("base64"),
        mode: stat.mode & 0o777,
      });
    }
  };

  try {
    visit(match.installSpec, "");
    const jsonBuf = Buffer.from(JSON.stringify({ pluginId, files } satisfies PluginArchivePayload), "utf8");
    const gz = zlib.gzipSync(jsonBuf, { level: 6 });
    return {
      pluginId,
      found: true,
      gzipBase64: gz.toString("base64"),
      fileCount: files.length,
      byteSize: gz.length,
    };
  } catch (err) {
    return {
      pluginId,
      found: false,
      fileCount: 0,
      byteSize: 0,
      error: err instanceof Error ? err.message : "Failed to archive local plugin.",
    };
  }
}

export function stageUploadedPluginArchive(
  env: HostTransferEnv,
  input: { transferId: string; pluginId: string; gzipBase64: string },
): { ok: boolean; pluginId: string; stagedDir: string; fileCount: number } {
  if (!isSafeId(input.transferId) || !isSafeId(input.pluginId)) {
    throw new Error("Invalid transferId or pluginId.");
  }

  const gzBuf = Buffer.from(input.gzipBase64, "base64");
  const jsonStr = zlib.gunzipSync(gzBuf).toString("utf8");
  const payload = JSON.parse(jsonStr) as PluginArchivePayload;
  if (!payload || !Array.isArray(payload.files)) {
    throw new Error("Malformed plugin archive payload.");
  }

  const stagingBase = path.resolve(env.paseoHome, "plugin-data", "syncly", "staging");
  const transferDir = resolveSafeChildDir(stagingBase, input.transferId, "transferId");
  const stagedDir = resolveSafeChildDir(transferDir, input.pluginId, "pluginId");
  safeRemoveDirWithin(transferDir, stagedDir);
  fs.mkdirSync(stagedDir, { recursive: true });

  let written = 0;
  for (const f of payload.files) {
    if (!isSafeRelativePath(f.relPath)) continue;
    const outPath = path.resolve(stagedDir, f.relPath);
    if (!isStrictChildPath(stagedDir, outPath)) continue;
    atomicWriteFile(outPath, Buffer.from(f.base64, "base64"), f.mode);
    written += 1;
  }

  return {
    ok: true,
    pluginId: input.pluginId,
    stagedDir,
    fileCount: written,
  };
}

function resolveLogicalImportPath(
  relPath: string,
  env: HostTransferEnv,
): { baseDir: string; resolvedRel: string } {
  // Handle cross-OS Antigravity credential-user-scope logical placeholder.
  if (relPath === AGY_CRED_SCOPE_LOGICAL_PATH) {
    const abs = agyCredentialScopeAbsPath(env.homeDir, env.platform);
    return { baseDir: env.homeDir, resolvedRel: path.relative(env.homeDir, abs) };
  }
  if (relPath.endsWith(`/${AGY_CRED_SCOPE_LOGICAL_PATH}`)) {
    const prefix = relPath.slice(0, -AGY_CRED_SCOPE_LOGICAL_PATH.length - 1);
    const suffix =
      env.platform === "darwin"
        ? "Library/Application Support/antigravity/credential-user-scope"
        : ".config/antigravity/credential-user-scope";
    if (prefix.startsWith(".paseo/")) {
      return {
        baseDir: env.paseoHome,
        resolvedRel: `${prefix.slice(".paseo/".length)}/${suffix}`,
      };
    }
    return { baseDir: env.homeDir, resolvedRel: `${prefix}/${suffix}` };
  }
  if (relPath.startsWith(".paseo/")) {
    return { baseDir: env.paseoHome, resolvedRel: relPath.slice(".paseo/".length) };
  }
  return { baseDir: env.homeDir, resolvedRel: relPath };
}

function samePluginSource(a: HostPluginDescriptor, b: HostPluginDescriptor): boolean {
  if (a.sourceKind !== b.sourceKind) return false;
  if (a.sourceKind === "directory") return false;
  return a.installSpec === b.installSpec && (a.pluginPath ?? "") === (b.pluginPath ?? "");
}

async function runLocalPluginPostUnpack(
  pluginDir: string,
  env: HostTransferEnv,
  warnings: string[],
  pluginId: string,
): Promise<void> {
  const pkg = readJsonFileSafe(path.join(pluginDir, "package.json"));
  const hasProdDeps = Boolean(
    pkg?.dependencies && Object.keys(pkg.dependencies as object).length > 0,
  );
  const manifest = readJsonFileSafe(path.join(pluginDir, "paseo-plugin.json"));
  const buildSteps = Array.isArray(manifest?.build) ? manifest.build : [];
  const npmBin = resolveExecutable("npm", env.homeDir, env.platform);

  // If the plugin declares build steps (e.g. `npm ci --omit=dev --ignore-scripts`), run those
  // instead of a full `npm install` that pulls heavy devDependencies on mobile/ARM hosts.
  let ranBuildInstall = false;
  for (const step of buildSteps) {
    if (Array.isArray(step) && step.length > 0 && step.every((x) => typeof x === "string")) {
      const [cmd, ...args] = step as string[];
      const bin = resolveExecutable(cmd!, env.homeDir, env.platform) ?? cmd!;
      if (cmd === "npm" && (args[0] === "ci" || args[0] === "install")) {
        ranBuildInstall = true;
      }
      const bRes = await env.exec(bin, args, { cwd: pluginDir, timeoutMs: 180_000 });
      if (bRes.exitCode !== 0) {
        // Fall back from `npm ci` to production-only `npm install` when lockfile is missing/outdated.
        if (cmd === "npm" && args[0] === "ci" && npmBin) {
          const fallbackRes = await env.exec(
            npmBin,
            ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
            { cwd: pluginDir, timeoutMs: 180_000 },
          );
          if (fallbackRes.exitCode === 0) continue;
        }
        warnings.push(
          `Build step '${cmd}' failed for '${pluginId}': ${(bRes.stderr || bRes.stdout).trim().slice(0, 180)}`,
        );
      }
    }
  }

  if (!ranBuildInstall && hasProdDeps) {
    if (!npmBin) {
      warnings.push(
        `npm not found on target host — skipped dependency install for local plugin '${pluginId}'.`,
      );
    } else {
      const npmRes = await env.exec(
        npmBin,
        ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
        {
          cwd: pluginDir,
          timeoutMs: 180_000,
        },
      );
      if (npmRes.exitCode !== 0) {
        warnings.push(
          `npm install warning for '${pluginId}': ${(npmRes.stderr || npmRes.stdout).trim().slice(0, 180)}`,
        );
      }
    }
  }
}

/**
 * Ensures imported Antigravitly accounts and system `agy` file-based tokens work seamlessly on
 * Linux/Android targets (especially when copied from macOS where system `agy` lives in Keychain).
 */
function finalizeImportedAntigravitlyAuth(env: HostTransferEnv): void {
  const agyPluginDir = path.join(env.paseoHome, "plugin-data", "antigravitly");
  const settingsPath = path.join(agyPluginDir, "settings.json");
  const settings = readJsonFileSafe(settingsPath);
  if (settings && typeof settings.gemBinaryPath === "string" && settings.gemBinaryPath.trim()) {
    const gemPath = settings.gemBinaryPath.trim();
    if (path.isAbsolute(gemPath) && !fs.existsSync(gemPath)) {
      settings.gemBinaryPath = "";
      atomicWriteFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 0o600);
    }
  }

  const accountsDir = path.join(agyPluginDir, "accounts");
  if (!fs.existsSync(accountsDir)) return;

  const accountIds: string[] = [];
  try {
    for (const entry of fs.readdirSync(accountsDir)) {
      if (!isSafeId(entry)) continue;
      const accDir = path.join(accountsDir, entry);
      if (!fs.statSync(accDir).isDirectory()) continue;
      accountIds.push(entry);

      // Keep both primary and -unified OAuth token files populated for AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1.
      const cliDir = path.join(accDir, "agy-home", ".gemini", "antigravity-cli");
      const primaryTok = path.join(cliDir, "antigravity-oauth-token");
      const unifiedTok = path.join(cliDir, "antigravity-oauth-token-unified");
      const hasPrimary = fs.existsSync(primaryTok) && fs.statSync(primaryTok).size > 0;
      const hasUnified = fs.existsSync(unifiedTok) && fs.statSync(unifiedTok).size > 0;
      if (hasPrimary && !hasUnified) {
        atomicWriteFile(unifiedTok, fs.readFileSync(primaryTok), 0o600);
      } else if (hasUnified && !hasPrimary) {
        atomicWriteFile(primaryTok, fs.readFileSync(unifiedTok), 0o600);
      }
    }
  } catch {
    return;
  }

  // On Linux/Android targets, mirror the active account's file OAuth token into system ~/.gemini/antigravity-cli
  // if system token wasn't exported (e.g. macOS source held system agy auth in Keychain).
  if (env.platform === "darwin" || env.platform === "win32") return;
  const sysCliDir = path.join(env.homeDir, ".gemini", "antigravity-cli");
  const sysPrimary = path.join(sysCliDir, "antigravity-oauth-token");
  const hasSysToken = fs.existsSync(sysPrimary) && fs.statSync(sysPrimary).size > 0;
  if (hasSysToken) return;

  const preferredOrder = [
    typeof settings?.activeAgyAccountId === "string" ? settings.activeAgyAccountId.trim() : "",
    typeof settings?.defaultAccountId === "string" ? settings.defaultAccountId.trim() : "",
    ...accountIds,
  ].filter(Boolean);

  for (const accId of preferredOrder) {
    if (!isSafeId(accId)) continue;
    const accAgyHome = path.join(accountsDir, accId, "agy-home");
    const accCliDir = path.join(accAgyHome, ".gemini", "antigravity-cli");
    const srcPrimary = path.join(accCliDir, "antigravity-oauth-token");
    const srcUnified = path.join(accCliDir, "antigravity-oauth-token-unified");
    const tokPath =
      fs.existsSync(srcPrimary) && fs.statSync(srcPrimary).size > 0
        ? srcPrimary
        : fs.existsSync(srcUnified) && fs.statSync(srcUnified).size > 0
          ? srcUnified
          : null;
    if (!tokPath) continue;

    const tokBytes = fs.readFileSync(tokPath);
    atomicWriteFile(sysPrimary, tokBytes, 0o600);
    atomicWriteFile(path.join(sysCliDir, "antigravity-oauth-token-unified"), tokBytes, 0o600);

    const srcUnifiedSess = path.join(accAgyHome, ".gemini", "antigravity-unified-session");
    if (fs.existsSync(srcUnifiedSess)) {
      atomicWriteFile(
        path.join(env.homeDir, ".gemini", "antigravity-unified-session"),
        fs.readFileSync(srcUnifiedSess),
        0o600,
      );
    }
    const srcEmailFile = path.join(accAgyHome, ".antigravitly-agy-email.json");
    if (fs.existsSync(srcEmailFile)) {
      atomicWriteFile(
        path.join(agyPluginDir, ".antigravitly-system-agy-email.json"),
        fs.readFileSync(srcEmailFile),
        0o600,
      );
    }
    break;
  }
}

export async function importHostBundle(
  env: HostTransferEnv,
  input: {
    transferId: string;
    bundle: HostExportBundle;
    uninstallExtraPlugins: boolean;
    overwriteLocalPlugins: boolean;
    dryRun: boolean;
  },
): Promise<HostImportResult> {
  if (!isSafeId(input.transferId)) {
    throw new Error("Invalid transferId.");
  }

  const stagingBase = path.resolve(env.paseoHome, "plugin-data", "syncly", "staging");
  const stagingRoot = resolveSafeChildDir(stagingBase, input.transferId, "transferId");
  const syncedPluginsBase = path.resolve(env.paseoHome, "plugin-data", "syncly", "synced-plugins");

  const { bundle, dryRun } = input;
  const sectionSet = new Set(bundle.sections);
  const warnings: string[] = [...bundle.warnings];
  const pluginsInstalled: string[] = [];
  const pluginsUpdated: string[] = [];
  const pluginsUninstalled: string[] = [];
  const pluginsSkipped: string[] = [];
  const pluginsFailed: Array<{ id: string; error: string }> = [];
  const loginsApplied: string[] = [];
  const loginsSkipped: string[] = [];
  let backupPath: string | null = null;
  let reloaded = false;

  const configPath = path.join(env.paseoHome, "config.json");
  const existingConfig = readJsonFileSafe(configPath) ?? {};
  const needsConfigWrite =
    sectionSet.has("daemonConfig") ||
    sectionSet.has("terminalProfiles") ||
    sectionSet.has("mcps") ||
    sectionSet.has("skills") ||
    sectionSet.has("plugins");

  // 1. Backup existing config.json before any mutation.
  if (!dryRun && needsConfigWrite && fs.existsSync(configPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupPath = path.join(env.paseoHome, `config.json.syncly-backup-${stamp}`);
    fs.copyFileSync(configPath, backupPath);
  }

  // 2. Merge portable Paseo host config (preserving target listen/relay/CORS/projects/plugins).
  if (
    !dryRun &&
    bundle.paseoConfig &&
    (sectionSet.has("daemonConfig") ||
      sectionSet.has("terminalProfiles") ||
      sectionSet.has("mcps") ||
      sectionSet.has("skills"))
  ) {
    const merged = mergePortablePaseoConfig(
      existingConfig,
      bundle.paseoConfig,
      bundle.sections,
      env.homeDir,
      env.paseoHome,
    );
    // Drop copied host-specific absolute `agents.providers.<id>.command` overrides that do not exist
    // on the target host (e.g. macOS account-switcher wrappers), letting target PATH defaults resolve.
    const mergedAgents =
      merged.agents && typeof merged.agents === "object" && !Array.isArray(merged.agents)
        ? (merged.agents as Record<string, unknown>)
        : null;
    const mergedProviders =
      mergedAgents?.providers &&
      typeof mergedAgents.providers === "object" &&
      !Array.isArray(mergedAgents.providers)
        ? (mergedAgents.providers as Record<string, unknown>)
        : null;
    if (mergedProviders) {
      for (const [provId, rawProv] of Object.entries(mergedProviders)) {
        if (!rawProv || typeof rawProv !== "object" || Array.isArray(rawProv)) continue;
        const provObj = rawProv as Record<string, unknown>;
        const cmd = provObj.command;
        const cmd0 =
          Array.isArray(cmd) && typeof cmd[0] === "string"
            ? cmd[0].trim()
            : typeof cmd === "string"
              ? cmd.trim()
              : "";
        if (cmd0 && path.isAbsolute(cmd0) && !fs.existsSync(cmd0)) {
          delete provObj.command;
          warnings.push(
            `Skipped missing provider command override for '${provId}' (${cmd0}); using target PATH default.`,
          );
        }
      }
    }
    if (sectionSet.has("plugins") && bundle.plugins && bundle.plugins.length > 0) {
      merged.pluginsEnabled = true;
    }
    atomicWriteFile(configPath, `${JSON.stringify(merged, null, 2)}\n`, 0o600);
  }

  // 3. Apply MCP servers section.
  if (!dryRun && sectionSet.has("mcps")) {
    for (const file of bundle.mcpFiles ?? []) {
      const { baseDir, resolvedRel } = resolveLogicalImportPath(file.relPath, env);
      writePortableFile(baseDir, { ...file, relPath: resolvedRel }, env);
    }

    if (bundle.claudeMcpServers) {
      const claudePath = path.join(env.homeDir, ".claude.json");
      const targetClaude = readJsonFileSafe(claudePath) ?? {};
      targetClaude.mcpServers = rewriteJsonStrings(bundle.claudeMcpServers, (s) =>
        detokenizeHomePaths(s, env.homeDir, env.paseoHome),
      );
      atomicWriteFile(claudePath, `${JSON.stringify(targetClaude, null, 2)}\n`, 0o600);
    }

    if (bundle.codexMcpBlock) {
      const codexTomlPath = path.join(env.homeDir, ".codex", "config.toml");
      const existingToml = fs.existsSync(codexTomlPath) ? fs.readFileSync(codexTomlPath, "utf8") : "";
      const nextBlock = detokenizeHomePaths(bundle.codexMcpBlock, env.homeDir, env.paseoHome);
      atomicWriteFile(codexTomlPath, mergeCodexMcpSections(existingToml, nextBlock), 0o644);
    }

    if (bundle.opencodeMcpConfig !== undefined) {
      const ocPath = path.join(env.homeDir, ".config", "opencode", "opencode.json");
      const targetOc = readJsonFileSafe(ocPath) ?? {};
      targetOc.mcp = rewriteJsonStrings(bundle.opencodeMcpConfig, (s) =>
        detokenizeHomePaths(s, env.homeDir, env.paseoHome),
      );
      atomicWriteFile(ocPath, `${JSON.stringify(targetOc, null, 2)}\n`, 0o600);
    }
  }

  // 4. Apply Skills section.
  if (!dryRun && sectionSet.has("skills")) {
    for (const file of bundle.skillFiles ?? []) {
      const { baseDir, resolvedRel } = resolveLogicalImportPath(file.relPath, env);
      writePortableFile(baseDir, { ...file, relPath: resolvedRel }, env);
    }
  }

  // 5. Apply Harness logins (6 supported providers: Claude, Codex, OpenCode, Pi, Antigravity, Gem CLI).
  if (sectionSet.has("harnessLogins")) {
    const touchedFiles = new Set<string>();

    if (bundle.claudeKeychainCredentials || bundle.claudeJsonAuthFields) {
      if (dryRun) {
        loginsApplied.push("Claude");
      } else {
        let claudeOk = false;
        if (bundle.claudeKeychainCredentials) {
          if (env.platform === "darwin") {
            const accountName = os.userInfo().username || "claude";
            const addRes = await env.exec(
              "security",
              [
                "add-generic-password",
                "-U",
                "-a",
                accountName,
                "-s",
                CLAUDE_KEYCHAIN_SERVICE,
                "-w",
                bundle.claudeKeychainCredentials,
              ],
              { timeoutMs: 15_000 },
            );
            if (addRes.exitCode === 0) {
              claudeOk = true;
            } else {
              // Fallback file write if Keychain is locked on headless macOS target.
              atomicWriteFile(
                path.join(env.homeDir, ".claude", ".credentials.json"),
                bundle.claudeKeychainCredentials,
                0o600,
              );
              warnings.push(
                "Could not write Claude credentials to macOS Keychain on target; wrote ~/.claude/.credentials.json instead.",
              );
              claudeOk = true;
            }
          } else {
            atomicWriteFile(
              path.join(env.homeDir, ".claude", ".credentials.json"),
              bundle.claudeKeychainCredentials,
              0o600,
            );
            claudeOk = true;
          }
        }
        if (bundle.claudeJsonAuthFields) {
          const claudePath = path.join(env.homeDir, ".claude.json");
          const targetClaude = readJsonFileSafe(claudePath) ?? {};
          for (const [k, v] of Object.entries(bundle.claudeJsonAuthFields)) {
            targetClaude[k] = v;
          }
          atomicWriteFile(claudePath, `${JSON.stringify(targetClaude, null, 2)}\n`, 0o600);
          claudeOk = true;
        }
        if (claudeOk) loginsApplied.push("Claude");
        else loginsSkipped.push("Claude");
      }
    }

    for (const file of bundle.harnessLoginFiles ?? []) {
      touchedFiles.add(file.relPath);
      if (!dryRun) {
        const { baseDir, resolvedRel } = resolveLogicalImportPath(file.relPath, env);
        writePortableFile(baseDir, { ...file, relPath: resolvedRel }, env);
      }
    }

    if (!dryRun) {
      finalizeImportedAntigravitlyAuth(env);
    }

    const fileArr = Array.from(touchedFiles);
    if (fileArr.some((f) => f.startsWith(".codex/auth.json") || f.startsWith(".codex/.env"))) {
      loginsApplied.push("Codex");
    }
    if (fileArr.some((f) => f === ".local/share/opencode/auth.json")) {
      loginsApplied.push("OpenCode");
    }
    if (fileArr.some((f) => f === ".pi/agent/auth.json")) {
      loginsApplied.push("Pi");
    }
    if (fileArr.some((f) => f.includes("antigravity-oauth-token"))) {
      loginsApplied.push("Antigravity");
    }
    if (fileArr.some((f) => f.includes("cookie.txt") || f.endsWith("/gateway/api-key"))) {
      loginsApplied.push("Gem CLI");
    }
  }

  // 6. Apply Plugins (exact mirror: install missing, update enabled/required, copy settings/data, uninstall extras).
  const paseoBin = resolveExecutable("paseo", env.homeDir, env.platform);

  if (sectionSet.has("plugins") && bundle.plugins) {
    const targetPlugins = await listInstalledPlugins(env);
    const targetById = new Map(targetPlugins.map((p) => [p.id, p]));
    const sourceIds = new Set(bundle.plugins.map((p) => p.id));

    for (const srcPlugin of bundle.plugins) {
      if (srcPlugin.id === "syncly" || srcPlugin.isSelf) {
        pluginsSkipped.push("syncly (self)");
        continue;
      }
      if (!isSafeId(srcPlugin.id)) {
        pluginsFailed.push({ id: srcPlugin.id, error: "Invalid plugin ID." });
        continue;
      }

      const existing = targetById.get(srcPlugin.id);
      const stagedPluginDir =
        srcPlugin.sourceKind === "directory"
          ? resolveSafeChildDir(stagingRoot, srcPlugin.id, "pluginId")
          : null;
      const hasStagedArchive = stagedPluginDir !== null && fs.existsSync(stagedPluginDir);

      if (dryRun) {
        if (!existing) {
          pluginsInstalled.push(srcPlugin.id);
        } else if (
          (srcPlugin.sourceKind === "directory" &&
            (existing.sourceKind !== "directory" || input.overwriteLocalPlugins)) ||
          !samePluginSource(srcPlugin, existing) ||
          existing.enabled !== srcPlugin.enabled ||
          existing.required !== srcPlugin.required
        ) {
          pluginsUpdated.push(srcPlugin.id);
        } else {
          pluginsSkipped.push(srcPlugin.id);
        }
        continue;
      }

      if (!paseoBin) {
        pluginsFailed.push({ id: srcPlugin.id, error: "paseo CLI binary not found on target host." });
        continue;
      }

      try {
        let installedOrReplaced = false;

        if (srcPlugin.sourceKind === "directory") {
          if (hasStagedArchive && stagedPluginDir) {
            const destDir = resolveSafeChildDir(syncedPluginsBase, srcPlugin.id, "pluginId");
            const alreadyAtDest =
              existing && existing.sourceKind === "directory" && existing.installSpec === destDir;
            if (!existing || existing.sourceKind !== "directory" || input.overwriteLocalPlugins) {
              fs.mkdirSync(syncedPluginsBase, { recursive: true });
              const prevBackupDir = resolveSafeChildDir(
                syncedPluginsBase,
                `${srcPlugin.id}.prev.${Date.now()}`,
                "plugin backup directory",
              );
              if (fs.existsSync(destDir)) {
                fs.renameSync(destDir, prevBackupDir);
              }
              try {
                fs.renameSync(stagedPluginDir, destDir);
                safeRemoveDirWithin(syncedPluginsBase, prevBackupDir);
              } catch (swapErr) {
                if (fs.existsSync(prevBackupDir) && !fs.existsSync(destDir)) {
                  fs.renameSync(prevBackupDir, destDir);
                }
                throw swapErr;
              }

              await runLocalPluginPostUnpack(destDir, env, warnings, srcPlugin.id);

              if (existing && !alreadyAtDest) {
                await env.exec(paseoBin, ["plugin", "remove", srcPlugin.id, "--home", env.paseoHome], {
                  timeoutMs: 30_000,
                });
              }
              if (!alreadyAtDest) {
                const instRes = await env.exec(
                  paseoBin,
                  ["plugin", "install", destDir, "--id", srcPlugin.id, "--home", env.paseoHome, "--json"],
                  { timeoutMs: 90_000 },
                );
                if (instRes.exitCode !== 0) {
                  throw new Error((instRes.stderr || instRes.stdout).trim() || "plugin install failed");
                }
              }
              installedOrReplaced = true;
            }
          } else if (!existing) {
            const remapped = detokenizeHomePaths(srcPlugin.installSpec, env.homeDir, env.paseoHome);
            if (fs.existsSync(remapped)) {
              const instRes = await env.exec(
                paseoBin,
                ["plugin", "install", remapped, "--id", srcPlugin.id, "--home", env.paseoHome, "--json"],
                { timeoutMs: 90_000 },
              );
              if (instRes.exitCode !== 0) {
                throw new Error((instRes.stderr || instRes.stdout).trim() || "plugin install failed");
              }
              installedOrReplaced = true;
            } else {
              warnings.push(
                `Local plugin '${srcPlugin.id}' had no archive and path '${remapped}' does not exist on target.`,
              );
              pluginsSkipped.push(srcPlugin.id);
              continue;
            }
          }
        } else {
          // Registry (Paseo Plugins marketplace) / Git / npm managed plugin:
          // ALWAYS install from its marketplace/remote source and NEVER clone locally.
          if (!existing || !samePluginSource(srcPlugin, existing)) {
            if (existing) {
              await env.exec(paseoBin, ["plugin", "remove", srcPlugin.id, "--home", env.paseoHome], {
                timeoutMs: 30_000,
              });
            }
            const installArgs = [
              "plugin",
              "install",
              srcPlugin.installSpec,
              "--id",
              srcPlugin.id,
              "--home",
              env.paseoHome,
              "--json",
            ];
            if (srcPlugin.sourceKind === "git" && srcPlugin.pluginPath) {
              installArgs.push("--path", srcPlugin.pluginPath);
            }
            const instRes = await env.exec(paseoBin, installArgs, { timeoutMs: 120_000 });
            if (instRes.exitCode !== 0) {
              throw new Error((instRes.stderr || instRes.stdout).trim() || "plugin install failed");
            }
            // Remove any leftover local clone from an earlier directory-based copy.
            const staleSyncedDir = resolveSafeChildDir(syncedPluginsBase, srcPlugin.id, "pluginId");
            if (fs.existsSync(staleSyncedDir)) {
              safeRemoveDirWithin(syncedPluginsBase, staleSyncedDir);
            }
            installedOrReplaced = true;
          }
        }

        // Reconcile enabled / disabled & required flags.
        const currentEnabled = existing ? existing.enabled : true;
        const currentRequired = existing ? existing.required : false;
        let flagsChanged = false;

        if (srcPlugin.enabled !== currentEnabled || (installedOrReplaced && !srcPlugin.enabled)) {
          const cmd = srcPlugin.enabled ? "enable" : "disable";
          await env.exec(paseoBin, ["plugin", cmd, srcPlugin.id, "--home", env.paseoHome], {
            timeoutMs: 30_000,
          });
          flagsChanged = true;
        }
        if (srcPlugin.required !== currentRequired) {
          const cmd = srcPlugin.required ? "require" : "unrequire";
          await env.exec(paseoBin, ["plugin", cmd, srcPlugin.id, "--home", env.paseoHome], {
            timeoutMs: 30_000,
          });
          flagsChanged = true;
        }

        if (!existing) pluginsInstalled.push(srcPlugin.id);
        else if (installedOrReplaced || flagsChanged) pluginsUpdated.push(srcPlugin.id);
        else pluginsSkipped.push(srcPlugin.id);
      } catch (err) {
        pluginsFailed.push({
          id: srcPlugin.id,
          error: err instanceof Error ? err.message : "Plugin install failed",
        });
      }
    }

    // Write plugin settings & curated plugin data AFTER installs (so `paseo plugin remove` never wipes them).
    if (!dryRun) {
      for (const file of bundle.pluginSettingsFiles ?? []) {
        writePortableFile(env.paseoHome, file, env);
      }
      for (const file of bundle.pluginDataFiles ?? []) {
        // Never overwrite syncly's own store files or any session directories.
        if (file.relPath.startsWith("plugin-data/syncly/")) continue;
        writePortableFile(env.paseoHome, file, env);
      }
    }

    // Uninstall extra plugins present on target that are NOT on source (ALWAYS protect `syncly`).
    if (input.uninstallExtraPlugins) {
      for (const targetPlugin of targetPlugins) {
        if (targetPlugin.id === "syncly" || targetPlugin.isSelf) continue;
        if (sourceIds.has(targetPlugin.id)) continue;

        if (dryRun) {
          pluginsUninstalled.push(targetPlugin.id);
          continue;
        }
        if (!paseoBin) {
          pluginsFailed.push({
            id: targetPlugin.id,
            error: "paseo CLI binary not found for uninstall.",
          });
          continue;
        }
        const rmRes = await env.exec(
          paseoBin,
          ["plugin", "remove", targetPlugin.id, "--home", env.paseoHome],
          { timeoutMs: 30_000 },
        );
        if (rmRes.exitCode === 0) {
          pluginsUninstalled.push(targetPlugin.id);
          // Also remove synced-plugins folder if it was created by Syncly.
          if (isSafeId(targetPlugin.id)) {
            const syncedDir = resolveSafeChildDir(syncedPluginsBase, targetPlugin.id, "pluginId");
            if (fs.existsSync(syncedDir)) {
              safeRemoveDirWithin(syncedPluginsBase, syncedDir);
            }
          }
        } else {
          pluginsFailed.push({
            id: targetPlugin.id,
            error: (rmRes.stderr || rmRes.stdout).trim() || "Failed to uninstall plugin.",
          });
        }
      }
    }

    // Reload updated/enabled plugins AND any enabled plugin whose data/settings/logins were written
    // (except syncly itself so we never kill our own RPC!).
    if (!dryRun && paseoBin) {
      const toReload = new Set<string>(pluginsUpdated);
      if (sectionSet.has("harnessLogins")) toReload.add("antigravitly");
      if (sectionSet.has("mcps")) toReload.add("mcpsly");
      if (sectionSet.has("skills")) toReload.add("skillsly");
      for (const f of bundle.pluginDataFiles ?? []) {
        const m = /^plugin-data\/([^/]+)\//.exec(f.relPath);
        if (m?.[1]) toReload.add(m[1]);
      }
      for (const f of bundle.pluginSettingsFiles ?? []) {
        const m = /^plugin-settings\/([^/]+)\//.exec(f.relPath);
        if (m?.[1]) toReload.add(m[1]);
      }

      for (const pluginId of toReload) {
        if (pluginId === "syncly") continue;
        const src = bundle.plugins.find((p) => p.id === pluginId);
        if (src?.enabled) {
          await env.exec(paseoBin, ["plugin", "reload", pluginId, "--home", env.paseoHome], {
            timeoutMs: 30_000,
          });
        }
      }
    }
  } else if (!dryRun && paseoBin && (sectionSet.has("harnessLogins") || sectionSet.has("mcps") || sectionSet.has("skills"))) {
    // Even when `plugins` section wasn't selected, reload enabled target plugins whose credentials/state changed.
    const targetPlugins = await listInstalledPlugins(env);
    const enabledIds = new Set(targetPlugins.filter((p) => p.enabled).map((p) => p.id));
    const toReload = new Set<string>();
    if (sectionSet.has("harnessLogins") && enabledIds.has("antigravitly")) toReload.add("antigravitly");
    if (sectionSet.has("mcps") && enabledIds.has("mcpsly")) toReload.add("mcpsly");
    if (sectionSet.has("skills") && enabledIds.has("skillsly")) toReload.add("skillsly");
    for (const pluginId of toReload) {
      await env.exec(paseoBin, ["plugin", "reload", pluginId, "--home", env.paseoHome], {
        timeoutMs: 30_000,
      });
    }
  }

  // 7. Reload daemon config without restarting the daemon.
  if (!dryRun && paseoBin && needsConfigWrite) {
    const reloadRes = await env.exec(paseoBin, ["reload", "--home", env.paseoHome, "--json"], {
      timeoutMs: 20_000,
    });
    reloaded = reloadRes.exitCode === 0;
    if (!reloaded) {
      warnings.push(
        `Config written, but 'paseo reload' reported: ${(reloadRes.stderr || reloadRes.stdout).trim().slice(0, 180)}`,
      );
    }
  }

  // 8. Clean up staging directory for this transfer.
  if (!dryRun && fs.existsSync(stagingRoot)) {
    try {
      safeRemoveDirWithin(stagingBase, stagingRoot);
    } catch {
      // Non-fatal staging cleanup error.
    }
  }

  // 9. Report missing supported harness CLIs on target host.
  const installedClis = new Set(detectInstalledClis(env));
  const missingClis: string[] = [];
  for (const p of SUPPORTED_LOGIN_PROVIDERS) {
    const relevant =
      loginsApplied.includes(p.label) ||
      (p.id === "gem" && loginsApplied.includes("Gem CLI"));
    if (relevant && !installedClis.has(p.cliBinary)) {
      missingClis.push(`${p.label} (${p.cliBinary})`);
    }
  }

  return {
    ok: pluginsFailed.length === 0,
    targetHostname: env.hostname,
    targetServerId: env.serverId,
    dryRun,
    appliedSections: [...bundle.sections],
    pluginsInstalled,
    pluginsUpdated,
    pluginsUninstalled,
    pluginsSkipped,
    pluginsFailed,
    loginsApplied,
    loginsSkipped,
    missingClis,
    warnings,
    backupPath,
    reloaded,
  };
}
