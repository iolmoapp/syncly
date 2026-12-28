import { QueryClient } from "@tanstack/react-query";
import {
  APP_SETTINGS_KEY,
  KEYBOARD_SHORTCUTS_KEY,
  PREFERRED_EDITOR_KEY,
  PREFERRED_EDITOR_PREFIX,
} from "../shared/device-settings";
import {
  buildDevicePluginSettingKey,
  parseDevicePluginSettingKey,
} from "../shared/plugin-settings";

interface QueryBridgeObserver {
  onDevicePluginSettingSaved: (storageKey: string) => void;
  onAppQueryClientReady: () => void;
}

interface PatchedQueryClientState {
  readonly origDefaultQueryOptions: typeof QueryClient.prototype.defaultQueryOptions;
  readonly origSetQueryData: typeof QueryClient.prototype.setQueryData;
  appQueryClient: QueryClient | null;
  readonly pluginQueryClients: Set<QueryClient>;
  readonly observers: Set<QueryBridgeObserver>;
}

const PATCH_KEY = Symbol.for("syncly.queryClientBridge.v2");

function getGlobalSlot(): Record<symbol, PatchedQueryClientState | undefined> {
  return globalThis as unknown as Record<symbol, PatchedQueryClientState | undefined>;
}

function captureAppClient(state: PatchedQueryClientState, client: QueryClient): void {
  if (state.appQueryClient === client) return;
  state.appQueryClient = client;
  state.pluginQueryClients.delete(client);
  for (const obs of state.observers) {
    try {
      obs.onAppQueryClientReady();
    } catch {
      // Ignore observer errors.
    }
  }
}

function capturePluginClient(state: PatchedQueryClientState, client: QueryClient): void {
  if (client === state.appQueryClient || state.pluginQueryClients.has(client)) return;
  state.pluginQueryClients.add(client);
  if (state.pluginQueryClients.size > 64) {
    const oldest = state.pluginQueryClients.values().next().value;
    if (oldest) state.pluginQueryClients.delete(oldest);
  }
}

function ensurePatched(observer: QueryBridgeObserver): {
  state: PatchedQueryClientState;
  release: () => void;
} {
  const slot = getGlobalSlot();
  let state = slot[PATCH_KEY];

  if (!state) {
    const proto = QueryClient.prototype;
    const origDefaultQueryOptions = proto.defaultQueryOptions;
    const origSetQueryData = proto.setQueryData;

    state = {
      origDefaultQueryOptions,
      origSetQueryData,
      appQueryClient: null,
      pluginQueryClients: new Set<QueryClient>(),
      observers: new Set<QueryBridgeObserver>(),
    };
    const capturedState = state;

    proto.defaultQueryOptions = function patchedDefaultQueryOptions(
      this: QueryClient,
      options: Parameters<typeof origDefaultQueryOptions>[0],
    ) {
      const result = origDefaultQueryOptions.call(this, options);
      try {
        const qk = (options as { queryKey?: unknown } | undefined)?.queryKey;
        if (Array.isArray(qk) && qk.length > 0) {
          const head = qk[0];
          if (
            head === "plugin-device-settings" ||
            head === "app-settings" ||
            head === "keyboard-shortcut-overrides" ||
            head === "preferred-editor" ||
            head === "plugin-list"
          ) {
            if (capturedState.appQueryClient !== this) {
              captureAppClient(capturedState, this);
            }
          } else if (head === "plugin-settings") {
            capturePluginClient(capturedState, this);
          }
        }
      } catch {
        // Never interfere with TanStack Query.
      }
      return result;
    } as typeof origDefaultQueryOptions;

    proto.setQueryData = function patchedSetQueryData(
      this: QueryClient,
      ...args: Parameters<typeof origSetQueryData>
    ) {
      const result = origSetQueryData.apply(this, args);
      try {
        const qk = args[0];
        if (Array.isArray(qk) && qk[0] === "plugin-device-settings") {
          if (capturedState.appQueryClient !== this) {
            captureAppClient(capturedState, this);
          }
          const pluginId = qk[1];
          const settingsId = qk[2];
          if (
            typeof pluginId === "string" &&
            typeof settingsId === "string" &&
            pluginId !== "syncly"
          ) {
            const storageKey = buildDevicePluginSettingKey(pluginId, settingsId);
            for (const obs of capturedState.observers) {
              try {
                obs.onDevicePluginSettingSaved(storageKey);
              } catch {
                // Ignore observer errors.
              }
            }
          }
        }
      } catch {
        // Never interfere with TanStack Query.
      }
      return result;
    } as typeof origSetQueryData;

    slot[PATCH_KEY] = state;
  }

  state.observers.add(observer);
  const currentState = state;
  let released = false;

  return {
    state: currentState,
    release: () => {
      if (released) return;
      released = true;
      currentState.observers.delete(observer);
      if (currentState.observers.size === 0 && slot[PATCH_KEY] === currentState) {
        QueryClient.prototype.defaultQueryOptions = currentState.origDefaultQueryOptions;
        QueryClient.prototype.setQueryData = currentState.origSetQueryData;
        currentState.pluginQueryClients.clear();
        delete slot[PATCH_KEY];
      }
    },
  };
}

