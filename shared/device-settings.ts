export const APP_SETTINGS_KEY = "@paseo:app-settings";
export const DAEMON_REGISTRY_KEY = "@paseo:daemon-registry";
export const KEYBOARD_SHORTCUTS_KEY = "@paseo:keyboard-shortcut-overrides";
export const PREFERRED_EDITOR_KEY = "@paseo:preferred-editor";
export const PREFERRED_EDITOR_PREFIX = "@paseo:preferred-editor:";
export const CREATE_AGENT_PREFS_KEY = "@paseo:create-agent-preferences";
export const SIDEBAR_VIEW_SELECTION_KEY = "sidebar.view";
export const SIDEBAR_VIEW_STORE_KEY = "sidebar-view";
export const SIDEBAR_ORDER_STORE_KEY = "sidebar-project-workspace-order";
export const SIDEBAR_COLLAPSED_STORE_KEY = "sidebar-collapsed-sections";
export const USAGE_SUMMARY_LINES_KEY = "usage-summary-lines";
export const PANEL_STATE_KEY = "panel-state";

export const DEVICE_SETTINGS_SECTION_IDS = [
  "general",
  "hosts",
  "appearance",
  "sidebar",
  "chatPanes",
  "shortcuts",
  "notifications",
] as const;

export type DeviceSettingsSectionId = (typeof DEVICE_SETTINGS_SECTION_IDS)[number];

export interface DeviceSettingsSectionMeta {
  readonly id: DeviceSettingsSectionId;
  readonly label: string;
  readonly icon: string;
  readonly defaultSelected: boolean;
  readonly description: string;
}

export const DEVICE_SETTINGS_SECTIONS: readonly DeviceSettingsSectionMeta[] = [
  {
    id: "general",
    label: "General",
    icon: "Settings",
    defaultSelected: true,
    description: "Language, send behavior, links, terminal scrollback, editor & file associations",
  },
  {
    id: "hosts",
    label: "Hosts",
    icon: "Laptop",
    defaultSelected: false,
    description: "Safe-merge host labels, colors, and portable relay/remote hosts (preserves working connections)",
  },
  {
    id: "appearance",
    label: "Appearance",
    icon: "Palette",
    defaultSelected: true,
    description: "Theme, fonts, font sizes, content width, and syntax theme",
  },
  {
    id: "sidebar",
    label: "Sidebar",
    icon: "PanelLeft",
    defaultSelected: true,
    description: "Sidebar view, navigation items, row badges, grouping, sort order, and usage display",
  },
  {
    id: "chatPanes",
    label: "Chat & panes",
    icon: "MessageSquare",
    defaultSelected: true,
    description: "Chat display, outline, reasoning, vim mode, send shortcut, side panes, and explorer prefs",
  },
  {
    id: "shortcuts",
    label: "Shortcuts",
    icon: "Keyboard",
    defaultSelected: true,
    description: "Custom keyboard shortcut overrides",
  },
  {
    id: "notifications",
    label: "Notifications",
    icon: "Bell",
    defaultSelected: true,
    description: "Notification preferences and sounds",
  },
];

export const DEFAULT_COPY_SECTIONS: readonly DeviceSettingsSectionId[] =
  DEVICE_SETTINGS_SECTIONS.filter((s) => s.defaultSelected).map((s) => s.id);

export const STATIC_DEVICE_SETTINGS_KEYS = [
  APP_SETTINGS_KEY,
  DAEMON_REGISTRY_KEY,
  KEYBOARD_SHORTCUTS_KEY,
  PREFERRED_EDITOR_KEY,
  CREATE_AGENT_PREFS_KEY,
  SIDEBAR_VIEW_SELECTION_KEY,
  SIDEBAR_VIEW_STORE_KEY,
  SIDEBAR_ORDER_STORE_KEY,
  SIDEBAR_COLLAPSED_STORE_KEY,
  USAGE_SUMMARY_LINES_KEY,
  PANEL_STATE_KEY,
] as const;

