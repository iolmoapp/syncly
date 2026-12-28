import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import {
  type SyncedDraftEntry,
  downloadDraftBlobRpc,
  draftHandshakeRpc,
  draftPushRpc,
  getDraftRpc,
  uploadDraftBlobRpc,
} from "../shared/contracts";
import {
  EMPTY_DRAFT_HASH,
  PASEO_DRAFTS_KEY,
  type ResolvedLocalImageMetadata,
  type SyncedDraftRecord,
  extractImageAttachments,
  extractServerDraftsFromStorage,
  hashAttachmentList,
  hashDraftRecord,
  isDraftEmpty,
  isPersistedAgentDraftKey,
  isServerDraftKey,
  mergeDraftsIntoPersistedStore,
  parseAgentIdFromDraftKey,
  rewriteImageAttachmentsForLocalStore,
} from "../shared/session-inputs";
import {
  readLocalImageAttachmentBase64,
  writeLocalImageAttachmentBase64,
} from "./attachment-blobs";
import { ComposerBridge, type ComposerChangeKind } from "./composer-bridge";
import type { SyncStorageAdapter } from "./storage";
import { dispatchWebStorageEvent } from "./web";

const TEXT_DEBOUNCE_MS = 35;
const LOCAL_CLEAR_GUARD_MS = 8_000;

export class SessionInputSyncManager {
  private readonly client: PluginClientContext;
  private readonly storage: SyncStorageAdapter;
  private readonly composerBridge: ComposerBridge;
  private readonly onActivity: (summary: string) => void;
  private readonly onStateChange: () => void;

  private enabled = true;
  private disposed = false;
  private serverId = "";
  private clientId = "";
  private deviceName = "";
  private isHostClient = false;
  private draftRev = 0;

  private lastSyncedHashes: Record<string, string> = {};
  private knownRevByKey: Record<string, number> = {};
  private readonly latestRemoteEntries = new Map<string, SyncedDraftEntry>();
  private readonly lastRemoteAppliedAtByKey = new Map<string, number>();
  private readonly recentlyClearedGuards = new Map<
    string,
    { clearedHash: string; until: number }
  >();
  private readonly pendingPushKeys = new Set<string>();
  private readonly pendingPushSourceRawKey = new Map<string, string>();
  private readonly pushInFlightKeys = new Set<string>();
  private readonly lastLocalEditAtByKey = new Map<string, number>();
  private readonly uploadedBlobIds = new Set<string>();
  private readonly inFlightBlobUploads = new Map<string, Promise<void>>();
  private readonly inFlightMountFetches = new Set<string>();
  private readonly mountRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly materializedBlobs = new Map<string, ResolvedLocalImageMetadata>();

  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private bridgeCleanup: (() => void) | null = null;
  private pushInFlight = false;
  private applyingRemoteQueue: Promise<void> = Promise.resolve();

  constructor(opts: {
    client: PluginClientContext;
    storage: SyncStorageAdapter;
    onActivity: (summary: string) => void;
    onStateChange: () => void;
  }) {
    this.client = opts.client;
    this.storage = opts.storage;
    this.onActivity = opts.onActivity;
    this.onStateChange = opts.onStateChange;
    this.composerBridge = new ComposerBridge({
      onComposerChanged: (syncKey, kind, sourceRawKey) =>
        this.handleLocalComposerChanged(syncKey, kind, sourceRawKey),
      onComposerMounted: (syncKey) => this.handleComposerMounted(syncKey),
      onNeedWorkspaceResolution: () => {
        void this.resolveUnresolvedDraftWorkspaces();
      },
    });
    this.bridgeCleanup = this.composerBridge.start();
  }

  getDraftRev(): number {
    return this.draftRev;
  }

  get isComposerHookActive(): boolean {
    return this.composerBridge.isHookActive;
  }

  get liveComposerCount(): number {
    return this.composerBridge.liveComposerCount;
  }

