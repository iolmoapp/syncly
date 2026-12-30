import { execFileSync } from "node:child_process";
import { readFileSync, watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  DeviceInfo,
  DevicePlatform,
  DeviceSettingsTransfer,
  SyncLogEvent,
  SyncStreamEvent,
  SyncedDraftEntry,
} from "../shared/contracts.ts";
import type { DeviceSettingsSnapshot } from "../shared/device-settings.ts";
import {
  EMPTY_DRAFT_HASH,
  type SyncedDraftRecord,
  extractImageAttachments,
  hashDraftRecord,
  isDraftEmpty,
  isServerDraftKey,
  sanitizeBlobId,
} from "../shared/session-inputs.ts";
import { createEmptySyncState, type SyncStateSnapshot } from "../shared/sync-engine.ts";

const MAX_EVENTS = 30;
const MAX_KNOWN_DEVICES = 50;
const MAX_BLOB_BYTES = 25 * 1024 * 1024;
const FINALIZED_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const ORPHAN_BLOB_GRACE_MS = 30 * 60 * 1000;
const CLEARED_ECHO_GUARD_MS = 10_000;

interface PersistedDraftsFile {
  schemaVersion: 2;
  draftRev: number;
  draftEntries: Record<string, SyncedDraftEntry>;
  savedAt: number;
}

interface PersistedBlobMeta {
  blobId: string;
  mimeType: string;
  fileName: string | null;
  byteSize: number;
  savedAt: number;
}

export interface SynclyStoreOptions {
  shouldBroadcastHostPluginSettings?: () => Promise<boolean>;
}

interface PersistedStateFile {
  schemaVersion: 2;
  serverRev: number;
  settings: SyncStateSnapshot["settings"];
  savedAt: number;
}

export interface KnownDeviceRecord {
  clientId: string;
  deviceName: string;
  platform: DevicePlatform;
  isHostClient: boolean;
  connectedAt: number;
  lastSeenAt: number;
}

interface PersistedDeviceSettingsFile {
  schemaVersion: 1;
  knownDevices: Record<string, KnownDeviceRecord>;
  deviceSnapshots: Record<string, DeviceSettingsSnapshot>;
  pendingTransfers: Record<string, DeviceSettingsTransfer>;
  savedAt: number;
}

interface SubscriberEntry {
  clientId: string;
  deviceName: string;
  platform: DevicePlatform;
  isHostClient: boolean;
  connectedAt: number;
  lastSeenAt: number;
  emit: (event: SyncStreamEvent) => void;
}

export function resolvePaseoHome(): string {
  const envHome = process.env.PASEO_HOME?.trim();
  if (envHome) return envHome;
  return path.join(os.homedir(), ".paseo");
}

function isRawIpAddress(value: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) || value.includes(":");
}

function resolveFriendlyHostname(paseoHome: string = resolvePaseoHome()): string {
  try {
    const custom = readFileSync(path.join(paseoHome, "host-name.txt"), "utf8").trim();
    if (custom) return custom;
  } catch {
    // No custom host-name.txt; fall back to env / OS hostname.
  }
  const envName = process.env.PASEO_HOST_NAME?.trim();
  if (envName) return envName;
  const raw = os.hostname().trim().replace(/\.local$/i, "");
  if (process.platform === "darwin" && (!raw || isRawIpAddress(raw))) {
    try {
      const macName = execFileSync("scutil", ["--get", "ComputerName"], {
        encoding: "utf8",
        timeout: 1_000,
      }).trim();
      if (macName) return macName;
    } catch {
      // Fall back to os.hostname().
    }
  }
  return raw || "Paseo Host";
}

export class SynclyStore {
  private readonly paseoHome: string;
  private readonly dataDir: string;
  private readonly statePath: string;
  private readonly deviceSettingsPath: string;
  private readonly draftsPath: string;
  private readonly blobsDir: string;
  private readonly hostPluginSettingsDir: string;
  private readonly hostPlatform: string = process.platform;
  private readonly hostHostname: string;
  private readonly shouldBroadcastHostPluginSettings: () => Promise<boolean>;

  private serverId = "local-host";
  private state: SyncStateSnapshot = createEmptySyncState();
  private draftRev = 0;
  private draftEntries: Record<string, SyncedDraftEntry> = {};
  private hostPluginSettingsRev = 1;
  private hostPluginSettingsFingerprint = "";
  private synclySettingsFingerprint = "";
  private hostPluginSettingsFiles: string[] = [];

