import { settingsRpc, type RpcOutput } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AppState, Platform } from "react-native";
import {
  DEFAULT_SYNCLY_SETTINGS,
  type DeviceInfo,
  type DevicePlatform,
  type DeviceSettingsTransfer,
  type SyncEntry,
  type SyncStreamEvent,
  type SynclySettings,
  ackDeviceTransferRpc,
  copyDeviceSettingsRpc,
  getStatusRpc,
  handshakeRpc,
  pullFullRpc,
  pushRpc,
  reportDeviceSnapshotRpc,
  requestDeviceSnapshotsRpc,
  syncStreamSub,
  synclySettingsSchema,
} from "../shared/contracts";
import {
  type DeviceSettingsSectionId,
  buildDeviceSettingsSnapshot,
  computeDeviceSettingsUpdates,
  formatSectionLabels,
} from "../shared/device-settings";
import {
  hashSettingValue,
  isSyncedPluginSettingKey,
  isValidDevicePluginSettingPayload,
  parseDevicePluginSettingKey,
} from "../shared/plugin-settings";
import {
  registerSynclyHostInstance,
  updateSynclyHostMeta,
} from "./host-registry";
import { PluginSettingsQueryBridge } from "./query-bridge";
import { SessionInputSyncManager } from "./session-input-sync";
import {
  type SyncStorageAdapter,
  createSyncStorageAdapter,
  getOrCreateSyncClientId,
  listDevicePluginSettingKeys,
  listDeviceSettingsKeys,
  readSyncWatermark,
  writeSyncWatermark,
} from "./storage";
import {
  getWebDeviceName,
  isElectronDesktopRuntime,
  isRegistryEntryLocalhost,
  isWebHostClientForServer,
  subscribeWebLifecycle,
} from "./web";

export type SyncConnectionPhase =
  | "initializing"
  | "connecting"
  | "syncing"
  | "connected"
  | "offline"
  | "awaiting_host"
  | "disabled"
  | "error";

export interface ClientSyncStatusSnapshot {
  readonly phase: SyncConnectionPhase;
  readonly clientId: string;
  readonly deviceName: string;
  readonly platform: DevicePlatform;
  readonly isHostClient: boolean;
  readonly serverId: string;
  readonly hostHostname: string;
  readonly serverRev: number;
  readonly draftRev: number;
  readonly hostPluginSettingsRev: number;
  readonly syncSettings: SynclySettings;
  readonly storageBackend: SyncStorageAdapter["backend"];
  readonly liveBridgeReady: boolean;
  readonly composerHookReady: boolean;
  readonly liveComposerCount: number;
  readonly syncedKeyCount: number;
  readonly connectedDevices: readonly DeviceInfo[];
  readonly knownDevices: readonly DeviceInfo[];
  readonly lastSyncAt: number | null;
  readonly lastConflictCount: number;
  readonly lastError: string | null;
  readonly lastActionSummary: string | null;
}

export interface ControllerToastMessage {
  readonly message: string;
  readonly variant: "info" | "success" | "error";
}

const PUSH_DEBOUNCE_MS = 80;
const FALLBACK_SCAN_INTERVAL_MS = 3_500;
const RECONNECT_BASE_DELAY_MS = 1_500;
const RECONNECT_MAX_DELAY_MS = 15_000;

function detectDevicePlatform(): DevicePlatform {
  if (Platform.OS === "android") return "android";
  if (Platform.OS === "ios") return "ios";
  if (Platform.OS === "web") return isElectronDesktopRuntime() ? "desktop" : "web";
  return "unknown";
}

function isRawIpName(name: string): boolean {
  const trimmed = name.trim();
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(trimmed) || trimmed.includes(":");
}

function detectDeviceName(platform: DevicePlatform): string {
  if (Platform.OS === "web") {
    return getWebDeviceName() || (platform === "desktop" ? "Paseo Desktop" : "Paseo Web");
  }
  const constants = Platform.constants as Record<string, unknown> | undefined;
  const brand = typeof constants?.Brand === "string" ? constants.Brand : "";
  const model = typeof constants?.Model === "string" ? constants.Model : "";
  if (platform === "android") {
    const label = [brand, model].filter(Boolean).join(" ").trim();
    return label || "Android Device";
  }
  if (platform === "ios") {
    return model || "iOS Device";
  }
  return "Paseo Device";
}

function shortKeyLabel(key: string): string {
  const parsed = parseDevicePluginSettingKey(key);
  return parsed ? `${parsed.pluginId}/${parsed.settingsId}` : key;
}