  hasPendingLocalPush(): boolean {
    return this.pushInFlight || this.pendingPushKeys.size > 0 || this.pushInFlightKeys.size > 0;
  }

  registerComposerWorkspace(agentId: string, workspaceId: string): void {
    this.composerBridge.registerComposerWorkspace(agentId, workspaceId);
  }

  private extractDraftWorkspacesFromLayoutJson(
    raw: string | null,
    serverId: string,
  ): Map<string, string> {
    const out = new Map<string, string>();
    if (!raw || !serverId) return out;
    try {
      const parsed = JSON.parse(raw) as {
        state?: { layoutByWorkspace?: Record<string, unknown> };
      };
      const byWs = parsed?.state?.layoutByWorkspace;
      if (!byWs || typeof byWs !== "object") return out;
      const prefix = `${serverId}:`;
      const visitNode = (node: unknown, wsId: string) => {
        if (!node || typeof node !== "object") return;
        const rec = node as Record<string, unknown>;
        if (rec.kind === "pane" && rec.pane && typeof rec.pane === "object") {
          const pane = rec.pane as { tabs?: unknown[] };
          if (Array.isArray(pane.tabs)) {
            for (const t of pane.tabs) {
              if (!t || typeof t !== "object") continue;
              const tab = t as { tabId?: unknown; target?: { kind?: unknown; draftId?: unknown } };
              if (tab.target?.kind === "draft") {
                if (typeof tab.tabId === "string" && tab.tabId) out.set(tab.tabId, wsId);
                if (typeof tab.target.draftId === "string" && tab.target.draftId) {
                  out.set(tab.target.draftId, wsId);
                }
              }
            }
          }
        } else if (rec.kind === "group" && rec.group && typeof rec.group === "object") {
          const group = rec.group as { children?: unknown[] };
          if (Array.isArray(group.children)) {
            for (const child of group.children) visitNode(child, wsId);
          }
        }
      };
      for (const [wsKey, layoutVal] of Object.entries(byWs)) {
        if (!wsKey.startsWith(prefix)) continue;
        const wsId = wsKey.slice(prefix.length);
        if (!wsId || !layoutVal || typeof layoutVal !== "object") continue;
        visitNode((layoutVal as { root?: unknown }).root, wsId);
      }
    } catch {
      // Ignore malformed layout JSON.
    }
    return out;
  }