/**
 * Lightweight, zero-JSX-patching bridge to Paseo's shared TanStack QueryClient.
 * Detects live device-scoped plugin settings writes and triggers live refetches when remote updates land.
 */
export class PluginSettingsQueryBridge {
  private patchHandle: { state: PatchedQueryClientState; release: () => void } | null = null;
  private readonly pendingDeviceInvalidations = new Set<string>();
  private applyingRemoteDepth = 0;

  private readonly onLocalSave: (storageKey: string) => void;
  private readonly onBridgeStatusChange: () => void;

  constructor(callbacks: {
    onLocalSave: (storageKey: string) => void;
    onBridgeStatusChange: () => void;
  }) {
    this.onLocalSave = callbacks.onLocalSave;
    this.onBridgeStatusChange = callbacks.onBridgeStatusChange;
  }

  get isApplyingRemote(): boolean {
    return this.applyingRemoteDepth > 0;
  }

  get hasAppQueryClient(): boolean {
    return this.patchHandle?.state.appQueryClient !== null && this.patchHandle !== null;
  }

  start(): () => void {
    if (this.patchHandle) return () => this.dispose();

    const observer: QueryBridgeObserver = {
      onDevicePluginSettingSaved: (storageKey) => {
        if (this.applyingRemoteDepth > 0) return;
        this.onLocalSave(storageKey);
      },
      onAppQueryClientReady: () => {
        this.onBridgeStatusChange();
        void this.flushPendingDeviceInvalidations();
      },
    };

    this.patchHandle = ensurePatched(observer);
    if (this.patchHandle.state.appQueryClient) {
      this.onBridgeStatusChange();
    }

    return () => this.dispose();
  }

  dispose(): void {
    this.patchHandle?.release();
    this.patchHandle = null;
    this.pendingDeviceInvalidations.clear();
  }

  async runRemoteWrite<T>(fn: () => Promise<T>): Promise<T> {
    this.applyingRemoteDepth += 1;
    try {
      return await fn();
    } finally {
      setTimeout(() => {
        this.applyingRemoteDepth = Math.max(0, this.applyingRemoteDepth - 1);
      }, 60);
    }
  }

  async invalidateDevicePluginSetting(storageKey: string): Promise<void> {
    const parsed = parseDevicePluginSettingKey(storageKey);
    if (!parsed) return;

    const appClient = this.patchHandle?.state.appQueryClient ?? null;
    if (!appClient) {
      this.pendingDeviceInvalidations.add(storageKey);
      return;
    }

    try {
      await appClient.invalidateQueries({
        queryKey: ["plugin-device-settings", parsed.pluginId, parsed.settingsId],
        refetchType: "all",
      });
    } catch {
      // Ignore query invalidation errors on unmounted/disposed clients.
    }
  }

  async invalidateHostPluginSettings(): Promise<void> {
    const clients = this.patchHandle?.state.pluginQueryClients;
    if (!clients || clients.size === 0) return;
    await Promise.all(
      Array.from(clients).map((qc) =>
        qc.invalidateQueries({ queryKey: ["plugin-settings"], refetchType: "all" }).catch(() => {}),
      ),
    );
  }

  async invalidateDeviceSettingsKeys(keys: readonly string[]): Promise<void> {
    const appClient = this.patchHandle?.state.appQueryClient ?? null;
    if (!appClient || keys.length === 0) return;

    const queryKeysToInvalidate: Array<readonly string[]> = [];
    let needsAppSettings = false;
    let needsShortcuts = false;
    let needsPreferredEditor = false;

    for (const key of keys) {
      if (key === APP_SETTINGS_KEY) needsAppSettings = true;
      else if (key === KEYBOARD_SHORTCUTS_KEY) needsShortcuts = true;
      else if (key === PREFERRED_EDITOR_KEY || key.startsWith(PREFERRED_EDITOR_PREFIX)) {
        needsPreferredEditor = true;
      }
    }

    if (needsAppSettings) queryKeysToInvalidate.push(["app-settings"]);
    if (needsShortcuts) queryKeysToInvalidate.push(["keyboard-shortcut-overrides"]);
    if (needsPreferredEditor) queryKeysToInvalidate.push(["preferred-editor"]);

    await Promise.all(
      queryKeysToInvalidate.map((queryKey) =>
        appClient.invalidateQueries({ queryKey, refetchType: "all" }).catch(() => {}),
      ),
    );
  }

  private async flushPendingDeviceInvalidations(): Promise<void> {
    if (this.pendingDeviceInvalidations.size === 0) return;
    const keys = Array.from(this.pendingDeviceInvalidations);
    this.pendingDeviceInvalidations.clear();
    await Promise.all(keys.map((k) => this.invalidateDevicePluginSetting(k)));
  }
}