const STATIC_KEY_SET = new Set<string>(STATIC_DEVICE_SETTINGS_KEYS);

const DESKTOP_ONLY_APP_SETTINGS_FIELDS = new Set<string>([
  "manageBuiltInDaemon",
  "releaseChannel",
  "needsWrite",
]);

const APP_SETTINGS_FIELDS_BY_SECTION: Readonly<
  Partial<Record<DeviceSettingsSectionId, readonly string[]>>
> = {
  general: [
    "language",
    "sendBehavior",
    "serviceUrlBehavior",
    "terminalScrollbackLines",
    "filePanelAssociations",
  ],
  appearance: [
    "theme",
    "pluginThemeId",
    "pluginThemeSnapshot",
    "uiFontFamily",
    "monoFontFamily",
    "uiBaseFontSize",
    "contentFontSize",
    "codeFontSize",
    "contentWidth",
    "syntaxTheme",
  ],
  sidebar: [
    "workspaceTitleSource",
    "sidebarWorkspaceTrailing",
    "sidebarRowItems",
    "sidebarChecksDisplay",
    "sidebarPluginRowBadgeItems",
    "sidebarNavItems",
    "sidebarFooterItems",
    "usage",
  ],
  chatPanes: [
    "autoExpandReasoning",
    "chatDisplay",
    "chatOutlineEnabled",
    "vimKeybindings",
    "sendShortcut",
    "openInSidePane",
    "pullRequestOpenLocation",
  ],
  notifications: ["notifications"],
};

const SIDEBAR_STORAGE_KEYS = [
  SIDEBAR_VIEW_SELECTION_KEY,
  SIDEBAR_VIEW_STORE_KEY,
  SIDEBAR_ORDER_STORE_KEY,
  SIDEBAR_COLLAPSED_STORE_KEY,
  USAGE_SUMMARY_LINES_KEY,
] as const;

const SAFE_PANEL_STATE_PREF_FIELDS = [
  "explorerSortOption",
  "explorerShowHiddenFiles",
  "expandedPathsByWorkspace",
  "diffCollapsedFoldersByWorkspace",
  "collapsedFilePathsByWorkspace",
] as const;

export interface DeviceSettingsSnapshot {
  capturedAt: number;
  entries: Record<string, string | null>;
}

export function isDeviceSettingsStorageKey(key: string): boolean {
  return STATIC_KEY_SET.has(key) || key.startsWith(PREFERRED_EDITOR_PREFIX);
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed JSON.
  }
  return null;
}

function sanitizeAppSettingsForSnapshot(raw: string): string | null {
  const obj = parseJsonObject(raw);
  if (!obj) return null;
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (DESKTOP_ONLY_APP_SETTINGS_FIELDS.has(key)) continue;
    clean[key] = value;
  }
  return JSON.stringify(clean);
}

function sanitizePanelStateForSnapshot(raw: string): string | null {
  const obj = parseJsonObject(raw);
  if (!obj) return null;
  const inner = obj.state;
  if (!inner || typeof inner !== "object" || Array.isArray(inner)) return null;
  const stateObj = inner as Record<string, unknown>;
  const safeState: Record<string, unknown> = {};
  for (const field of SAFE_PANEL_STATE_PREF_FIELDS) {
    if (field in stateObj) {
      safeState[field] = stateObj[field];
    }
  }
  return JSON.stringify({
    version: typeof obj.version === "number" ? obj.version : 17,
    state: safeState,
  });
}

/** Builds a clean, portable snapshot of Paseo's "This device" settings from storage values. */
export function buildDeviceSettingsSnapshot(
  rawMap: Record<string, string | null>,
  now: number = Date.now(),
): DeviceSettingsSnapshot {
  const entries: Record<string, string | null> = {};

  for (const [key, raw] of Object.entries(rawMap)) {
    if (!isDeviceSettingsStorageKey(key)) continue;
    if (raw === null) {
      entries[key] = null;
      continue;
    }
    if (key === APP_SETTINGS_KEY) {
      const sanitized = sanitizeAppSettingsForSnapshot(raw);
      if (sanitized !== null) entries[key] = sanitized;
      continue;
    }
    if (key === PANEL_STATE_KEY) {
      const sanitized = sanitizePanelStateForSnapshot(raw);
      if (sanitized !== null) entries[key] = sanitized;
      continue;
    }
    entries[key] = raw;
  }

  return { capturedAt: now, entries };
}