export class SynclyController {
  private readonly client: PluginClientContext;
  private readonly hostInstanceId = `hinst_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  private readonly storage: SyncStorageAdapter;
  private readonly bridge: PluginSettingsQueryBridge;
  private readonly sessionInputs: SessionInputSyncManager;
  private readonly listeners = new Set<() => void>();
  private readonly toastListeners = new Set<(toast: ControllerToastMessage) => void>();

  private settings: SynclySettings = DEFAULT_SYNCLY_SETTINGS;
  private clientId = "";
  private platform: DevicePlatform = detectDevicePlatform();
  private deviceName: string = detectDeviceName(this.platform);
  private isHostClient = false;
  private serverId = "";
  private hostHostname = "";
  private hostPlatform = "";
  private serverRev = 0;
  private hostPluginSettingsRev = 0;

  private lastSyncedHashes: Record<string, string> = {};
  private pendingPushKeys = new Set<string>();
  private lastAppliedTransferId: string | null = null;
  private applyingDeviceTransfer = false;

  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private scanTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;

  private streamUnsub: (() => void) | null = null;
  private bridgeCleanup: (() => void) | null = null;
  private hostRegistryCleanup: (() => void) | null = null;
  private webLifecycleCleanup: (() => void) | null = null;
  private appStateCleanup: (() => void) | null = null;

  private handshakeInFlight: Promise<void> | null = null;
  private queuedReconcileReason: string | null = null;
  private pushInFlight = false;
  private isConnected = false;
  private lastBackgroundAt: number | null = null;
  private disposed = false;

  private phase: SyncConnectionPhase = "initializing";
  private connectedDevices: DeviceInfo[] = [];
  private knownDevices: DeviceInfo[] = [];
  private lastSyncAt: number | null = null;
  private lastConflictCount = 0;
  private lastError: string | null = null;
  private lastActionSummary: string | null = null;
  private snapshot: ClientSyncStatusSnapshot;

  constructor(client: PluginClientContext) {
    this.client = client;
    this.storage = createSyncStorageAdapter();
    this.bridge = new PluginSettingsQueryBridge({
      onLocalSave: (key) => this.queuePush([key]),
      onBridgeStatusChange: () => this.emit(),
    });
    this.sessionInputs = new SessionInputSyncManager({
      client,
      storage: this.storage,
      onActivity: (summary) => {
        this.lastSyncAt = Date.now();
        this.lastActionSummary = summary;
      },
      onStateChange: () => this.emit(),
    });
    this.snapshot = this.buildSnapshot();
  }

  private hasAnyLiveSyncEnabled(): boolean {
    return (
      this.settings.syncSessionInputs ||
      this.settings.syncHostPluginSettings ||
      this.settings.syncDevicePluginSettings
    );
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  subscribeToast = (listener: (toast: ControllerToastMessage) => void): (() => void) => {
    this.toastListeners.add(listener);
    return () => {
      this.toastListeners.delete(listener);
    };
  };

  private notifyToast(message: string, variant: ControllerToastMessage["variant"] = "info"): void {
    // Only invoke one mounted listener so multiple open agent tabs never show duplicate toasts.
    const listener = this.toastListeners.values().next().value;
    if (!listener) return;
    try {
      listener({ message, variant });
    } catch {
      // Ignore toast listener errors.
    }
  }

  getSnapshot = (): ClientSyncStatusSnapshot => {
    return this.snapshot;
  };

  private emit(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  private buildSnapshot(): ClientSyncStatusSnapshot {
    return {
      phase: this.phase,
      clientId: this.clientId,
      deviceName: this.deviceName,
      platform: this.platform,
      isHostClient: this.isHostClient,
      serverId: this.serverId,
      hostHostname: this.hostHostname,
      serverRev: this.serverRev,
      draftRev: this.sessionInputs.getDraftRev(),
      hostPluginSettingsRev: this.hostPluginSettingsRev,
      syncSettings: this.settings,
      storageBackend: this.storage.backend,
      liveBridgeReady: this.bridge.hasAppQueryClient,
      composerHookReady: this.sessionInputs.isComposerHookActive,
      liveComposerCount: this.sessionInputs.liveComposerCount,
      syncedKeyCount: Object.keys(this.lastSyncedHashes).length,
      connectedDevices: this.connectedDevices,
      knownDevices: this.knownDevices,
      lastSyncAt: this.lastSyncAt,
      lastConflictCount: this.lastConflictCount,
      lastError: this.lastError,
      lastActionSummary: this.lastActionSummary,
    };
  }

  registerComposerWorkspace(agentId: string, workspaceId: string): void {
    this.sessionInputs.registerComposerWorkspace(agentId, workspaceId);
  }

  applySynclySettings(next: SynclySettings): void {
    const prev = this.settings;
    if (
      prev.syncSessionInputs === next.syncSessionInputs &&
      prev.syncHostPluginSettings === next.syncHostPluginSettings &&
      prev.syncDevicePluginSettings === next.syncDevicePluginSettings
    ) {
      return;
    }

    this.settings = next;
    this.sessionInputs.setEnabled(next.syncSessionInputs);

    if (!this.hasAnyLiveSyncEnabled()) {
      this.phase = "disabled";
      this.lastActionSummary = "All live sync toggles paused";
      this.emit();
      return;
    }

    const turnedOnDevice = !prev.syncDevicePluginSettings && next.syncDevicePluginSettings;
    const turnedOnHost = !prev.syncHostPluginSettings && next.syncHostPluginSettings;
    const turnedOnInputs = !prev.syncSessionInputs && next.syncSessionInputs;

    if (this.phase === "disabled" || turnedOnDevice || turnedOnInputs) {
      void this.reconcileWithHost("Sync settings updated");
    } else if (turnedOnHost) {
      void this.bridge.invalidateHostPluginSettings();
      this.lastActionSummary = "Host-scoped plugin settings sync enabled";
      this.emit();
    } else {
      this.emit();
    }
  }

  start(): () => void {
    this.bridgeCleanup = this.bridge.start();
    this.hostRegistryCleanup = registerSynclyHostInstance({
      instanceId: this.hostInstanceId,
      client: this.client,
    });

    this.webLifecycleCleanup = subscribeWebLifecycle({
      onOnline: () => {
        if (!this.disposed) this.handleReconnectTrigger("Network back online");
      },
      onOffline: () => {
        if (!this.disposed) {
          this.isConnected = false;
          this.phase = "offline";
          this.lastActionSummary = "Offline · Aligns with host on reconnect";
          this.emit();
        }
      },
      onVisible: () => {
        if (!this.disposed && !this.isConnected) {
          this.handleReconnectTrigger("App resumed");
        }
      },
      onStorage: (key) => {
        if (this.disposed) return;
        if (
          !this.bridge.isApplyingRemote &&
          this.settings.syncDevicePluginSettings &&
          isSyncedPluginSettingKey(key)
        ) {
          this.queuePush([key]);
        }
      },
    });

    if (Platform.OS !== "web" && AppState && typeof AppState.addEventListener === "function") {
      try {
        const sub = AppState.addEventListener("change", (nextState) => {
          if (this.disposed) return;
          if (nextState === "background") {
            this.lastBackgroundAt = Date.now();
            return;
          }
          if (nextState === "active") {
            const wasLongBackground =
              this.lastBackgroundAt !== null && Date.now() - this.lastBackgroundAt > 30_000;
            this.lastBackgroundAt = null;
            // Skip reconciling when returning from quick native pickers (photo/file picker) while still connected.
            if (!this.isConnected || (wasLongBackground && !this.sessionInputs.hasPendingLocalPush())) {
              this.handleReconnectTrigger("App returned to foreground");
            }
          }
        });
        this.appStateCleanup = () => sub.remove();
      } catch {
        // Ignore AppState listener errors.
      }
    }

    void this.bootstrap();

    return () => {
      this.dispose();
    };
  }

  private async bootstrap(): Promise<void> {
    this.clientId = await getOrCreateSyncClientId(this.storage);
    this.phase = "connecting";
    this.emit();

    await this.loadHostSynclySettings();

    // Resolve host identity first so we open the subscription stream ONCE with the exact role.
    try {
      const info = await this.client.rpc(getStatusRpc, {});
      if (this.disposed) return;
      this.serverId = info.serverId;
      this.hostHostname = info.hostHostname;
      this.hostPlatform = info.hostPlatform;
      updateSynclyHostMeta(this.hostInstanceId, {
        serverId: info.serverId,
        hostname: info.hostHostname,
        platform: info.hostPlatform,
      });
      this.connectedDevices = info.connectedDevices;
      this.knownDevices = info.knownDevices;
      this.isHostClient = await this.resolveEffectiveHostRole(this.serverId, this.hostHostname);
      if (this.isHostClient && this.hostHostname && isRawIpName(this.deviceName)) {
        this.deviceName = this.hostHostname;
      }
    } catch (err) {
      if (this.disposed) return;
      this.handleDisconnected(err instanceof Error ? err.message : String(err));
      return;
    }

    this.sessionInputs.configure({
      serverId: this.serverId,
      clientId: this.clientId,
      deviceName: this.deviceName,
      isHostClient: this.isHostClient,
    });
    this.sessionInputs.setEnabled(this.settings.syncSessionInputs);

    this.openStream();
    void this.reportOwnDeviceSnapshot();

    if (!this.hasAnyLiveSyncEnabled()) {
      this.phase = "disabled";
      this.lastActionSummary = "All live sync toggles paused";
      this.emit();
    } else {
      await this.reconcileWithHost("Initial connect");
    }

    this.ensureFallbackScanner();
  }

  private ensureFallbackScanner(): void {
    if (this.scanTimer) return;
    this.scanTimer = setInterval(() => {
      if (
        this.disposed ||
        !this.settings.syncDevicePluginSettings ||
        !this.isConnected ||
        this.bridge.isApplyingRemote ||
        this.phase === "awaiting_host"
      ) {
        return;
      }
      void this.scanStorageForChanges().catch(() => {});
    }, FALLBACK_SCAN_INTERVAL_MS);
  }

  private async loadHostSynclySettings(): Promise<void> {
    try {
      const readRes = await this.client.rpc(settingsRpc("syncly").read, {});
      if (readRes.status === "ready") {
        const parsed = synclySettingsSchema.safeParse(readRes.values);
        if (parsed.success) {
          this.settings = parsed.data;
        }
      }
    } catch {
      // Keep defaults until host responds.
    }
  }

  private async resolveEffectiveHostRole(
    serverId: string,
    hostHostname?: string,
  ): Promise<boolean> {
    if (Platform.OS === "web") {
      return isWebHostClientForServer(serverId, hostHostname);
    }
    // On Android (e.g. Paseolly running Paseo daemon locally on 127.0.0.1:6767), check
    // Paseo's persisted daemon registry so the local phone app acts as the host client.
    if (Platform.OS === "android" && this.hostPlatform === "android") {
      try {
        const raw = await this.storage.getItem("@paseo:daemon-registry");
        const localMatch = isRegistryEntryLocalhost(raw, serverId);
        if (localMatch !== null) return localMatch;
      } catch {
        // Fall through to android-on-android default.
      }
      return true;
    }
    return false;
  }

  private openStream(): void {
    if (this.disposed) return;
    if (this.streamUnsub) {
      this.streamUnsub();
      this.streamUnsub = null;
    }

    try {
      const handle = this.client.subscribe(
        syncStreamSub,
        {
          clientId: this.clientId,
          deviceName: this.deviceName,
          platform: this.platform,
          isHostClient: this.isHostClient,
        },
        (event) => {
          void this.handleStreamEvent(event);
        },
        {
          onClosed: (info) => {
            if (this.disposed) return;
            this.handleDisconnected(info?.error?.message || "Connection closed");
          },
        },
      );
      this.streamUnsub = handle;
      void handle.ready.catch((err: unknown) => {
        if (this.disposed) return;
        this.handleDisconnected(err instanceof Error ? err.message : String(err));
      });
    } catch (err) {
      this.handleDisconnected(err instanceof Error ? err.message : String(err));
    }
  }

  private handleDisconnected(reason: string): void {
    this.isConnected = false;
    this.phase = "offline";
    this.lastError = reason;
    this.lastActionSummary = "Disconnected · Aligns with host on reconnect";
    this.emit();
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    const delay = Math.min(
      RECONNECT_MAX_DELAY_MS,
      RECONNECT_BASE_DELAY_MS * Math.pow(1.6, Math.min(this.reconnectAttempt, 6)),
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed) return;
      void this.reconnectNow("Reconnected");
    }, delay);
  }

  private handleReconnectTrigger(reason: string): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    void this.reconnectNow(reason);
  }

  private async reconnectNow(reason: string): Promise<void> {
    if (this.disposed) return;
    if (!this.serverId) {
      await this.bootstrap();
      return;
    }
    if (!this.isConnected) {
      this.openStream();
    }
    await this.reconcileWithHost(reason);
    this.ensureFallbackScanner();
  }

  private async readLocalPluginSettings(): Promise<{
    values: Record<string, string | null>;
    hashes: Record<string, string>;
  }> {
    const keys = await listDevicePluginSettingKeys(this.storage);
    const rawMap = await this.storage.multiGet(keys);
    const values: Record<string, string | null> = {};
    const hashes: Record<string, string> = {};

    for (const key of keys) {
      const raw = rawMap[key] ?? null;
      if (raw === null || !isValidDevicePluginSettingPayload(raw)) continue;
      values[key] = raw;
      hashes[key] = hashSettingValue(raw);
    }

    return { values, hashes };
  }

  async reconcileWithHost(reason: string): Promise<void> {
    if (this.disposed) return;
    if (!this.hasAnyLiveSyncEnabled()) {
      this.phase = "disabled";
      this.lastActionSummary = "All live sync toggles paused";
      this.emit();
      return;
    }
    if (this.handshakeInFlight) {
      this.queuedReconcileReason = reason;
      return await this.handshakeInFlight;
    }

    const run = (async () => {
      this.phase = "syncing";
      this.lastError = null;
      this.emit();

      try {
        if (!this.serverId) {
          const info = await this.client.rpc(getStatusRpc, {});
          this.serverId = info.serverId;
          this.hostHostname = info.hostHostname;
          this.hostPlatform = info.hostPlatform;
        }

        const resolvedRole = await this.resolveEffectiveHostRole(this.serverId, this.hostHostname);
        if (resolvedRole !== this.isHostClient) {
          this.isHostClient = resolvedRole;
          this.openStream();
        }

        this.sessionInputs.configure({
          serverId: this.serverId,
          clientId: this.clientId,
          deviceName: this.deviceName,
          isHostClient: this.isHostClient,
        });

        let summary = `${reason} · Connected`;

        if (this.settings.syncDevicePluginSettings) {
          const wm = await readSyncWatermark(this.storage, this.serverId);
          if (wm && this.serverRev === 0) {
            this.serverRev = wm.serverRev;
            this.lastSyncedHashes = { ...wm.hashes };
          }

          const local = await this.readLocalPluginSettings();
          const locallyModifiedKeys: string[] = [];
          if (this.isHostClient && wm) {
            const all = new Set([...Object.keys(local.hashes), ...Object.keys(wm.hashes)]);
            for (const k of all) {
              if ((local.hashes[k] ?? "null") !== (wm.hashes[k] ?? "null")) {
                locallyModifiedKeys.push(k);
              }
            }
          }

          const allowSeed =
            this.isHostClient ||
            (this.hostPlatform === "android" || this.hostPlatform === "linux");
          const res = await this.client.rpc(handshakeRpc, {
            clientId: this.clientId,
            deviceName: this.deviceName,
            platform: this.platform,
            isHostClient: this.isHostClient,
            lastSyncedServerRev: wm?.serverRev ?? 0,
            localHashes: local.hashes,
            ...(allowSeed
              ? {
                  locallyModifiedKeys,
                  hostSeedValues: local.values,
                }
              : {}),
          });

          if (this.disposed) return;

          this.serverId = res.serverId;
          this.hostHostname = res.hostHostname;
          updateSynclyHostMeta(this.hostInstanceId, {
            serverId: res.serverId,
            hostname: res.hostHostname,
            platform: res.hostPlatform,
          });
          this.connectedDevices = res.connectedDevices;
          this.lastConflictCount = res.conflictCount;

          if (res.mode === "awaiting_host_seed") {
            this.isConnected = true;
            if (this.settings.syncSessionInputs) {
              await this.sessionInputs.reconcile();
            }
            this.phase = "awaiting_host";
            this.lastActionSummary = "Connected — waiting for host desktop to seed plugin settings";
            this.emit();
            return;
          }

          if (
            this.settings.syncHostPluginSettings &&
            res.hostPluginSettingsRev !== this.hostPluginSettingsRev
          ) {
            this.hostPluginSettingsRev = res.hostPluginSettingsRev;
            await this.bridge.invalidateHostPluginSettings();
          }

          // Update baseline hashes BEFORE applying locally so refetches cannot echo back.
          const nextHashes: Record<string, string> = { ...local.hashes };
          for (const [k, entry] of Object.entries(res.settingsToApply)) {
            if (entry.value === null) delete nextHashes[k];
            else nextHashes[k] = entry.hash;
          }
          this.serverRev = res.serverRev;
          this.lastSyncedHashes = nextHashes;

          await this.applyIncomingEntries(res.settingsToApply);

          // If this is the host client and local edits won during reconnect, push them now.
          if (this.isHostClient && res.hostShouldPushKeys.length > 0) {
            const patch: Record<string, string | null> = {};
            for (const k of res.hostShouldPushKeys) {
              patch[k] = local.values[k] ?? null;
            }
            const pushed = await this.client.rpc(pushRpc, {
              clientId: this.clientId,
              deviceName: this.deviceName,
              isHostClient: true,
              baseServerRev: this.serverRev,
              settings: patch,
            });
            this.serverRev = pushed.serverRev;
            for (const k of res.hostShouldPushKeys) {
              const v = patch[k] ?? null;
              if (v === null) delete this.lastSyncedHashes[k];
              else this.lastSyncedHashes[k] = hashSettingValue(v);
            }
          }

          await this.persistWatermark();
          summary =
            res.mode === "seeded_from_host"
              ? "Seeded host plugin settings"
              : res.conflictCount > 0
                ? `${reason} · Aligned ${res.conflictCount} setting${res.conflictCount === 1 ? "" : "s"} with host`
                : `${reason} · In sync (rev ${this.serverRev})`;
        } else if (this.settings.syncHostPluginSettings) {
          await this.bridge.invalidateHostPluginSettings();
        }

        if (this.settings.syncSessionInputs) {
          await this.sessionInputs.reconcile();
        }

        this.isConnected = true;
        this.reconnectAttempt = 0;
        this.phase = "connected";
        this.lastSyncAt = Date.now();
        this.lastError = null;
        this.lastActionSummary = summary;
        this.emit();
        void this.reportOwnDeviceSnapshot();
      } catch (err) {
        if (this.disposed) return;
        this.handleDisconnected(err instanceof Error ? err.message : String(err));
      }
    })();

    this.handshakeInFlight = run;
    try {
      await run;
    } finally {
      this.handshakeInFlight = null;
      const queued = this.queuedReconcileReason;
      this.queuedReconcileReason = null;
      if (queued && !this.disposed && this.hasAnyLiveSyncEnabled()) {
        void this.reconcileWithHost(queued);
      }
    }
  }

  private async handleStreamEvent(event: SyncStreamEvent): Promise<void> {
    if (this.disposed) return;

    if (event.kind === "ping") {
      if (!this.isConnected && this.hasAnyLiveSyncEnabled()) {
        void this.reconcileWithHost("Stream reconnected");
      }
      return;
    }

    if (event.kind === "devices") {
      if (event.connectedDevices) {
        this.connectedDevices = event.connectedDevices;
      }
      if (event.knownDevices) {
        this.knownDevices = event.knownDevices;
      }
      this.emit();
      return;
    }

    // Manual device-settings copy & snapshot requests work regardless of origin or live sync toggle.
    if (event.kind === "request_device_snapshot") {
      void this.reportOwnDeviceSnapshot();
      return;
    }

    if (event.kind === "apply_device_settings") {
      if (event.deviceTransfer) {
        await this.applyIncomingDeviceTransfer(event.deviceTransfer);
      }
      return;
    }

    if (event.kind === "host_plugin_settings") {
      if (typeof event.hostPluginSettingsRev === "number") {
        this.hostPluginSettingsRev = event.hostPluginSettingsRev;
      }
      const prevSettings = this.settings;
      await this.loadHostSynclySettings();
      if (
        prevSettings.syncSessionInputs !== this.settings.syncSessionInputs ||
        prevSettings.syncHostPluginSettings !== this.settings.syncHostPluginSettings ||
        prevSettings.syncDevicePluginSettings !== this.settings.syncDevicePluginSettings
      ) {
        const loaded = this.settings;
        this.settings = prevSettings;
        this.applySynclySettings(loaded);
      }
      if (event.reason === "syncly_settings" || !this.settings.syncHostPluginSettings) {
        return;
      }
      await this.bridge.invalidateHostPluginSettings();
      this.lastSyncAt = Date.now();
      this.lastActionSummary = "Refreshed host plugin settings";
      this.emit();
      return;
    }

    if (event.originClientId && event.originClientId === this.clientId) {
      return;
    }

    if (event.kind === "draft_patch" || event.kind === "draft_reset") {
      if (!this.settings.syncSessionInputs) return;
      if (event.draftEntries) {
        await this.sessionInputs.applyRemoteDraftEntries(
          event.draftEntries,
          event.originDeviceName,
          event.kind === "draft_reset",
        );
      }
      return;
    }

    if (!this.settings.syncDevicePluginSettings) return;

    if (this.phase === "awaiting_host" && event.kind === "full_reset") {
      await this.reconcileWithHost("Host initialized");
      return;
    }

    const incoming = event.settings ?? {};
    const keys = Object.keys(incoming);
    if (keys.length > 0) {
      for (const [k, entry] of Object.entries(incoming)) {
        if (entry.value === null) delete this.lastSyncedHashes[k];
        else this.lastSyncedHashes[k] = entry.hash;
      }
      await this.applyIncomingEntries(incoming);
    }

    if (event.serverRev > this.serverRev) {
      this.serverRev = event.serverRev;
    }
    await this.persistWatermark();

    this.isConnected = true;
    this.phase = "connected";
    this.lastSyncAt = Date.now();
    if (keys.length > 0) {
      this.lastActionSummary =
        event.kind === "full_reset"
          ? `Applied host snapshot (${keys.map(shortKeyLabel).join(", ")})`
          : `Synced ${keys.map(shortKeyLabel).join(", ")}`;
    }
    this.emit();
  }

  private async applyIncomingEntries(entries: Record<string, SyncEntry>): Promise<void> {
    const pairs = Object.entries(entries).filter(([k]) => isSyncedPluginSettingKey(k));
    if (pairs.length === 0) return;

    await this.bridge.runRemoteWrite(async () => {
      for (const [key, entry] of pairs) {
        if (entry.value === null) {
          await this.storage.removeItem(key);
        } else {
          await this.storage.setItem(key, entry.value);
        }
        await this.bridge.invalidateDevicePluginSetting(key);
      }
    });
  }

  private queuePush(keys: readonly string[]): void {
    if (
      this.disposed ||
      !this.settings.syncDevicePluginSettings ||
      !this.isConnected ||
      this.phase === "awaiting_host" ||
      this.bridge.isApplyingRemote
    ) {
      return;
    }
    let added = false;
    for (const k of keys) {
      if (isSyncedPluginSettingKey(k)) {
        this.pendingPushKeys.add(k);
        added = true;
      }
    }
    if (!added) return;
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      void this.flushPendingPush();
    }, PUSH_DEBOUNCE_MS);
  }

  private async scanStorageForChanges(): Promise<void> {
    if (this.pushInFlight || this.handshakeInFlight || !this.serverId) return;
    const local = await this.readLocalPluginSettings();
    const changed: string[] = [];
    const allKeys = new Set([
      ...Object.keys(local.hashes),
      ...Object.keys(this.lastSyncedHashes),
    ]);
    for (const k of allKeys) {
      if ((local.hashes[k] ?? "null") !== (this.lastSyncedHashes[k] ?? "null")) {
        changed.push(k);
      }
    }
    if (changed.length > 0) {
      this.queuePush(changed);
    }
  }

  private async flushPendingPush(): Promise<void> {
    if (
      this.disposed ||
      this.pushInFlight ||
      this.handshakeInFlight ||
      !this.isConnected ||
      !this.settings.syncDevicePluginSettings ||
      this.phase === "awaiting_host"
    ) {
      return;
    }

    const keys = Array.from(this.pendingPushKeys);
    this.pendingPushKeys.clear();
    if (keys.length === 0) return;

    this.pushInFlight = true;
    try {
      const rawMap = await this.storage.multiGet(keys);
      const payload: Record<string, string | null> = {};

      for (const key of keys) {
        const raw = rawMap[key] ?? null;
        if (raw !== null && !isValidDevicePluginSettingPayload(raw)) continue;
        const nextHash = hashSettingValue(raw);
        if ((this.lastSyncedHashes[key] ?? "null") === nextHash) continue;
        payload[key] = raw;
      }

      const payloadKeys = Object.keys(payload);
      if (payloadKeys.length === 0) return;

      const res = await this.client.rpc(pushRpc, {
        clientId: this.clientId,
        deviceName: this.deviceName,
        isHostClient: this.isHostClient,
        baseServerRev: this.serverRev,
        settings: payload,
      });

      this.serverRev = res.serverRev;
      for (const k of res.acceptedKeys) {
        const v = payload[k] ?? null;
        if (v === null) delete this.lastSyncedHashes[k];
        else this.lastSyncedHashes[k] = hashSettingValue(v);
      }

      const rejectedKeys = Object.keys(res.rejectedSettings);
      if (rejectedKeys.length > 0) {
        for (const [k, entry] of Object.entries(res.rejectedSettings)) {
          if (entry.value === null) delete this.lastSyncedHashes[k];
          else this.lastSyncedHashes[k] = entry.hash;
        }
        await this.applyIncomingEntries(res.rejectedSettings);
        this.lastConflictCount = rejectedKeys.length;
        this.lastActionSummary = `Aligned ${rejectedKeys.map(shortKeyLabel).join(", ")} with newer state`;
      } else if (res.acceptedKeys.length > 0) {
        this.lastActionSummary = `Pushed ${res.acceptedKeys.map(shortKeyLabel).join(", ")} (rev ${this.serverRev})`;
      }

      await this.persistWatermark();
      this.lastSyncAt = Date.now();
      this.lastError = null;
      this.emit();
    } catch (err) {
      if (!this.disposed) {
        this.handleDisconnected(err instanceof Error ? err.message : String(err));
      }
    } finally {
      this.pushInFlight = false;
      if (!this.disposed && this.isConnected && this.pendingPushKeys.size > 0) {
        this.pushTimer = setTimeout(() => {
          this.pushTimer = null;
          void this.flushPendingPush();
        }, PUSH_DEBOUNCE_MS);
      }
    }
  }

  async syncFromHostNow(): Promise<void> {
    if (this.disposed) return;
    this.phase = "syncing";
    this.emit();
    try {
      const full = await this.client.rpc(pullFullRpc, { clientId: this.clientId });
      this.serverId = full.serverId;
      this.serverRev = full.serverRev;
      this.hostPluginSettingsRev = full.hostPluginSettingsRev;

      // Also clear any local plugin-device-settings keys absent from host.
      const localKeys = await listDevicePluginSettingKeys(this.storage);
      const mergedToApply: Record<string, SyncEntry> = { ...full.settings };
      for (const localKey of localKeys) {
        if (!(localKey in mergedToApply)) {
          mergedToApply[localKey] = {
            value: null,
            hash: "null",
            rev: full.serverRev,
            updatedAt: Date.now(),
            updatedBy: "host",
          };
        }
      }

      const nextHashes: Record<string, string> = {};
      for (const [k, entry] of Object.entries(full.settings)) {
        if (entry.value !== null) nextHashes[k] = entry.hash;
      }
      this.lastSyncedHashes = nextHashes;

      await this.applyIncomingEntries(mergedToApply);
      await this.bridge.invalidateHostPluginSettings();
      await this.persistWatermark();

      this.isConnected = true;
      this.phase = "connected";
      this.lastSyncAt = Date.now();
      this.lastError = null;
      this.lastActionSummary = `Pulled host plugin settings (rev ${this.serverRev})`;
      this.emit();
    } catch (err) {
      this.phase = "error";
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emit();
    }
  }

  async pushDeviceAsHostNow(): Promise<void> {
    if (this.disposed) return;
    this.phase = "syncing";
    this.emit();
    try {
      if (!this.serverId) {
        const info = await this.client.rpc(getStatusRpc, {});
        this.serverId = info.serverId;
        this.hostHostname = info.hostHostname;
      }
      const local = await this.readLocalPluginSettings();
      const res = await this.client.rpc(pushRpc, {
        clientId: this.clientId,
        deviceName: this.deviceName,
        isHostClient: true,
        baseServerRev: this.serverRev,
        forceHostOverwrite: true,
        settings: local.values,
      });

      this.serverRev = res.serverRev;
      this.lastSyncedHashes = { ...local.hashes };
      await this.persistWatermark();

      this.isConnected = true;
      this.phase = "connected";
      this.lastSyncAt = Date.now();
      this.lastError = null;
      this.lastActionSummary = `Pushed plugin settings to all devices (rev ${this.serverRev})`;
      this.emit();
    } catch (err) {
      this.phase = "error";
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emit();
    }
  }

  async reportOwnDeviceSnapshot(): Promise<void> {
    if (this.disposed || !this.clientId) return;
    try {
      const keys = await listDeviceSettingsKeys(this.storage);
      const rawMap = await this.storage.multiGet(keys);
      const snapshot = buildDeviceSettingsSnapshot(rawMap);
      const res = await this.client.rpc(reportDeviceSnapshotRpc, {
        clientId: this.clientId,
        deviceName: this.deviceName,
        platform: this.platform,
        isHostClient: this.isHostClient,
        snapshot,
      });
      if (this.disposed) return;
      this.knownDevices = res.knownDevices;
      this.connectedDevices = res.knownDevices.filter((d) => d.online);
      this.emit();
    } catch {
      // Snapshot upload retries on next connect or manual refresh.
    }
  }

  async refreshAllDeviceSnapshots(): Promise<void> {
    if (this.disposed || !this.clientId) return;
    await this.reportOwnDeviceSnapshot();
    try {
      const res = await this.client.rpc(requestDeviceSnapshotsRpc, {
        requesterClientId: this.clientId,
      });
      if (this.disposed) return;
      this.knownDevices = res.knownDevices;
      this.connectedDevices = res.knownDevices.filter((d) => d.online);
      this.emit();
    } catch {
      // Keep current known device list on transient failure.
    }
  }

  async copyDeviceSettings(input: {
    sourceClientId: string;
    targetClientIds: string[];
    sections: DeviceSettingsSectionId[];
  }): Promise<RpcOutput<typeof copyDeviceSettingsRpc>> {
    if (!this.clientId) {
      throw new Error("Syncly is still initializing. Try again in a moment.");
    }
    if (input.sourceClientId === this.clientId) {
      await this.reportOwnDeviceSnapshot();
    }
    const res = await this.client.rpc(copyDeviceSettingsRpc, {
      requestedByClientId: this.clientId,
      sourceClientId: input.sourceClientId,
      targetClientIds: input.targetClientIds,
      sections: input.sections,
    });
    if (!this.disposed) {
      this.knownDevices = res.knownDevices;
      this.connectedDevices = res.knownDevices.filter((d) => d.online);
      this.lastActionSummary = `Copied ${formatSectionLabels(res.sections)} from ${res.sourceDeviceName}`;
      this.emit();
    }
    return res;
  }

  private async applyIncomingDeviceTransfer(transfer: DeviceSettingsTransfer): Promise<void> {
    if (this.disposed || this.applyingDeviceTransfer) return;
    if (this.lastAppliedTransferId === transfer.transferId) {
      await this.client
        .rpc(ackDeviceTransferRpc, {
          clientId: this.clientId,
          transferId: transfer.transferId,
        })
        .catch(() => {});
      return;
    }

    this.applyingDeviceTransfer = true;
    try {
      const keys = await listDeviceSettingsKeys(this.storage);
      const currentRaw = await this.storage.multiGet(keys);
      const updates = computeDeviceSettingsUpdates(currentRaw, transfer.snapshot, transfer.sections);
      const changedKeys = Object.keys(updates);

      for (const [key, value] of Object.entries(updates)) {
        if (value === null) {
          await this.storage.removeItem(key);
        } else {
          await this.storage.setItem(key, value);
        }
      }

      await this.bridge.invalidateDeviceSettingsKeys(changedKeys);
      this.lastAppliedTransferId = transfer.transferId;

      await this.client
        .rpc(ackDeviceTransferRpc, {
          clientId: this.clientId,
          transferId: transfer.transferId,
        })
        .catch(() => {});

      const summary = `Applied ${formatSectionLabels(transfer.sections)} from ${transfer.sourceDeviceName}`;
      this.lastActionSummary = summary;
      this.lastSyncAt = Date.now();
      this.emit();
      this.notifyToast(summary, "success");

      // Report updated snapshot so subsequent copies from this device reflect the pasted settings.
      void this.reportOwnDeviceSnapshot();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = `Failed to apply device settings: ${msg}`;
      this.emit();
      this.notifyToast(this.lastError, "error");
    } finally {
      this.applyingDeviceTransfer = false;
    }
  }

  private async persistWatermark(): Promise<void> {
    if (!this.serverId) return;
    await writeSyncWatermark(this.storage, this.serverId, {
      serverRev: this.serverRev,
      hashes: this.lastSyncedHashes,
      updatedAt: Date.now(),
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    if (this.scanTimer) {
      clearInterval(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.streamUnsub?.();
    this.streamUnsub = null;
    this.sessionInputs.dispose();
    this.webLifecycleCleanup?.();
    this.webLifecycleCleanup = null;
    this.appStateCleanup?.();
    this.appStateCleanup = null;
    this.hostRegistryCleanup?.();
    this.hostRegistryCleanup = null;
    this.bridgeCleanup?.();
    this.bridgeCleanup = null;
  }
}