  private async resolveUnresolvedDraftWorkspaces(): Promise<void> {
    if (this.disposed) return;
    const unresolved = this.composerBridge.listUnresolvedDraftHandles();
    if (unresolved.length === 0) return;

    // 1. Exact lookup from Paseo's persisted workspace layout (maps both tabId and target.draftId -> workspaceId).
    const byDraftOrTabId = this.extractDraftWorkspacesFromLayoutJson(
      await this.storage.getItem("workspace-layout-state"),
      this.serverId,
    );

    const stillUnresolved = unresolved.filter((u) => {
      const hit = byDraftOrTabId.get(u.rawAgentId);
      if (hit) {
        this.composerBridge.registerComposerWorkspace(u.rawAgentId, hit);
        return false;
      }
      return true;
    });
    if (stillUnresolved.length === 0) return;

    // 2. Fallback via public Paseo workspace list + live workspaceLayout handles.
    try {
      const wsRes = await this.client.paseo.workspaces.list();
      const workspaces = Array.isArray(wsRes?.entries) ? wsRes.entries : [];
      if (workspaces.length === 0) return;

      const draftWorkspacesByCwd = new Map<string, string[]>();
      const allWorkspacesByCwd = new Map<string, string[]>();

      for (const ws of workspaces) {
        const wsId = ws.id;
        const wsCwd = typeof ws.workspaceDirectory === "string" ? ws.workspaceDirectory.trim() : "";
        if (wsCwd) {
          const list = allWorkspacesByCwd.get(wsCwd) ?? [];
          list.push(wsId);
          allWorkspacesByCwd.set(wsCwd, list);
        }

        if (typeof this.client.workspaceLayout === "function") {
          try {
            const layout = this.client.workspaceLayout(wsId).get();
            let hasDraftTab = false;
            for (const tab of layout.tabs) {
              if (tab.panelId === "paseo/draft") {
                hasDraftTab = true;
                if (tab.id) byDraftOrTabId.set(tab.id, wsId);
                const paramDraftId = tab.params?.draftId;
                if (typeof paramDraftId === "string" && paramDraftId) {
                  byDraftOrTabId.set(paramDraftId, wsId);
                }
              }
            }
            if (hasDraftTab && wsCwd) {
              const list = draftWorkspacesByCwd.get(wsCwd) ?? [];
              list.push(wsId);
              draftWorkspacesByCwd.set(wsCwd, list);
            }
          } catch {
            // Ignore workspaces without a mounted layout.
          }
        }
      }

      for (const item of stillUnresolved) {
        let matched = byDraftOrTabId.get(item.rawAgentId) ?? null;
        if (!matched && item.cwd) {
          const draftMatches = draftWorkspacesByCwd.get(item.cwd);
          if (draftMatches && draftMatches.length === 1) {
            matched = draftMatches[0]!;
          } else {
            const cwdMatches = allWorkspacesByCwd.get(item.cwd);
            if (cwdMatches && cwdMatches.length === 1) {
              matched = cwdMatches[0]!;
            }
          }
        }
        if (matched) {
          this.composerBridge.registerComposerWorkspace(item.rawAgentId, matched);
        }
      }
    } catch {
      // Ignore transient workspace-list errors; Composer mount will also resolve workspaceId.
    }
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      if (this.pushTimer) {
        clearTimeout(this.pushTimer);
        this.pushTimer = null;
      }
      this.pendingPushKeys.clear();
    } else if (this.serverId) {
      void this.reconcile();
    }
  }

  configure(info: {
    serverId: string;
    clientId: string;
    deviceName: string;
    isHostClient: boolean;
  }): void {
    this.serverId = info.serverId;
    this.clientId = info.clientId;
    this.deviceName = info.deviceName;
    this.isHostClient = info.isHostClient;
    this.composerBridge.setServerId(info.serverId);
  }

  private handleLocalComposerChanged(
    syncKey: string,
    kind: ComposerChangeKind,
    sourceRawKey?: string,
  ): void {
    if (this.disposed || !this.enabled || !this.serverId || !this.clientId) return;
    const live = this.composerBridge.readLiveDraft(syncKey, sourceRawKey);
    if (!live) return;

    const prevHash = this.lastSyncedHashes[syncKey] ?? EMPTY_DRAFT_HASH;
    const nextHash = hashDraftRecord(live);
    if (nextHash === prevHash) return;

    this.lastLocalEditAtByKey.set(syncKey, Date.now());
    if (sourceRawKey) {
      this.pendingPushSourceRawKey.set(syncKey, sourceRawKey);
    }
    const retryTimer = this.mountRetryTimers.get(syncKey);
    if (retryTimer) {
      clearTimeout(retryTimer);
      this.mountRetryTimers.delete(syncKey);
    }

    // If user just sent or cleared this composer, record an echo guard and push immediately (0ms).
    if (nextHash === EMPTY_DRAFT_HASH && prevHash !== EMPTY_DRAFT_HASH) {
      this.recentlyClearedGuards.set(syncKey, {
        clearedHash: prevHash,
        until: Date.now() + LOCAL_CLEAR_GUARD_MS,
      });
      this.latestRemoteEntries.delete(syncKey);
      this.pendingPushKeys.add(syncKey);
      if (this.pushTimer) {
        clearTimeout(this.pushTimer);
        this.pushTimer = null;
      }
      void this.flushPendingDraftPush();
      return;
    }

    // If user typed/attached a genuinely new different state, clear any old echo guard.
    const guard = this.recentlyClearedGuards.get(syncKey);
    if (guard) {
      if (nextHash === guard.clearedHash && Date.now() < guard.until) {
        return;
      }
      this.recentlyClearedGuards.delete(syncKey);
    }

    this.pendingPushKeys.add(syncKey);

    // Attachment add/remove pushes immediately (0ms); text keystrokes debounce briefly (35ms).
    if (kind === "attachments") {
      if (this.pushTimer) {
        clearTimeout(this.pushTimer);
        this.pushTimer = null;
      }
      void this.flushPendingDraftPush();
      return;
    }

    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      void this.flushPendingDraftPush();
    }, TEXT_DEBOUNCE_MS);
  }

  private handleComposerMounted(syncKey: string): void {
    if (this.disposed || !this.enabled || !this.serverId) return;
    this.onStateChange();
    const prevTimer = this.mountRetryTimers.get(syncKey);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.mountRetryTimers.delete(syncKey);
    }
    void this.hydrateMountedComposer(syncKey, Date.now(), 0);
  }

  private async hydrateMountedComposer(
    syncKey: string,
    mountedAt: number,
    attempt: number,
  ): Promise<void> {
    if (this.disposed || !this.enabled || !this.serverId) return;
    // Never overwrite if the user already started typing/attaching locally after this mount.
    if ((this.lastLocalEditAtByKey.get(syncKey) ?? 0) > mountedAt) return;

    const local = this.composerBridge.readLiveDraft(syncKey);
    if (!local) return;

    let cached = this.latestRemoteEntries.get(syncKey);

    // If not cached locally yet (e.g. brand-new agent opened before/after reconnect), fetch from host daemon.
    if (!cached && attempt === 0 && isDraftEmpty(local) && !this.inFlightMountFetches.has(syncKey)) {
      this.inFlightMountFetches.add(syncKey);
      try {
        const res = await this.client.rpc(getDraftRpc, { syncKey });
        if (this.disposed || (this.lastLocalEditAtByKey.get(syncKey) ?? 0) > mountedAt) return;
        if (res.entry && !isDraftEmpty(res.entry.record)) {
          cached = res.entry;
          this.latestRemoteEntries.set(syncKey, res.entry);
          this.lastRemoteAppliedAtByKey.set(syncKey, Date.now());
          if (res.entry.rev > (this.knownRevByKey[syncKey] ?? 0)) {
            this.knownRevByKey[syncKey] = res.entry.rev;
          }
        }
      } catch {
        // Ignore transient fetch failure; live broadcasts still apply.
      } finally {
        this.inFlightMountFetches.delete(syncKey);
      }
    }

    if (!cached) return;
    if ((this.lastLocalEditAtByKey.get(syncKey) ?? 0) > mountedAt) return;

    const lastLocalEdit = this.lastLocalEditAtByKey.get(syncKey) ?? 0;
    const lastRemoteApplied = this.lastRemoteAppliedAtByKey.get(syncKey) ?? 0;
    const remoteIsNewer = lastLocalEdit <= lastRemoteApplied;
    const cachedEmpty = isDraftEmpty(cached.record);
    if (cachedEmpty && !remoteIsNewer) return;

    const targetText = cachedEmpty ? "" : cached.record.input.text;
    const targetAttHash = cachedEmpty ? "none" : hashAttachmentList(cached.record.input.attachments);
    const hydration = this.composerBridge.inspectHydrationState(syncKey, targetText, targetAttHash);
    if (!hydration.hasHandles) return;

    // On first mount/reveal when the latest update came from a remote device, always force-sync
    // the visible editor once (covers both modifications and clears made while the tab was hidden).
    if (attempt === 0 && remoteIsNewer) {
      await this.applyRemoteDraftEntries({ [syncKey]: cached }, "Synced session", true);
      if (cachedEmpty) return;
    } else if (hydration.allMatch) {
      return;
    } else if (hydration.canSafelyHydrate || remoteIsNewer) {
      await this.applyRemoteDraftEntries({ [syncKey]: cached }, "Synced session", true);
    }

    // Verify once/twice after mount in case Android's MessageInput ref or Paseo's async hydrateDraftInput
    // finished after our first apply and reset the visible editor.
    if (attempt < 2 && !this.disposed && this.enabled) {
      const delayMs = attempt === 0 ? 180 : 350;
      const timer = setTimeout(() => {
        this.mountRetryTimers.delete(syncKey);
        void this.hydrateMountedComposer(syncKey, mountedAt, attempt + 1);
      }, delayMs);
      this.mountRetryTimers.set(syncKey, timer);
    }
  }

  async reconcile(): Promise<void> {
    if (this.disposed || !this.enabled || !this.serverId || !this.clientId) return;

    await this.resolveUnresolvedDraftWorkspaces();
    const handshakeStartedAt = Date.now();
    const localDrafts = extractServerDraftsFromStorage(
      await this.storage.getItem(PASEO_DRAFTS_KEY),
      this.serverId,
    );

    for (const syncKey of this.composerBridge.listLiveSyncKeys()) {
      const live = this.composerBridge.readLiveDraft(syncKey);
      if (live) {
        localDrafts[syncKey] = live;
      }
    }

    const localHashes: Record<string, string> = {};
    for (const [k, rec] of Object.entries(localDrafts)) {
      localHashes[k] = hashDraftRecord(rec);
    }

    if (this.isHostClient) {
      await this.uploadMissingBlobsForDrafts(localDrafts);
    }

    const res = await this.client.rpc(draftHandshakeRpc, {
      clientId: this.clientId,
      deviceName: this.deviceName,
      isHostClient: this.isHostClient,
      localHashes,
      ...(this.isHostClient ? { hostSeedDrafts: localDrafts } : {}),
    });

    if (this.disposed) return;
    this.draftRev = res.draftRev;
    for (const [k, rev] of Object.entries(res.currentRevs)) {
      if (rev > (this.knownRevByKey[k] ?? 0)) {
        this.knownRevByKey[k] = rev;
      }
      const matchedLocal = localDrafts[k];
      if (matchedLocal && !isDraftEmpty(matchedLocal) && !res.draftEntriesToApply[k]) {
        this.latestRemoteEntries.set(k, {
          rev,
          record: matchedLocal,
          updatedBy: "host",
          updatedAt: matchedLocal.updatedAt,
        });
        this.lastRemoteAppliedAtByKey.set(k, Date.now());
      }
    }

    // Never let a handshake response overwrite a key that has an active local edit or blob upload
    // (e.g., returning from Android's photo picker while uploading the newly picked image).
    const safeEntriesToApply: Record<string, SyncedDraftEntry> = {};
    for (const [k, entry] of Object.entries(res.draftEntriesToApply)) {
      if (
        this.pendingPushKeys.has(k) ||
        this.pushInFlightKeys.has(k) ||
        (this.lastLocalEditAtByKey.get(k) ?? 0) >= handshakeStartedAt
      ) {
        continue;
      }
      safeEntriesToApply[k] = entry;
    }

    const nextHashes: Record<string, string> = { ...localHashes };
    for (const [k, entry] of Object.entries(safeEntriesToApply)) {
      nextHashes[k] = hashDraftRecord(entry.record);
    }
    this.lastSyncedHashes = nextHashes;

    if (Object.keys(safeEntriesToApply).length > 0) {
      await this.applyRemoteDraftEntries(safeEntriesToApply, "Host", true);
    }
  }

  async applyRemoteDraftEntries(
    incomingEntries: Record<string, SyncedDraftEntry>,
    sourceDeviceName?: string,
    forceApplySameRev = false,
  ): Promise<void> {
    if (this.disposed || !this.enabled || !this.serverId) return;

    const run = async () => {
      const now = Date.now();
      const preparedByKey: Record<string, SyncedDraftRecord> = {};

      for (const [syncKey, entry] of Object.entries(incomingEntries)) {
        if (!isServerDraftKey(syncKey, this.serverId)) continue;

        // Never apply a strictly older per-key rev, even on handshake/reset.
        const currentKnownRev = this.knownRevByKey[syncKey] ?? 0;
        if (entry.rev > 0) {
          if (entry.rev < currentKnownRev) continue;
          if (!forceApplySameRev && entry.rev === currentKnownRev) continue;
        }

        const rec = entry.record;
        const incomingHash = hashDraftRecord(rec);

        // Ignore stale echo of a draft that this device just sent/cleared.
        const guard = this.recentlyClearedGuards.get(syncKey);
        if (guard) {
          if (now >= guard.until) {
            this.recentlyClearedGuards.delete(syncKey);
          } else if (incomingHash !== EMPTY_DRAFT_HASH && incomingHash === guard.clearedHash) {
            continue;
          } else if (incomingHash !== EMPTY_DRAFT_HASH) {
            this.recentlyClearedGuards.delete(syncKey);
          }
        }

        const prepared = isDraftEmpty(rec)
          ? {
              input: { text: "", attachments: [] },
              lifecycle: rec.lifecycle === "sent" ? ("sent" as const) : ("abandoned" as const),
              updatedAt: rec.updatedAt,
              version: rec.version,
            }
          : await this.prepareIncomingDraftImages(rec);

        const prevHash = this.lastSyncedHashes[syncKey] ?? EMPTY_DRAFT_HASH;
        const preparedHash = hashDraftRecord(prepared);

        if (entry.rev > currentKnownRev) {
          this.knownRevByKey[syncKey] = entry.rev;
        }

        if (preparedHash === EMPTY_DRAFT_HASH) {
          this.latestRemoteEntries.set(syncKey, { ...entry, record: prepared });
          this.lastRemoteAppliedAtByKey.set(syncKey, Date.now());
          if (prevHash !== EMPTY_DRAFT_HASH) {
            this.recentlyClearedGuards.set(syncKey, {
              clearedHash: prevHash,
              until: Date.now() + LOCAL_CLEAR_GUARD_MS,
            });
          }
        } else {
          this.latestRemoteEntries.set(syncKey, { ...entry, record: prepared });
          this.lastRemoteAppliedAtByKey.set(syncKey, Date.now());
        }

        this.lastSyncedHashes[syncKey] = preparedHash;
        preparedByKey[syncKey] = prepared;
      }

      const keys = Object.keys(preparedByKey);
      if (keys.length === 0) return;

      const backgroundAgentDrafts: Record<string, SyncedDraftRecord> = {};
      let mutatedCount = 0;

      for (const syncKey of keys) {
        const prepared = preparedByKey[syncKey]!;
        const liveResult = this.composerBridge.applyToLiveComposer(
          syncKey,
          prepared,
          forceApplySameRev,
        );
        if (liveResult.mutated) {
          mutatedCount += 1;
        }
        if (isPersistedAgentDraftKey(syncKey, this.serverId)) {
          // Public composer API updates the visible editor via Paseo's own replace path (works on native too).
          const agentId = parseAgentIdFromDraftKey(syncKey, this.serverId);
          if (agentId && typeof this.client.composers === "function") {
            this.composerBridge.runSuppressingEcho(syncKey, () => {
              try {
                const composer = this.client.composers({ agentId })[0];
                const nextText = isDraftEmpty(prepared) ? "" : prepared.input.text;
                if (composer && composer.prompt !== nextText) {
                  composer.setPrompt(nextText);
                  mutatedCount += 1;
                }
              } catch {
                // Fall back to storage write below.
              }
            });
          }
          if (!liveResult.appliedLive) {
            backgroundAgentDrafts[syncKey] = prepared;
          }
        }
      }

      const bgKeys = Object.keys(backgroundAgentDrafts);
      if (bgKeys.length > 0) {
        const prevRaw = await this.storage.getItem(PASEO_DRAFTS_KEY);
        const { nextRaw, changedKeys } = mergeDraftsIntoPersistedStore(
          prevRaw,
          backgroundAgentDrafts,
        );
        if (changedKeys.length > 0) {
          await this.storage.setItem(PASEO_DRAFTS_KEY, nextRaw);
          mutatedCount += changedKeys.length;
          if (Platform.OS === "web") {
            dispatchWebStorageEvent(PASEO_DRAFTS_KEY, nextRaw, prevRaw);
          }
        }
      }

      if (mutatedCount > 0) {
        this.onActivity(
          `Synced session input${mutatedCount === 1 ? "" : `s (${mutatedCount})`} from ${sourceDeviceName || "remote"}`,
        );
        this.onStateChange();
      }
    };

    this.applyingRemoteQueue = this.applyingRemoteQueue
      .catch(() => {})
      .then(() => run());
    await this.applyingRemoteQueue;
  }

  private async prepareIncomingDraftImages(rec: SyncedDraftRecord): Promise<SyncedDraftRecord> {
    const images = extractImageAttachments(rec);
    if (images.length === 0) return rec;

    const resolvedById = new Map<string, ResolvedLocalImageMetadata>();
    await Promise.all(
      images.map(async (img) => {
        const cached = this.materializedBlobs.get(img.id);
        if (cached) {
          resolvedById.set(img.id, cached);
          return;
        }
        try {
          const blobRes = await this.client.rpc(downloadDraftBlobRpc, { blobId: img.id });
          if (!blobRes.found || !blobRes.base64) return;
          const written = await writeLocalImageAttachmentBase64({
            id: img.id,
            mimeType: blobRes.mimeType || img.mimeType,
            fileName: blobRes.fileName ?? img.fileName ?? null,
            base64: blobRes.base64,
          });
          if (written) {
            this.materializedBlobs.set(img.id, written);
            this.uploadedBlobIds.add(img.id);
            resolvedById.set(img.id, written);
          }
        } catch {
          // Skip unreadable remote blob rather than failing the whole draft sync.
        }
      }),
    );

    return rewriteImageAttachmentsForLocalStore(rec, resolvedById);
  }

  private async uploadSingleBlob(img: ReturnType<typeof extractImageAttachments>[number]): Promise<void> {
    if (this.uploadedBlobIds.has(img.id)) return;
    const inflight = this.inFlightBlobUploads.get(img.id);
    if (inflight) {
      await inflight;
      return;
    }

    const task = (async () => {
      try {
        const base64 = await readLocalImageAttachmentBase64(img);
        if (!base64) return;
        await this.client.rpc(uploadDraftBlobRpc, {
          blobId: img.id,
          mimeType: img.mimeType,
          fileName: img.fileName ?? null,
          base64,
        });
        this.uploadedBlobIds.add(img.id);
      } catch {
        // Retry on next draft edit if upload fails transiently.
      } finally {
        this.inFlightBlobUploads.delete(img.id);
      }
    })();

    this.inFlightBlobUploads.set(img.id, task);
    await task;
  }

  private async uploadMissingBlobsForDrafts(
    drafts: Record<string, SyncedDraftRecord>,
  ): Promise<void> {
    const imgs: ReturnType<typeof extractImageAttachments> = [];
    for (const rec of Object.values(drafts)) {
      for (const img of extractImageAttachments(rec)) {
        if (!this.uploadedBlobIds.has(img.id)) imgs.push(img);
      }
    }
    if (imgs.length === 0) return;
    await Promise.all(imgs.map((img) => this.uploadSingleBlob(img)));
  }

  private async flushPendingDraftPush(): Promise<void> {
    if (this.disposed || !this.enabled || !this.serverId || !this.clientId) return;
    if (this.pushInFlight) return;

    const keys = Array.from(this.pendingPushKeys);
    this.pendingPushKeys.clear();
    if (keys.length === 0) return;

    const recordsForUpload: Record<string, SyncedDraftRecord> = {};
    const payload: Record<string, { baseRev: number; record: SyncedDraftRecord }> = {};

    for (const syncKey of keys) {
      const sourceRawKey = this.pendingPushSourceRawKey.get(syncKey);
      this.pendingPushSourceRawKey.delete(syncKey);
      const live = this.composerBridge.readLiveDraft(syncKey, sourceRawKey);
      if (!live) continue;
      const nextHash = hashDraftRecord(live);
      const prevHash = this.lastSyncedHashes[syncKey] ?? EMPTY_DRAFT_HASH;
      if (nextHash === prevHash) continue;

      const rec: SyncedDraftRecord =
        nextHash === EMPTY_DRAFT_HASH
          ? {
              input: { text: "", attachments: [] },
              lifecycle: "sent",
              updatedAt: Date.now(),
              version: 1,
            }
          : live;

      recordsForUpload[syncKey] = rec;
      payload[syncKey] = {
        baseRev: this.knownRevByKey[syncKey] ?? 0,
        record: rec,
      };
    }

    const pushKeys = Object.keys(payload);
    if (pushKeys.length === 0) return;

    this.pushInFlight = true;
    for (const k of pushKeys) this.pushInFlightKeys.add(k);
    try {
      await this.uploadMissingBlobsForDrafts(recordsForUpload);

      const res = await this.client.rpc(draftPushRpc, {
        clientId: this.clientId,
        deviceName: this.deviceName,
        isHostClient: this.isHostClient,
        drafts: payload,
      });

      this.draftRev = res.draftRev;
      for (const [key, acceptedRev] of Object.entries(res.acceptedRevs)) {
        this.knownRevByKey[key] = acceptedRev;
        const pushedRec = recordsForUpload[key];
        if (!pushedRec) continue;
        const pushedHash = hashDraftRecord(pushedRec);
        this.lastSyncedHashes[key] = pushedHash;
        if (pushedHash === EMPTY_DRAFT_HASH) {
          this.latestRemoteEntries.delete(key);
        } else {
          this.latestRemoteEntries.set(key, {
            rev: acceptedRev,
            record: pushedRec,
            updatedBy: this.clientId,
            updatedAt: Date.now(),
          });
        }
      }

      // If any push was rejected as out-of-order, immediately converge to the winning server entry.
      if (Object.keys(res.rejectedEntries).length > 0) {
        await this.applyRemoteDraftEntries(res.rejectedEntries, "Host", true);
      }

      const acceptedCount = Object.keys(res.acceptedRevs).length;
      if (acceptedCount > 0) {
        this.onActivity(
          `Synced session input${acceptedCount === 1 ? "" : `s (${acceptedCount})`}`,
        );
        this.onStateChange();
      }
    } catch {
      // Next edit or reconnect reconciles cleanly.
    } finally {
      this.pushInFlight = false;
      for (const k of pushKeys) this.pushInFlightKeys.delete(k);
      if (this.pendingPushKeys.size > 0 && !this.disposed && this.enabled) {
        this.pushTimer = setTimeout(() => {
          this.pushTimer = null;
          void this.flushPendingDraftPush();
        }, 10);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    this.bridgeCleanup?.();
    this.bridgeCleanup = null;
    for (const timer of this.mountRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.mountRetryTimers.clear();
    this.inFlightMountFetches.clear();
    this.latestRemoteEntries.clear();
    this.recentlyClearedGuards.clear();
    this.pendingPushKeys.clear();
    this.pendingPushSourceRawKey.clear();
    this.pushInFlightKeys.clear();
    this.lastLocalEditAtByKey.clear();
    this.inFlightBlobUploads.clear();
  }
}
