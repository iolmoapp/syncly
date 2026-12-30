export const HOST_SETTINGS_SECTION_IDS = [
  "daemonConfig",
  "terminalProfiles",
  "plugins",
  "mcps",
  "skills",
  "harnessLogins",
] as const;

export type HostSettingsSectionId = (typeof HOST_SETTINGS_SECTION_IDS)[number];

export interface HostSettingsSectionMeta {
  readonly id: HostSettingsSectionId;
  readonly label: string;
  readonly description: string;
  readonly icon: string;
  readonly defaultSelected: boolean;
}

export const HOST_SETTINGS_SECTIONS: readonly HostSettingsSectionMeta[] = [
  {
    id: "daemonConfig",
    label: "Paseo host settings",
    description:
      "Providers, agent profiles, tools & prompts, voice, usage, and workspace defaults (preserves target listen/relay/identity).",
    icon: "Settings",
    defaultSelected: true,
  },
  {
    id: "terminalProfiles",
    label: "Terminal profiles",
    description: "Custom terminal commands and launch arguments with automatic home-path remapping.",
    icon: "Terminal",
    defaultSelected: true,
  },
  {
    id: "plugins",
    label: "Installed plugins & settings",
    description:
      "Mirrors registry, git, npm, and local plugins, enabled/required state, and non-session plugin settings.",
    icon: "Blocks",
    defaultSelected: true,
  },
  {
    id: "mcps",
    label: "MCP servers",
    description:
      "MCPsly configuration, Paseo MCP injection, and per-harness MCP configs (no session overrides).",
    icon: "Plug",
    defaultSelected: true,
  },
  {
    id: "skills",
    label: "Skills",
    description: "SKILLsly defaults, Paseo skill selection, and shared skill folders across harnesses.",
    icon: "Sparkles",
    defaultSelected: true,
  },
  {
    id: "harnessLogins",
    label: "Harness logins",
    description:
      "Copies auth credentials for Claude, Codex, OpenCode, Pi, Antigravity, and Gem CLI (no chat sessions).",
    icon: "KeyRound",
    defaultSelected: true,
  },
];

export const DEFAULT_HOST_COPY_SECTIONS: readonly HostSettingsSectionId[] =
  HOST_SETTINGS_SECTIONS.filter((s) => s.defaultSelected).map((s) => s.id);

export const SUPPORTED_LOGIN_PROVIDERS = [
  { id: "claude", label: "Claude", cliBinary: "claude" },
  { id: "codex", label: "Codex", cliBinary: "codex" },
  { id: "opencode", label: "OpenCode", cliBinary: "opencode" },
  { id: "pi", label: "Pi", cliBinary: "pi" },
  { id: "antigravity", label: "Antigravity", cliBinary: "agy" },
  { id: "gem", label: "Gem CLI (Antigravitly)", cliBinary: "gem" },
] as const;

export type SupportedLoginProviderId = (typeof SUPPORTED_LOGIN_PROVIDERS)[number]["id"];

export const HOME_PATH_TOKEN = "__SYNCLY_HOME__";
export const PASEO_HOME_TOKEN = "__SYNCLY_PASEO_HOME__";

const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** Single-segment ID validator; rejects dot segments, traversal sequences, and path separators. */
export function isSafeId(value: string): boolean {
  if (!value || value.length > 120) return false;
  if (!SAFE_ID_PATTERN.test(value)) return false;
  if (value === "." || value === ".." || value.includes("..") || value.endsWith(".")) {
    return false;
  }
  return true;
}

/** Safe path validation for archived files (prevents path traversal on target host). */
export function isSafeRelativePath(relPath: string): boolean {
  if (!relPath || relPath.length > 512) return false;
  if (relPath.includes("\0") || relPath.startsWith("/") || relPath.startsWith("\\")) return false;
  if (/^[a-zA-Z]:/.test(relPath)) return false;
  const parts = relPath.split(/[\\/]/);
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function stripTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/[\\/]+$/, "") : p;
}

/** Replaces source machine paseoHome & home paths with portable tokens. */
export function tokenizeHomePaths(text: string, homeDir: string, paseoHome: string): string {
  let out = text;
  const cleanPaseo = stripTrailingSlash(paseoHome);
  const cleanHome = stripTrailingSlash(homeDir);
  // Always tokenize paseoHome before homeDir so hosts where paseoHome != homeDir/.paseo (e.g. Android Paseolly) resolve cleanly.
  if (cleanPaseo) {
    out = out.split(cleanPaseo).join(PASEO_HOME_TOKEN);
  }
  if (cleanHome) {
    out = out.split(cleanHome).join(HOME_PATH_TOKEN);
  }
  return out;
}

/** Expands portable home tokens into target machine paths. */
export function detokenizeHomePaths(text: string, homeDir: string, paseoHome: string): string {
  const cleanPaseo = stripTrailingSlash(paseoHome);
  const cleanHome = stripTrailingSlash(homeDir);
  return text
    .split(PASEO_HOME_TOKEN)
    .join(cleanPaseo)
    .split(HOME_PATH_TOKEN)
    .join(cleanHome);
}

/** Recursively rewrites string values in a JSON-compatible object. */
export function rewriteJsonStrings<T>(value: T, fn: (str: string) => string): T {
  if (typeof value === "string") {
    return fn(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteJsonStrings(item, fn)) as T;
  }
  if (value && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) {
      const nextKey = fn(k);
      out[nextKey] = rewriteJsonStrings(v, fn);
    }
    return out as T;
  }
  return value;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const PORTABLE_DAEMON_CONFIG_KEYS = [
  "appendSystemPrompt",
  "agentProfiles",
  "browserTools",
  "usage",
  "autoArchiveAfterMerge",
  "enableTerminalAgentHooks",
  "mcpServer",
] as const;