function isLoopbackHostEndpoint(endpoint: string): boolean {
  const trimmed = endpoint.trim().toLowerCase();
  if (!trimmed) return true;
  // Strip protocol if present.
  const withoutProto = trimmed.replace(/^[a-z]+:\/\//, "");
  // Bracketed IPv6 e.g. [::1]:6767
  if (withoutProto.startsWith("[")) {
    const close = withoutProto.indexOf("]");
    const host = close > 1 ? withoutProto.slice(1, close) : withoutProto;
    return host === "::1" || host === "0:0:0:0:0:0:0:1" || host === "localhost";
  }
  const host = withoutProto.split("/")[0]!.split(":")[0]!;
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host.startsWith("127.")
  );
}

function isPortableHostConnection(conn: unknown): boolean {
  if (!conn || typeof conn !== "object" || Array.isArray(conn)) return false;
  const rec = conn as Record<string, unknown>;
  const type = rec.type;
  if (type === "relay" || type === "routed" || type === "remoteSsh") return true;
  if (type === "directTcp" && typeof rec.endpoint === "string") {
    return !isLoopbackHostEndpoint(rec.endpoint);
  }
  return false;
}

function connectionIdentity(conn: unknown): string {
  if (!conn || typeof conn !== "object" || Array.isArray(conn)) return "";
  const rec = conn as Record<string, unknown>;
  if (typeof rec.id === "string" && rec.id.trim().length > 0) return rec.id.trim();
  const type = typeof rec.type === "string" ? rec.type : "";
  if (type === "directTcp") return `directTcp:${String(rec.endpoint ?? "")}`;
  if (type === "relay") return `relay:${String(rec.relayEndpoint ?? "")}:${String(rec.routeId ?? "")}`;
  if (type === "remoteSsh") return `remoteSsh:${String(rec.host ?? "")}:${String(rec.sshPort ?? "")}`;
  if (type === "routed") return `routed:${String(rec.originServerId ?? "")}`;
  return JSON.stringify(rec);
}

/**
 * Safely merges Paseo's `@paseo:daemon-registry` from source into target:
 * - Never removes any host already configured on target.
 * - Preserves target's existing working connections (prevents localhost-only desktop configs from breaking phones).
 * - Copies host labels/appearance and adds portable (relay / remoteSsh / routed / non-loopback directTcp) connections.
 */