  private initialized: Promise<void> | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private writeDirty = false;
  private writeTimer: ReturnType<typeof setTimeout> | null = null;
  private devicePersistChain: Promise<void> = Promise.resolve();
  private deviceWriteDirty = false;
  private deviceWriteTimer: ReturnType<typeof setTimeout> | null = null;
  private draftPersistChain: Promise<void> = Promise.resolve();
  private draftWriteDirty = false;
  private draftWriteTimer: ReturnType<typeof setTimeout> | null = null;
  private pluginSettingsWatcher: FSWatcher | null = null;
  private pluginSettingsDebounce: ReturnType<typeof setTimeout> | null = null;
  private pluginSettingsPollTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  private readonly subscribers = new Map<string, SubscriberEntry>();
  private readonly knownDevices = new Map<string, KnownDeviceRecord>();
  private readonly deviceSnapshots = new Map<string, DeviceSettingsSnapshot>();
  private readonly pendingTransfers = new Map<string, DeviceSettingsTransfer>();
  private readonly snapshotWaiters = new Map<string, Set<() => void>>();
  private readonly clearedDraftGuards = new Map<string, { clearedHash: string; until: number }>();
  private readonly recentEvents: SyncLogEvent[] = [];
  private eventSeq = 0;

  constructor(paseoHome: string = resolvePaseoHome(), options: SynclyStoreOptions = {}) {
    this.paseoHome = paseoHome;
    this.hostHostname = resolveFriendlyHostname(paseoHome);
    this.dataDir = path.join(paseoHome, "plugin-data", "syncly");
    this.statePath = path.join(this.dataDir, "state.json");
    this.deviceSettingsPath = path.join(this.dataDir, "device-settings.json");
    this.draftsPath = path.join(this.dataDir, "drafts.json");
    this.blobsDir = path.join(this.dataDir, "blobs");
    this.hostPluginSettingsDir = path.join(paseoHome, "plugin-settings");
    this.shouldBroadcastHostPluginSettings =
      options.shouldBroadcastHostPluginSettings ?? (async () => true);
  }