export interface PortablePaseoConfig {
  daemon?: Record<string, unknown>;
  terminalProfiles?: unknown[];
  daemonMcp?: Record<string, unknown>;
  agents?: Record<string, unknown>;
  agentsSkills?: unknown;
  features?: Record<string, unknown>;
  providers?: Record<string, unknown>;
}

/**
 * Extracts only portable, non-host-identity sections of `~/.paseo/config.json`.
 * Never exports `daemon.listen`, `daemon.relay`, `daemon.cors`, `app.baseUrl`, `projects`, or `plugins`.
 */
export function extractPortablePaseoConfig(
  rawConfig: Record<string, unknown>,
  sections: readonly HostSettingsSectionId[],
  homeDir: string,
  paseoHome: string,
): PortablePaseoConfig {
  const set = new Set(sections);
  const tokenize = (s: string) => tokenizeHomePaths(s, homeDir, paseoHome);
  const out: PortablePaseoConfig = {};

  const daemon = asPlainObject(rawConfig.daemon);
  const agents = asPlainObject(rawConfig.agents);
  const features = asPlainObject(rawConfig.features);
  const providers = asPlainObject(rawConfig.providers);

  if (set.has("daemonConfig")) {
    if (daemon) {
      const nextDaemon: Record<string, unknown> = {};
      for (const key of PORTABLE_DAEMON_CONFIG_KEYS) {
        if (key in daemon) {
          nextDaemon[key] = rewriteJsonStrings(daemon[key], tokenize);
        }
      }
      if (Object.keys(nextDaemon).length > 0) {
        out.daemon = nextDaemon;
      }
    }
    if (agents) {
      const nextAgents: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(agents)) {
        if (k === "skills" && !set.has("skills")) continue;
        nextAgents[k] = rewriteJsonStrings(v, tokenize);
      }
      if (Object.keys(nextAgents).length > 0) {
        out.agents = nextAgents;
      }
    }
    if (features) {
      out.features = rewriteJsonStrings(features, tokenize);
    }
    if (providers) {
      out.providers = rewriteJsonStrings(providers, tokenize);
    }
  }

  if (set.has("terminalProfiles") && daemon && Array.isArray(daemon.terminalProfiles)) {
    out.terminalProfiles = rewriteJsonStrings(daemon.terminalProfiles, tokenize);
  }

  if (set.has("mcps") && daemon) {
    const mcp = asPlainObject(daemon.mcp);
    if (mcp) {
      out.daemonMcp = rewriteJsonStrings(mcp, tokenize);
    }
  }

  if (set.has("skills") && agents && "skills" in agents) {
    out.agentsSkills = rewriteJsonStrings(agents.skills, tokenize);
  }

  return out;
}

/**
 * Merges a portable Paseo config snapshot into a target host's existing `config.json` while
 * preserving target-specific identity, listen/relay/CORS settings, projects, and plugin map.
 */
export function mergePortablePaseoConfig(
  targetConfig: Record<string, unknown>,
  incoming: PortablePaseoConfig,
  sections: readonly HostSettingsSectionId[],
  targetHomeDir: string,
  targetPaseoHome: string,
): Record<string, unknown> {
  const set = new Set(sections);
  const detokenize = (s: string) => detokenizeHomePaths(s, targetHomeDir, targetPaseoHome);
  const next: Record<string, unknown> = { ...targetConfig };

  const prevDaemon = asPlainObject(targetConfig.daemon) ?? {};
  const nextDaemon: Record<string, unknown> = { ...prevDaemon };
  let daemonTouched = false;

  const prevAgents = asPlainObject(targetConfig.agents) ?? {};
  const nextAgents: Record<string, unknown> = { ...prevAgents };
  let agentsTouched = false;

  if (set.has("daemonConfig")) {
    if (incoming.daemon) {
      for (const key of PORTABLE_DAEMON_CONFIG_KEYS) {
        if (key in incoming.daemon) {
          nextDaemon[key] = rewriteJsonStrings(incoming.daemon[key], detokenize);
          daemonTouched = true;
        }
      }
    }
    if (incoming.agents) {
      for (const [k, v] of Object.entries(incoming.agents)) {
        if (k === "skills" && !set.has("skills")) continue;
        nextAgents[k] = rewriteJsonStrings(v, detokenize);
        agentsTouched = true;
      }
    }
    if (incoming.features) {
      next.features = rewriteJsonStrings(incoming.features, detokenize);
    }
    if (incoming.providers) {
      next.providers = rewriteJsonStrings(incoming.providers, detokenize);
    }
  }

  if (set.has("terminalProfiles") && Array.isArray(incoming.terminalProfiles)) {
    nextDaemon.terminalProfiles = rewriteJsonStrings(incoming.terminalProfiles, detokenize);
    daemonTouched = true;
  }

  if (set.has("mcps") && incoming.daemonMcp) {
    nextDaemon.mcp = rewriteJsonStrings(incoming.daemonMcp, detokenize);
    daemonTouched = true;
  }

  if (set.has("skills") && incoming.agentsSkills !== undefined) {
    nextAgents.skills = rewriteJsonStrings(incoming.agentsSkills, detokenize);
    agentsTouched = true;
  }

  if (daemonTouched) {
    next.daemon = nextDaemon;
  }
  if (agentsTouched) {
    next.agents = nextAgents;
  }

  return next;
}

export function formatHostSectionLabels(sections: readonly HostSettingsSectionId[]): string {
  const byId = new Map(HOST_SETTINGS_SECTIONS.map((s) => [s.id, s.label]));
  const labels = sections.map((id) => byId.get(id) ?? id);
  if (labels.length <= 3) return labels.join(", ");
  return `${labels.slice(0, 3).join(", ")} +${labels.length - 3} more`;
}