export function mergeDaemonRegistrySafely(
  targetRaw: string | null | undefined,
  sourceRaw: string | null | undefined,
): string | null {
  if (!sourceRaw) return targetRaw ?? null;
  let sourceList: unknown;
  try {
    sourceList = JSON.parse(sourceRaw);
  } catch {
    return targetRaw ?? null;
  }
  if (!Array.isArray(sourceList)) return targetRaw ?? null;

  let targetList: Record<string, unknown>[] = [];
  if (targetRaw) {
    try {
      const parsed = JSON.parse(targetRaw) as unknown;
      if (Array.isArray(parsed)) {
        targetList = parsed.filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === "object" && !Array.isArray(item),
        );
      }
    } catch {
      targetList = [];
    }
  }

  const byServerId = new Map<string, Record<string, unknown>>();
  const orderedIds: string[] = [];
  for (const host of targetList) {
    const id = typeof host.serverId === "string" ? host.serverId.trim() : "";
    if (!id) continue;
    byServerId.set(id, { ...host });
    orderedIds.push(id);
  }

  for (const rawHost of sourceList) {
    if (!rawHost || typeof rawHost !== "object" || Array.isArray(rawHost)) continue;
    const srcHost = rawHost as Record<string, unknown>;
    const serverId = typeof srcHost.serverId === "string" ? srcHost.serverId.trim() : "";
    if (!serverId) continue;

    const srcConnections = Array.isArray(srcHost.connections) ? srcHost.connections : [];
    const portableSrcConnections = srcConnections.filter(isPortableHostConnection);
    const existing = byServerId.get(serverId);

    if (existing) {
      const existingConnections = Array.isArray(existing.connections)
        ? [...existing.connections]
        : [];
      const seen = new Set(existingConnections.map(connectionIdentity));
      for (const conn of portableSrcConnections) {
        const key = connectionIdentity(conn);
        if (key && !seen.has(key)) {
          existingConnections.push(conn);
          seen.add(key);
        }
      }
      byServerId.set(serverId, {
        ...existing,
        ...(typeof srcHost.label === "string" ? { label: srcHost.label } : {}),
        ...(srcHost.appearance !== undefined ? { appearance: srcHost.appearance } : {}),
        ...(existing.password === undefined && typeof srcHost.password === "string"
          ? { password: srcHost.password }
          : {}),
        connections: existingConnections,
      });
    } else if (portableSrcConnections.length > 0) {
      const portableIds = new Set(
        portableSrcConnections
          .map((c) => (c && typeof c === "object" ? (c as Record<string, unknown>).id : undefined))
          .filter((id): id is string => typeof id === "string"),
      );
      const preferredId =
        typeof srcHost.preferredConnectionId === "string" &&
        portableIds.has(srcHost.preferredConnectionId)
          ? srcHost.preferredConnectionId
          : null;

      byServerId.set(serverId, {
        ...srcHost,
        connections: portableSrcConnections,
        preferredConnectionId: preferredId,
      });
      orderedIds.push(serverId);
    }
  }

  const merged = orderedIds.map((id) => byServerId.get(id)!).filter(Boolean);
  return JSON.stringify(merged);
}

/**
 * Computes the exact AsyncStorage/localStorage updates to apply on a target device
 * for the selected Paseo "This device" sections.
 */