  async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      this.initialized = this.init();
    }
    await this.initialized;
  }

  private async init(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });

    try {
      const rawServerId = (await readFile(path.join(this.paseoHome, "server-id"), "utf8")).trim();
      if (rawServerId) this.serverId = rawServerId;
    } catch {
      // Keep fallback serverId.
    }

    try {
      const raw = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedStateFile>;
      if (
        parsed &&
        parsed.schemaVersion === 2 &&
        typeof parsed.serverRev === "number" &&
        parsed.settings &&
        typeof parsed.settings === "object"
      ) {
        this.state = {
          serverRev: parsed.serverRev,
          settings: parsed.settings,
        };
      }
    } catch {
      this.state = createEmptySyncState();
    }

    try {
      const rawDevices = await readFile(this.deviceSettingsPath, "utf8");
      const parsed = JSON.parse(rawDevices) as Partial<PersistedDeviceSettingsFile>;
      if (parsed && parsed.schemaVersion === 1) {
        if (parsed.knownDevices && typeof parsed.knownDevices === "object") {
          for (const [id, rec] of Object.entries(parsed.knownDevices)) {
            if (rec && typeof rec.clientId === "string" && typeof rec.deviceName === "string") {
              this.knownDevices.set(id, rec);
            }
          }
        }
        if (parsed.deviceSnapshots && typeof parsed.deviceSnapshots === "object") {
          for (const [id, snap] of Object.entries(parsed.deviceSnapshots)) {
            if (snap && typeof snap.capturedAt === "number" && snap.entries) {
              this.deviceSnapshots.set(id, snap);
            }
          }
        }
        if (parsed.pendingTransfers && typeof parsed.pendingTransfers === "object") {
          for (const [id, transfer] of Object.entries(parsed.pendingTransfers)) {
            if (transfer && typeof transfer.transferId === "string") {
              this.pendingTransfers.set(id, transfer);
            }
          }
        }
      }
    } catch {
      // Device settings file is created on first device snapshot or copy.
    }

    try {
      const rawDrafts = await readFile(this.draftsPath, "utf8");
      const parsed = JSON.parse(rawDrafts) as {
        schemaVersion?: number;
        draftRev?: number;
        draftEntries?: Record<string, SyncedDraftEntry>;
        drafts?: Record<string, SyncedDraftRecord>;
      };
      if (parsed && typeof parsed.draftRev === "number") {
        this.draftRev = parsed.draftRev;
        const filtered: Record<string, SyncedDraftEntry> = {};
        if (parsed.schemaVersion === 2 && parsed.draftEntries) {
          for (const [k, entry] of Object.entries(parsed.draftEntries)) {
            if (isServerDraftKey(k, this.serverId) && entry && entry.record) {
              filtered[k] = entry;
            }
          }
        } else if (parsed.schemaVersion === 1 && parsed.drafts) {
          // Migrate v1 drafts seamlessly to v2 per-key revision entries.
          for (const [k, rec] of Object.entries(parsed.drafts)) {
            if (isServerDraftKey(k, this.serverId) && rec) {
              filtered[k] = {
                rev: Math.max(1, parsed.draftRev),
                record: rec,
                updatedBy: "host",
                updatedAt: rec.updatedAt || Date.now(),
              };
            }
          }
        }
        this.draftEntries = filtered;
      }
    } catch {
      this.draftRev = 0;
      this.draftEntries = {};
    }

    const scanned = await this.scanHostPluginSettings();
    this.hostPluginSettingsFingerprint = scanned.fingerprint;
    this.synclySettingsFingerprint = scanned.synclyFingerprint;
    this.hostPluginSettingsFiles = scanned.files;
    this.startHostPluginSettingsWatch();
  }

  getServerId(): string {
    return this.serverId;
  }

  getPaseoHome(): string {
    return this.paseoHome;
  }

  getHostHostname(): string {
    return this.hostHostname;
  }

  getHostPlatform(): string {
    return this.hostPlatform;
  }

  getState(): SyncStateSnapshot {
    return this.state;
  }

  getDraftRev(): number {
    return this.draftRev;
  }

  getDraftEntries(): Record<string, SyncedDraftEntry> {
    return this.draftEntries;
  }

  getDrafts(): Record<string, SyncedDraftRecord> {
    const out: Record<string, SyncedDraftRecord> = {};
    for (const [k, entry] of Object.entries(this.draftEntries)) {
      out[k] = entry.record;
    }
    return out;
  }

  /**
   * Applies incoming session-input updates with per-key monotonic revision OCC:
   * - Stale out-of-order updates (`baseRev < existing.rev && updatedBy !== clientId`) are rejected
   *   and returned in `rejectedEntries` so lagging devices converge instead of clobbering newer edits.
   * - Consecutive rapid bursts from the same device (`updatedBy === clientId`) always apply smoothly.
   * - Stale echoes matching a recently sent/cleared draft hash are dropped.
   */
  applyDraftUpdates(
    clientId: string,
    incoming: Record<string, { baseRev: number; record: SyncedDraftRecord }>,
    options: { allowSeedWhenEmpty?: boolean; forceAccept?: boolean } = {},
  ): {
    draftRev: number;
    acceptedRevs: Record<string, number>;
    changedEntries: Record<string, SyncedDraftEntry>;
    rejectedEntries: Record<string, SyncedDraftEntry>;
    changed: boolean;
  } {
    const now = Date.now();
    const acceptedRevs: Record<string, number> = {};
    const changedEntries: Record<string, SyncedDraftEntry> = {};
    const rejectedEntries: Record<string, SyncedDraftEntry> = {};
    const nextEntries: Record<string, SyncedDraftEntry> = { ...this.draftEntries };
    let changed = false;

    for (const [key, item] of Object.entries(incoming)) {
      if (!isServerDraftKey(key, this.serverId)) continue;
      const rec = item.record;
      const existing = nextEntries[key];
      const prevHash = hashDraftRecord(existing?.record);
      const nextHash = hashDraftRecord(rec);

      // 1. Suppress stale in-flight echo of a message that was just sent/cleared.
      const guard = this.clearedDraftGuards.get(key);
      if (guard) {
        if (now >= guard.until) {
          this.clearedDraftGuards.delete(key);
        } else if (nextHash !== EMPTY_DRAFT_HASH && nextHash === guard.clearedHash) {
          if (existing) rejectedEntries[key] = existing;
          continue;
        } else if (nextHash !== EMPTY_DRAFT_HASH) {
          this.clearedDraftGuards.delete(key);
        }
      }

      // 2. Reject out-of-order stale updates from a different device that hasn't seen existing.rev yet.
      if (
        !options.forceAccept &&
        existing &&
        item.baseRev < existing.rev &&
        existing.updatedBy !== clientId
      ) {
        if (prevHash === nextHash) {
          acceptedRevs[key] = existing.rev;
        } else {
          rejectedEntries[key] = existing;
        }
        continue;
      }

      if (existing && prevHash === nextHash) {
        acceptedRevs[key] = existing.rev;
        continue;
      }

      const nextEmpty = isDraftEmpty(rec);
      if (nextEmpty && prevHash !== EMPTY_DRAFT_HASH) {
        this.clearedDraftGuards.set(key, {
          clearedHash: prevHash,
          until: now + CLEARED_ECHO_GUARD_MS,
        });
      }

      const nextKeyRev = (existing?.rev ?? 0) + 1;
      const nextRec: SyncedDraftRecord = {
        input: {
          text: nextEmpty ? "" : rec.input.text,
          attachments: nextEmpty ? [] : rec.input.attachments,
          ...(rec.input.cwd && !nextEmpty ? { cwd: rec.input.cwd } : {}),
        },
        lifecycle: nextEmpty ? (rec.lifecycle === "sent" ? "sent" : "abandoned") : "active",
        updatedAt: Math.max(now, rec.updatedAt, (existing?.record.updatedAt ?? 0) + 1),
        version: Math.max(rec.version, (existing?.record.version ?? 0) + 1, 1),
      };
      const entry: SyncedDraftEntry = {
        rev: nextKeyRev,
        record: nextRec,
        updatedBy: clientId,
        updatedAt: now,
      };
      nextEntries[key] = entry;
      changedEntries[key] = entry;
      acceptedRevs[key] = nextKeyRev;
      changed = true;
    }

    // Prune stale finalized drafts older than 24h.
    for (const [key, entry] of Object.entries(nextEntries)) {
      if (entry.record.lifecycle !== "active" && now - entry.updatedAt > FINALIZED_DRAFT_TTL_MS) {
        delete nextEntries[key];
      }
    }

    if (changed || (options.allowSeedWhenEmpty && this.draftRev === 0)) {
      this.draftRev += 1;
      this.draftEntries = nextEntries;
      this.scheduleDraftPersist();
      void this.pruneUnreferencedBlobs().catch(() => {});
    }

    return {
      draftRev: this.draftRev,
      acceptedRevs,
      changedEntries,
      rejectedEntries,
      changed,
    };
  }

  /** Authoritatively clears a session draft when the daemon observes a message turn or new agent creation. */
  markDraftSentByHost(
    draftKey: string,
  ): { draftRev: number; clearedEntry: SyncedDraftEntry } | null {
    if (!isServerDraftKey(draftKey, this.serverId)) return null;
    const now = Date.now();
    const existing = this.draftEntries[draftKey];
    const prevHash = hashDraftRecord(existing?.record);

    if (prevHash !== EMPTY_DRAFT_HASH) {
      this.clearedDraftGuards.set(draftKey, {
        clearedHash: prevHash,
        until: now + CLEARED_ECHO_GUARD_MS,
      });
    }

    const nextKeyRev = (existing?.rev ?? 0) + 1;
    const clearedDraft: SyncedDraftRecord = {
      input: { text: "", attachments: [] },
      lifecycle: "sent",
      updatedAt: Math.max(now, (existing?.record.updatedAt ?? 0) + 1),
      version: Math.max((existing?.record.version ?? 0) + 1, 1),
    };
    const clearedEntry: SyncedDraftEntry = {
      rev: nextKeyRev,
      record: clearedDraft,
      updatedBy: "host-daemon",
      updatedAt: now,
    };

    this.draftEntries = {
      ...this.draftEntries,
      [draftKey]: clearedEntry,
    };
    this.draftRev += 1;
    this.scheduleDraftPersist();
    void this.pruneUnreferencedBlobs().catch(() => {});

    return {
      draftRev: this.draftRev,
      clearedEntry,
    };
  }

  async saveDraftBlob(input: {
    blobId: string;
    mimeType: string;
    fileName?: string | null;
    base64: string;
  }): Promise<{ blobId: string; byteSize: number }> {
    const safeId = sanitizeBlobId(input.blobId);
    if (!safeId) throw new Error("Invalid attachment blob ID.");
    const bytes = Buffer.from(input.base64, "base64");
    if (bytes.byteLength === 0) throw new Error("Attachment blob is empty.");
    if (bytes.byteLength > MAX_BLOB_BYTES) {
      throw new Error("Attachment exceeds 25 MB sync limit.");
    }

    await mkdir(this.blobsDir, { recursive: true });
    const binPath = path.join(this.blobsDir, `${safeId}.bin`);
    const metaPath = path.join(this.blobsDir, `${safeId}.json`);
    const meta: PersistedBlobMeta = {
      blobId: input.blobId,
      mimeType: input.mimeType,
      fileName: input.fileName ?? null,
      byteSize: bytes.byteLength,
      savedAt: Date.now(),
    };

    const tmpBin = `${binPath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpBin, bytes);
    await rename(tmpBin, binPath);

    const tmpMeta = `${metaPath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpMeta, JSON.stringify(meta), "utf8");
    await rename(tmpMeta, metaPath);

    return { blobId: input.blobId, byteSize: bytes.byteLength };
  }

  async readDraftBlob(blobId: string): Promise<{
    found: boolean;
    blobId: string;
    mimeType?: string;
    fileName?: string | null;
    base64?: string;
    byteSize?: number;
  }> {
    const safeId = sanitizeBlobId(blobId);
    if (!safeId) return { found: false, blobId };
    const binPath = path.join(this.blobsDir, `${safeId}.bin`);
    const metaPath = path.join(this.blobsDir, `${safeId}.json`);
    try {
      const [bytes, rawMeta] = await Promise.all([
        readFile(binPath),
        readFile(metaPath, "utf8").catch(() => null),
      ]);
      const meta = rawMeta ? (JSON.parse(rawMeta) as Partial<PersistedBlobMeta>) : null;
      return {
        found: true,
        blobId,
        mimeType: typeof meta?.mimeType === "string" ? meta.mimeType : "image/png",
        fileName: meta?.fileName ?? null,
        base64: bytes.toString("base64"),
        byteSize: bytes.byteLength,
      };
    } catch {
      return { found: false, blobId };
    }
  }

  private async pruneUnreferencedBlobs(): Promise<void> {
    const referenced = new Set<string>();
    for (const entry of Object.values(this.draftEntries)) {
      for (const img of extractImageAttachments(entry.record)) {
        referenced.add(sanitizeBlobId(img.id));
      }
    }
    try {
      const entries = await readdir(this.blobsDir);
      const now = Date.now();
      for (const file of entries) {
        if (!file.endsWith(".bin") && !file.endsWith(".json")) continue;
        const base = file.slice(0, file.lastIndexOf("."));
        if (referenced.has(base)) continue;
        const full = path.join(this.blobsDir, file);
        try {
          const info = await stat(full);
          if (now - info.mtimeMs > ORPHAN_BLOB_GRACE_MS) {
            await unlink(full).catch(() => {});
          }
        } catch {
          // Ignore races.
        }
      }
    } catch {
      // Blobs directory may not exist yet.
    }
  }

  getHostPluginSettingsRev(): number {
    return this.hostPluginSettingsRev;
  }

  getHostPluginSettingsFiles(): string[] {
    return [...this.hostPluginSettingsFiles];
  }

  setState(next: SyncStateSnapshot): void {
    this.state = next;
    this.schedulePersist();
  }

  recordEvent(kind: SyncLogEvent["kind"], actor: string, summary: string): void {
    this.eventSeq += 1;
    this.recentEvents.unshift({
      id: `${Date.now().toString(36)}-${this.eventSeq}`,
      timestamp: Date.now(),
      kind,
      actor,
      summary,
    });
    if (this.recentEvents.length > MAX_EVENTS) {
      this.recentEvents.length = MAX_EVENTS;
    }
  }

  getRecentEvents(): SyncLogEvent[] {
    return [...this.recentEvents];
  }

  upsertKnownDevice(input: {
    clientId: string;
    deviceName: string;
    platform: DevicePlatform;
    isHostClient: boolean;
    connectedAt?: number;
  }): void {
    const now = Date.now();
    const existing = this.knownDevices.get(input.clientId);
    this.knownDevices.set(input.clientId, {
      clientId: input.clientId,
      deviceName: input.deviceName,
      platform: input.platform,
      isHostClient: input.isHostClient,
      connectedAt: input.connectedAt ?? existing?.connectedAt ?? now,
      lastSeenAt: now,
    });
    this.pruneKnownDevices();
    this.scheduleDevicePersist();
  }

  private pruneKnownDevices(): void {
    if (this.knownDevices.size <= MAX_KNOWN_DEVICES) return;
    const candidates = Array.from(this.knownDevices.values())
      .filter((d) => !this.subscribers.has(d.clientId) && !d.isHostClient)
      .sort((a, b) => a.lastSeenAt - b.lastSeenAt);
    while (this.knownDevices.size > MAX_KNOWN_DEVICES && candidates.length > 0) {
      const oldest = candidates.shift()!;
      this.knownDevices.delete(oldest.clientId);
      this.deviceSnapshots.delete(oldest.clientId);
      this.pendingTransfers.delete(oldest.clientId);
    }
  }

  private toDeviceInfo(rec: KnownDeviceRecord): DeviceInfo {
    const sub = this.subscribers.get(rec.clientId);
    const snap = this.deviceSnapshots.get(rec.clientId);
    return {
      clientId: rec.clientId,
      deviceName: sub?.deviceName ?? rec.deviceName,
      platform: sub?.platform ?? rec.platform,
      isHostClient: sub?.isHostClient ?? rec.isHostClient,
      online: sub !== undefined,
      connectedAt: sub?.connectedAt ?? rec.connectedAt,
      lastSeenAt: sub ? Math.max(sub.lastSeenAt, rec.lastSeenAt) : rec.lastSeenAt,
      hasDeviceSettingsSnapshot: snap !== undefined,
      deviceSettingsUpdatedAt: snap?.capturedAt ?? null,
      pendingTransferCount: this.pendingTransfers.has(rec.clientId) ? 1 : 0,
    };
  }

  getKnownDevices(): DeviceInfo[] {
    const merged = new Map<string, KnownDeviceRecord>(this.knownDevices);
    for (const [id, sub] of this.subscribers) {
      if (!merged.has(id)) {
        merged.set(id, {
          clientId: sub.clientId,
          deviceName: sub.deviceName,
          platform: sub.platform,
          isHostClient: sub.isHostClient,
          connectedAt: sub.connectedAt,
          lastSeenAt: sub.lastSeenAt,
        });
      }
    }
    const out = Array.from(merged.values()).map((rec) => this.toDeviceInfo(rec));
    return out.sort(
      (a, b) =>
        Number(b.isHostClient) - Number(a.isHostClient) ||
        Number(b.online) - Number(a.online) ||
        b.lastSeenAt - a.lastSeenAt,
    );
  }

  getKnownDevice(clientId: string): DeviceInfo | null {
    const rec = this.knownDevices.get(clientId);
    if (rec) return this.toDeviceInfo(rec);
    const sub = this.subscribers.get(clientId);
    if (!sub) return null;
    return this.toDeviceInfo({
      clientId: sub.clientId,
      deviceName: sub.deviceName,
      platform: sub.platform,
      isHostClient: sub.isHostClient,
      connectedAt: sub.connectedAt,
      lastSeenAt: sub.lastSeenAt,
    });
  }

  getConnectedDevices(): DeviceInfo[] {
    return this.getKnownDevices().filter((d) => d.online);
  }

  isDeviceOnline(clientId: string): boolean {
    return this.subscribers.has(clientId);
  }

  touchDevice(clientId: string): void {
    const now = Date.now();
    const sub = this.subscribers.get(clientId);
    if (sub) sub.lastSeenAt = now;
    const known = this.knownDevices.get(clientId);
    if (known) known.lastSeenAt = now;
  }

  saveDeviceSnapshot(input: {
    clientId: string;
    deviceName: string;
    platform: DevicePlatform;
    isHostClient: boolean;
    snapshot: DeviceSettingsSnapshot;
  }): number {
    this.upsertKnownDevice({
      clientId: input.clientId,
      deviceName: input.deviceName,
      platform: input.platform,
      isHostClient: input.isHostClient,
    });
    const savedAt = input.snapshot.capturedAt || Date.now();
    this.deviceSnapshots.set(input.clientId, {
      capturedAt: savedAt,
      entries: input.snapshot.entries,
    });
    this.scheduleDevicePersist();

    const waiters = this.snapshotWaiters.get(input.clientId);
    if (waiters) {
      this.snapshotWaiters.delete(input.clientId);
      for (const resolve of waiters) resolve();
    }

    this.broadcastDevices();
    return savedAt;
  }

  getDeviceSnapshot(clientId: string): DeviceSettingsSnapshot | null {
    return this.deviceSnapshots.get(clientId) ?? null;
  }

  queuePendingTransfer(targetClientId: string, transfer: DeviceSettingsTransfer): void {
    this.pendingTransfers.set(targetClientId, transfer);
    this.scheduleDevicePersist();
  }

  getPendingTransfer(clientId: string): DeviceSettingsTransfer | null {
    return this.pendingTransfers.get(clientId) ?? null;
  }

  clearPendingTransfer(clientId: string, transferId: string): boolean {
    const current = this.pendingTransfers.get(clientId);
    if (!current || current.transferId !== transferId) return false;
    this.pendingTransfers.delete(clientId);
    this.scheduleDevicePersist();
    this.broadcastDevices();
    return true;
  }

  sendToClient(clientId: string, event: SyncStreamEvent): boolean {
    const sub = this.subscribers.get(clientId);
    if (!sub) return false;
    try {
      sub.emit(event);
      return true;
    } catch {
      return false;
    }
  }

  requestAllDeviceSnapshots(excludeClientId?: string): number {
    let count = 0;
    for (const [clientId, sub] of this.subscribers) {
      if (excludeClientId && clientId === excludeClientId) continue;
      try {
        sub.emit({
          kind: "request_device_snapshot",
          serverRev: this.state.serverRev,
          reason: "refresh",
        });
        count += 1;
      } catch {
        // Ignore closed stream.
      }
    }
    return count;
  }

  async requestLiveDeviceSnapshot(clientId: string, timeoutMs = 1_200): Promise<boolean> {
    if (!this.subscribers.has(clientId)) return false;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.snapshotWaiters.get(clientId);
        if (set) {
          set.delete(onArrived);
          if (set.size === 0) this.snapshotWaiters.delete(clientId);
        }
        resolve(ok);
      };
      const onArrived = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();

      let set = this.snapshotWaiters.get(clientId);
      if (!set) {
        set = new Set();
        this.snapshotWaiters.set(clientId, set);
      }
      set.add(onArrived);

      const sent = this.sendToClient(clientId, {
        kind: "request_device_snapshot",
        serverRev: this.state.serverRev,
        reason: "copy_source",
      });
      if (!sent) done(false);
    });
  }

  addSubscriber(input: {
    clientId: string;
    deviceName: string;
    platform: DevicePlatform;
    isHostClient: boolean;
    emit: (event: SyncStreamEvent) => void;
  }): () => void {
    const now = Date.now();
    const entry: SubscriberEntry = {
      ...input,
      connectedAt: now,
      lastSeenAt: now,
    };
    this.subscribers.set(input.clientId, entry);
    this.upsertKnownDevice({
      clientId: input.clientId,
      deviceName: input.deviceName,
      platform: input.platform,
      isHostClient: input.isHostClient,
      connectedAt: now,
    });
    this.broadcastDevices();

    return () => {
      if (this.subscribers.get(input.clientId) === entry) {
        this.subscribers.delete(input.clientId);
        const known = this.knownDevices.get(input.clientId);
        if (known) {
          known.lastSeenAt = Date.now();
          this.scheduleDevicePersist();
        }
        this.broadcastDevices();
      }
    };
  }

  broadcast(event: SyncStreamEvent, excludeClientId?: string): void {
    for (const [clientId, sub] of this.subscribers) {
      if (excludeClientId && clientId === excludeClientId) continue;
      try {
        sub.emit(event);
      } catch {
        // Closed stream is cleaned up on abort.
      }
    }
  }

  broadcastDevices(): void {
    const knownDevices = this.getKnownDevices();
    const connectedDevices = knownDevices.filter((d) => d.online);
    this.broadcast({
      kind: "devices",
      serverRev: this.state.serverRev,
      connectedDevices,
      knownDevices,
    });
  }

  private schedulePersist(): void {
    this.writeDirty = true;
    if (this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      void this.flushPersist();
    }, 100);
  }

  private scheduleDevicePersist(): void {
    this.deviceWriteDirty = true;
    if (this.deviceWriteTimer) return;
    this.deviceWriteTimer = setTimeout(() => {
      this.deviceWriteTimer = null;
      void this.flushDevicePersist();
    }, 120);
  }

  private scheduleDraftPersist(): void {
    this.draftWriteDirty = true;
    if (this.draftWriteTimer) return;
    this.draftWriteTimer = setTimeout(() => {
      this.draftWriteTimer = null;
      void this.flushDraftPersist();
    }, 150);
  }

  async flushPersist(): Promise<void> {
    if (!this.writeDirty) {
      await this.persistChain;
      return;
    }
    this.writeDirty = false;
    const payload: PersistedStateFile = {
      schemaVersion: 2,
      serverRev: this.state.serverRev,
      settings: this.state.settings,
      savedAt: Date.now(),
    };
    const json = JSON.stringify(payload);
    this.persistChain = this.persistChain
      .catch(() => {})
      .then(async () => {
        await mkdir(this.dataDir, { recursive: true });
        const tmp = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmp, json, "utf8");
        await rename(tmp, this.statePath);
      });
    await this.persistChain;
  }

  async flushDevicePersist(): Promise<void> {
    if (!this.deviceWriteDirty) {
      await this.devicePersistChain;
      return;
    }
    this.deviceWriteDirty = false;
    const payload: PersistedDeviceSettingsFile = {
      schemaVersion: 1,
      knownDevices: Object.fromEntries(this.knownDevices),
      deviceSnapshots: Object.fromEntries(this.deviceSnapshots),
      pendingTransfers: Object.fromEntries(this.pendingTransfers),
      savedAt: Date.now(),
    };
    const json = JSON.stringify(payload);
    this.devicePersistChain = this.devicePersistChain
      .catch(() => {})
      .then(async () => {
        await mkdir(this.dataDir, { recursive: true });
        const tmp = `${this.deviceSettingsPath}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmp, json, "utf8");
        await rename(tmp, this.deviceSettingsPath);
      });
    await this.devicePersistChain;
  }

  async flushDraftPersist(): Promise<void> {
    if (!this.draftWriteDirty) {
      await this.draftPersistChain;
      return;
    }
    this.draftWriteDirty = false;
    const payload: PersistedDraftsFile = {
      schemaVersion: 2,
      draftRev: this.draftRev,
      draftEntries: this.draftEntries,
      savedAt: Date.now(),
    };
    const json = JSON.stringify(payload);
    this.draftPersistChain = this.draftPersistChain
      .catch(() => {})
      .then(async () => {
        await mkdir(this.dataDir, { recursive: true });
        const tmp = `${this.draftsPath}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmp, json, "utf8");
        await rename(tmp, this.draftsPath);
      });
    await this.draftPersistChain;
  }

  private async scanHostPluginSettings(): Promise<{
    fingerprint: string;
    synclyFingerprint: string;
    files: string[];
  }> {
    const parts: string[] = [];
    const synclyParts: string[] = [];
    const files: string[] = [];
    try {
      const plugins = await readdir(this.hostPluginSettingsDir, { withFileTypes: true });
      for (const ent of plugins) {
        if (!ent.isDirectory()) continue;
        const pluginDir = path.join(this.hostPluginSettingsDir, ent.name);
        try {
          const entries = await readdir(pluginDir);
          for (const file of entries) {
            if (!file.endsWith(".json")) continue;
            const info = await stat(path.join(pluginDir, file));
            const label = `${ent.name}/${file.slice(0, -5)}`;
            const stamp = `${label}:${Math.floor(info.mtimeMs)}:${info.size}`;
            if (ent.name === "syncly") {
              synclyParts.push(stamp);
            } else {
              files.push(label);
              parts.push(stamp);
            }
          }
        } catch {
          // Ignore unreadable plugin dir.
        }
      }
    } catch {
      // Directory may not exist yet.
    }
    parts.sort();
    synclyParts.sort();
    files.sort();
    return {
      fingerprint: parts.join("|"),
      synclyFingerprint: synclyParts.join("|"),
      files,
    };
  }

  private startHostPluginSettingsWatch(): void {
    const checkNow = async () => {
      if (this.disposed) return;
      const scanned = await this.scanHostPluginSettings();
      this.hostPluginSettingsFiles = scanned.files;

      if (scanned.synclyFingerprint !== this.synclySettingsFingerprint) {
        this.synclySettingsFingerprint = scanned.synclyFingerprint;
        this.broadcast({
          kind: "host_plugin_settings",
          serverRev: this.state.serverRev,
          hostPluginSettingsRev: this.hostPluginSettingsRev,
          reason: "syncly_settings",
        });
      }

      if (scanned.fingerprint === this.hostPluginSettingsFingerprint) return;
      this.hostPluginSettingsFingerprint = scanned.fingerprint;
      this.hostPluginSettingsRev += 1;
      const allowBroadcast = await this.shouldBroadcastHostPluginSettings().catch(() => true);
      if (!allowBroadcast) return;
      this.recordEvent(
        "host_plugin_settings",
        "Host daemon",
        `Host plugin settings updated (rev ${this.hostPluginSettingsRev})`,
      );
      this.broadcast({
        kind: "host_plugin_settings",
        serverRev: this.state.serverRev,
        hostPluginSettingsRev: this.hostPluginSettingsRev,
      });
    };

    try {
      this.pluginSettingsWatcher = watch(
        this.hostPluginSettingsDir,
        { recursive: true },
        () => {
          if (this.pluginSettingsDebounce) clearTimeout(this.pluginSettingsDebounce);
          this.pluginSettingsDebounce = setTimeout(() => {
            this.pluginSettingsDebounce = null;
            void checkNow().catch(() => {});
          }, 250);
        },
      );
      this.pluginSettingsWatcher.on("error", () => {});
    } catch {
      // Polling fallback below handles platforms without recursive fs.watch.
    }

    this.pluginSettingsPollTimer = setInterval(() => {
      void checkNow().catch(() => {});
    }, 6_000);
    this.pluginSettingsPollTimer.unref?.();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    if (this.deviceWriteTimer) {
      clearTimeout(this.deviceWriteTimer);
      this.deviceWriteTimer = null;
    }
    if (this.draftWriteTimer) {
      clearTimeout(this.draftWriteTimer);
      this.draftWriteTimer = null;
    }
    if (this.pluginSettingsDebounce) {
      clearTimeout(this.pluginSettingsDebounce);
      this.pluginSettingsDebounce = null;
    }
    if (this.pluginSettingsPollTimer) {
      clearInterval(this.pluginSettingsPollTimer);
      this.pluginSettingsPollTimer = null;
    }
    if (this.pluginSettingsWatcher) {
      try {
        this.pluginSettingsWatcher.close();
      } catch {
        // Ignore close errors.
      }
      this.pluginSettingsWatcher = null;
    }
    for (const waiters of this.snapshotWaiters.values()) {
      for (const resolve of waiters) resolve();
    }
    this.snapshotWaiters.clear();
    await Promise.all([
      this.flushPersist().catch(() => {}),
      this.flushDevicePersist().catch(() => {}),
      this.flushDraftPersist().catch(() => {}),
    ]);
    this.subscribers.clear();
  }
}