export function computeDeviceSettingsUpdates(
  targetCurrent: Record<string, string | null>,
  sourceSnapshot: DeviceSettingsSnapshot,
  sections: readonly DeviceSettingsSectionId[],
): Record<string, string | null> {
  const selected = new Set<DeviceSettingsSectionId>(sections);
  const updates: Record<string, string | null> = {};
  if (selected.size === 0) return updates;

  // 1. Merge selected fields of @paseo:app-settings without touching unselected or desktop-only fields.
  const appFieldsToCopy = new Set<string>();
  for (const sectionId of selected) {
    const fields = APP_SETTINGS_FIELDS_BY_SECTION[sectionId];
    if (fields) {
      for (const f of fields) appFieldsToCopy.add(f);
    }
  }

  if (appFieldsToCopy.size > 0) {
    const sourceApp = parseJsonObject(sourceSnapshot.entries[APP_SETTINGS_KEY]);
    if (sourceApp) {
      const targetApp = parseJsonObject(targetCurrent[APP_SETTINGS_KEY]) ?? {};
      const mergedApp: Record<string, unknown> = { ...targetApp };
      let changed = false;
      for (const field of appFieldsToCopy) {
        if (DESKTOP_ONLY_APP_SETTINGS_FIELDS.has(field)) continue;
        if (field in sourceApp) {
          mergedApp[field] = sourceApp[field];
          changed = true;
        }
      }
      if (changed) {
        updates[APP_SETTINGS_KEY] = JSON.stringify(mergedApp);
      }
    }
  }

  // 2. General: preferred editor keys.
  if (selected.has("general")) {
    const allPreferredKeys = new Set<string>([PREFERRED_EDITOR_KEY]);
    for (const k of Object.keys(sourceSnapshot.entries)) {
      if (k.startsWith(PREFERRED_EDITOR_PREFIX)) allPreferredKeys.add(k);
    }
    for (const k of Object.keys(targetCurrent)) {
      if (k.startsWith(PREFERRED_EDITOR_PREFIX)) allPreferredKeys.add(k);
    }
    for (const k of allPreferredKeys) {
      if (k in sourceSnapshot.entries) {
        updates[k] = sourceSnapshot.entries[k] ?? null;
      } else if (k.startsWith(PREFERRED_EDITOR_PREFIX)) {
        updates[k] = null;
      }
    }
  }

  // 3. Hosts: safe merge preserving existing target connections & filtering loopback-only entries.
  if (selected.has("hosts")) {
    const mergedHosts = mergeDaemonRegistrySafely(
      targetCurrent[DAEMON_REGISTRY_KEY],
      sourceSnapshot.entries[DAEMON_REGISTRY_KEY],
    );
    if (mergedHosts !== null && mergedHosts !== (targetCurrent[DAEMON_REGISTRY_KEY] ?? null)) {
      updates[DAEMON_REGISTRY_KEY] = mergedHosts;
    }
  }

  // 4. Sidebar: sidebar view selection & Zustand-persisted sidebar preferences.
  if (selected.has("sidebar")) {
    for (const key of SIDEBAR_STORAGE_KEYS) {
      if (key in sourceSnapshot.entries) {
        updates[key] = sourceSnapshot.entries[key] ?? null;
      }
    }
  }

  // 5. Chat & panes: create-agent preferences + safe non-geometry panel-state fields.
  if (selected.has("chatPanes")) {
    if (CREATE_AGENT_PREFS_KEY in sourceSnapshot.entries) {
      updates[CREATE_AGENT_PREFS_KEY] = sourceSnapshot.entries[CREATE_AGENT_PREFS_KEY] ?? null;
    }
    const sourcePanel = parseJsonObject(sourceSnapshot.entries[PANEL_STATE_KEY]);
    const sourcePanelState =
      sourcePanel &&
      sourcePanel.state &&
      typeof sourcePanel.state === "object" &&
      !Array.isArray(sourcePanel.state)
        ? (sourcePanel.state as Record<string, unknown>)
        : null;
    if (sourcePanelState) {
      const targetPanel = parseJsonObject(targetCurrent[PANEL_STATE_KEY]);
      const targetPanelState =
        targetPanel &&
        targetPanel.state &&
        typeof targetPanel.state === "object" &&
        !Array.isArray(targetPanel.state)
          ? { ...(targetPanel.state as Record<string, unknown>) }
          : {};
      let changed = false;
      for (const field of SAFE_PANEL_STATE_PREF_FIELDS) {
        if (field in sourcePanelState) {
          targetPanelState[field] = sourcePanelState[field];
          changed = true;
        }
      }
      if (changed) {
        updates[PANEL_STATE_KEY] = JSON.stringify({
          ...(targetPanel ?? {}),
          version:
            typeof targetPanel?.version === "number"
              ? targetPanel.version
              : typeof sourcePanel?.version === "number"
                ? sourcePanel.version
                : 17,
          state: targetPanelState,
        });
      }
    }
  }

  // 6. Shortcuts: keyboard shortcut overrides.
  if (selected.has("shortcuts")) {
    if (KEYBOARD_SHORTCUTS_KEY in sourceSnapshot.entries) {
      updates[KEYBOARD_SHORTCUTS_KEY] = sourceSnapshot.entries[KEYBOARD_SHORTCUTS_KEY] ?? null;
    }
  }

  return updates;
}

export function formatSectionLabels(sections: readonly DeviceSettingsSectionId[]): string {
  const byId = new Map(DEVICE_SETTINGS_SECTIONS.map((s) => [s.id, s.label]));
  const labels = sections.map((id) => byId.get(id) ?? id);
  if (labels.length === DEVICE_SETTINGS_SECTIONS.length) return "All device settings";
  if (labels.length <= 3) return labels.join(", ");
  return `${labels.slice(0, 3).join(", ")} +${labels.length - 3} more`;
}
