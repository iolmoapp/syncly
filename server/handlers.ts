import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import os from "node:os";
import type {
  DeviceSettingsTransfer,
  HostImportResult,
  SyncedDraftEntry,
  SynclySettings,
  ackDeviceTransferRpc,
  copyDeviceSettingsRpc,
  downloadDraftBlobRpc,
  draftHandshakeRpc,
  draftPushRpc,
  exportHostBundleRpc,
  exportHostPluginArchiveRpc,
  getDraftRpc,
  getHostImportStatusRpc,
  getStatusRpc,
  handshakeRpc,
  hostSummaryRpc,
  importHostBundleRpc,
  pullFullRpc,
  pushRpc,
  reportDeviceSnapshotRpc,
  requestDeviceSnapshotsRpc,
  startHostImportRpc,
  uploadDraftBlobRpc,
  uploadHostPluginArchiveRpc,
} from "../shared/contracts.ts";
import { formatSectionLabels } from "../shared/device-settings.ts";
import { formatHostSectionLabels } from "../shared/host-settings.ts";
import {
  type HostTransferEnv,
  createDefaultExecRunner,
  exportHostBundle,
  exportLocalPluginArchive,
  getHostSummary,
  importHostBundle,
  stageUploadedPluginArchive,
} from "./host-transfer.ts";
import { parseDevicePluginSettingKey } from "../shared/plugin-settings.ts";
import {
  EMPTY_DRAFT_HASH,
  type SyncedDraftRecord,
  hashDraftRecord,
  isServerDraftKey,
} from "../shared/session-inputs.ts";
import { applyClientPush, reconcileHandshake } from "../shared/sync-engine.ts";
import type { SynclyStore } from "./store.ts";

function formatSettingLabels(keys: readonly string[]): string {
  const labels = keys.map((k) => {
    const parsed = parseDevicePluginSettingKey(k);
    return parsed ? `${parsed.pluginId}/${parsed.settingsId}` : k;
  });
  if (labels.length <= 3) return labels.join(", ");
  return `${labels.slice(0, 3).join(", ")} +${labels.length - 3} more`;
}

export function createSynclyHandlers(
  store: SynclyStore,
  getSettings: () => Promise<SynclySettings>,
) {
  let transferSeq = 0;

  async function handleHandshake(
    input: RpcInput<typeof handshakeRpc>,
  ): Promise<RpcOutput<typeof handshakeRpc>> {
    await store.ensureInitialized();
    store.upsertKnownDevice({
      clientId: input.clientId,
      deviceName: input.deviceName,
      platform: input.platform,
      isHostClient: input.isHostClient,
    });

    const cfg = await getSettings();
    if (!cfg.syncDevicePluginSettings) {
      return {
        serverId: store.getServerId(),
        hostHostname: store.getHostHostname(),
        hostPlatform: store.getHostPlatform(),
        serverRev: store.getState().serverRev,
        hostPluginSettingsRev: store.getHostPluginSettingsRev(),
        seeded: false,
        mode: "in_sync",
        settingsToApply: {},
        hostShouldPushKeys: [],
        conflictCount: 0,
        connectedDevices: store.getConnectedDevices(),
      };
    }

    const result = reconcileHandshake(store.getState(), {
      clientId: input.clientId,
      isHostClient: input.isHostClient,
      lastSyncedServerRev: input.lastSyncedServerRev,
      localHashes: input.localHashes,
      locallyModifiedKeys: input.locallyModifiedKeys,
      hostSeedValues: input.hostSeedValues,
    });

    if (result.nextState !== store.getState()) {
      store.setState(result.nextState);
    }

    if (result.seeded) {
      const keys = Object.keys(result.broadcastSettings ?? {});
      store.recordEvent(
        "seed",
        input.deviceName,
        keys.length > 0
          ? `Seeded host plugin settings (${formatSettingLabels(keys)})`
          : "Seeded empty host plugin-settings snapshot",
      );
      store.broadcast(
        {
          kind: "full_reset",
          serverRev: result.nextState.serverRev,
          originClientId: input.clientId,
          settings: result.broadcastSettings,
          reason: "Host snapshot initialized",
        },
        input.clientId,
      );
    } else if (!input.isHostClient && result.conflictCount > 0) {
      store.recordEvent(
        "reconnect_host_wins",
        input.deviceName,
        `Reconciled ${result.conflictCount} divergent plugin setting${result.conflictCount === 1 ? "" : "s"} from host`,
      );
    }

    return {
      serverId: store.getServerId(),
      hostHostname: store.getHostHostname(),
      hostPlatform: store.getHostPlatform(),
      serverRev: result.nextState.serverRev,
      hostPluginSettingsRev: store.getHostPluginSettingsRev(),
      seeded: result.seeded,
      mode: result.mode,
      settingsToApply: result.settingsToApply,
      hostShouldPushKeys: result.hostShouldPushKeys,
      conflictCount: result.conflictCount,
      connectedDevices: store.getConnectedDevices(),
    };
  }

  async function handlePush(
    input: RpcInput<typeof pushRpc>,
  ): Promise<RpcOutput<typeof pushRpc>> {
    await store.ensureInitialized();
    store.touchDevice(input.clientId);

    const cfg = await getSettings();
    if (!cfg.syncDevicePluginSettings && !input.forceHostOverwrite) {
      return {
        serverRev: store.getState().serverRev,
        acceptedKeys: [],
        rejectedSettings: {},
      };
    }

    const result = applyClientPush(store.getState(), {
      clientId: input.clientId,
      isHostClient: input.isHostClient,
      baseServerRev: input.baseServerRev,
      forceHostOverwrite: input.forceHostOverwrite,
      settings: input.settings,
    });

    if (result.changed) {
      store.setState(result.nextState);
      const changedKeys = Object.keys(result.broadcastSettings);
      const actor =
        input.deviceName || (input.isHostClient ? store.getHostHostname() : input.clientId);

      store.recordEvent(
        input.forceHostOverwrite ? "host_overwrite" : "push",
        actor,
        input.forceHostOverwrite
          ? `Host pushed authoritative plugin settings (${formatSettingLabels(changedKeys) || "no diff"})`
          : `Synced ${formatSettingLabels(changedKeys)} (rev ${result.nextState.serverRev})`,
      );

      store.broadcast(
        {
          kind: input.forceHostOverwrite ? "full_reset" : "patch",
          serverRev: result.nextState.serverRev,
          originClientId: input.clientId,
          settings: result.broadcastSettings,
          ...(input.forceHostOverwrite ? { reason: "Host pushed authoritative snapshot" } : {}),
        },
        input.clientId,
      );
    }

    const rejectedKeys = Object.keys(result.rejectedSettings);
    if (rejectedKeys.length > 0) {
      store.recordEvent(
        "reconnect_host_wins",
        input.deviceName || input.clientId,
        `Rejected stale update for ${formatSettingLabels(rejectedKeys)} (host kept newer state)`,
      );
    }

    return {
      serverRev: result.nextState.serverRev,
      acceptedKeys: result.acceptedKeys,
      rejectedSettings: result.rejectedSettings,
    };
  }

  async function handlePullFull(
    input: RpcInput<typeof pullFullRpc>,
  ): Promise<RpcOutput<typeof pullFullRpc>> {
    await store.ensureInitialized();
    store.touchDevice(input.clientId);
    const snap = store.getState();
    return {
      serverId: store.getServerId(),
      serverRev: snap.serverRev,
      hostPluginSettingsRev: store.getHostPluginSettingsRev(),
      settings: snap.settings,
    };
  }

  async function handleDraftHandshake(
    input: RpcInput<typeof draftHandshakeRpc>,
  ): Promise<RpcOutput<typeof draftHandshakeRpc>> {
    await store.ensureInitialized();
    store.touchDevice(input.clientId);

    const cfg = await getSettings();
    const serverEntries = store.getDraftEntries();
    const currentRevs: Record<string, number> = {};
    for (const [k, entry] of Object.entries(serverEntries)) {
      currentRevs[k] = entry.rev;
    }

    if (!cfg.syncSessionInputs) {
      return {
        draftRev: store.getDraftRev(),
        draftEntriesToApply: {},
        currentRevs,
        seeded: false,
      };
    }

    const serverId = store.getServerId();
    // Seed any unseen non-empty drafts from the local host machine (e.g. initial boot or after toggle on).
    if (input.isHostClient && input.hostSeedDrafts) {
      const unseenSeed: Record<string, { baseRev: number; record: SyncedDraftRecord }> = {};
      for (const [k, rec] of Object.entries(input.hostSeedDrafts)) {
        if (!isServerDraftKey(k, serverId)) continue;
        if (!serverEntries[k] && hashDraftRecord(rec) !== EMPTY_DRAFT_HASH) {
          unseenSeed[k] = { baseRev: 0, record: rec };
        }
      }
      if (store.getDraftRev() === 0 || Object.keys(unseenSeed).length > 0) {
        const seedRes = store.applyDraftUpdates(input.clientId, unseenSeed, {
          allowSeedWhenEmpty: true,
          forceAccept: true,
        });
        if (Object.keys(seedRes.changedEntries).length > 0) {
          store.broadcast(
            {
              kind: "draft_reset",
              serverRev: store.getState().serverRev,
              draftRev: seedRes.draftRev,
              originClientId: input.clientId,
              originDeviceName: input.deviceName,
              draftEntries: seedRes.changedEntries,
              reason: "Host session inputs initialized",
            },
            input.clientId,
          );
        }
      }
    }

    const latestEntries = store.getDraftEntries();
    const latestRevs: Record<string, number> = {};
    for (const [k, entry] of Object.entries(latestEntries)) {
      latestRevs[k] = entry.rev;
    }

    // Align connecting/reconnecting device directly with the host daemon's current state.
    const draftEntriesToApply: Record<string, SyncedDraftEntry> = {};
    for (const [draftKey, entry] of Object.entries(latestEntries)) {
      if (!isServerDraftKey(draftKey, serverId)) continue;
      const localHash = input.localHashes[draftKey] ?? EMPTY_DRAFT_HASH;
      const serverHash = hashDraftRecord(entry.record);
      if (localHash !== serverHash) {
        draftEntriesToApply[draftKey] = entry;
      }
    }

    // Remotes reconnecting with stale local drafts absent on host clear them to match host state.
    if (!input.isHostClient) {
      const now = Date.now();
      for (const [draftKey, localHash] of Object.entries(input.localHashes)) {
        if (!isServerDraftKey(draftKey, serverId)) continue;
        if (localHash !== EMPTY_DRAFT_HASH && !latestEntries[draftKey]) {
          draftEntriesToApply[draftKey] = {
            rev: 0,
            record: {
              input: { text: "", attachments: [] },
              lifecycle: "abandoned",
              updatedAt: now,
              version: 1,
            },
            updatedBy: "host-daemon",
            updatedAt: now,
          };
        }
      }
    }

    return {
      draftRev: store.getDraftRev(),
      draftEntriesToApply,
      currentRevs: latestRevs,
      seeded: false,
    };
  }

  async function handleDraftPush(
    input: RpcInput<typeof draftPushRpc>,
  ): Promise<RpcOutput<typeof draftPushRpc>> {
    await store.ensureInitialized();
    store.touchDevice(input.clientId);

    const cfg = await getSettings();
    if (!cfg.syncSessionInputs) {
      return {
        draftRev: store.getDraftRev(),
        acceptedRevs: {},
        rejectedEntries: {},
      };
    }

    const res = store.applyDraftUpdates(input.clientId, input.drafts);
    if (res.changed && Object.keys(res.changedEntries).length > 0) {
      const actor =
        input.deviceName || (input.isHostClient ? store.getHostHostname() : input.clientId);
      store.broadcast(
        {
          kind: "draft_patch",
          serverRev: store.getState().serverRev,
          draftRev: res.draftRev,
          originClientId: input.clientId,
          originDeviceName: actor,
          draftEntries: res.changedEntries,
        },
        input.clientId,
      );
    }

    return {
      draftRev: res.draftRev,
      acceptedRevs: res.acceptedRevs,
      rejectedEntries: res.rejectedEntries,
    };
  }

  async function handleGetDraft(
    input: RpcInput<typeof getDraftRpc>,
  ): Promise<RpcOutput<typeof getDraftRpc>> {
    await store.ensureInitialized();
    const cfg = await getSettings();
    if (!cfg.syncSessionInputs || !isServerDraftKey(input.syncKey, store.getServerId())) {
      return {
        draftRev: store.getDraftRev(),
        entry: null,
      };
    }
    const entry = store.getDraftEntries()[input.syncKey] ?? null;
    return {
      draftRev: store.getDraftRev(),
      entry,
    };
  }

  async function handleUploadDraftBlob(
    input: RpcInput<typeof uploadDraftBlobRpc>,
  ): Promise<RpcOutput<typeof uploadDraftBlobRpc>> {
    await store.ensureInitialized();
    const saved = await store.saveDraftBlob(input);
    return {
      ok: true,
      blobId: saved.blobId,
      byteSize: saved.byteSize,
    };
  }

  async function handleDownloadDraftBlob(
    input: RpcInput<typeof downloadDraftBlobRpc>,
  ): Promise<RpcOutput<typeof downloadDraftBlobRpc>> {
    await store.ensureInitialized();
    return await store.readDraftBlob(input.blobId);
  }

  async function handleReportDeviceSnapshot(
    input: RpcInput<typeof reportDeviceSnapshotRpc>,
  ): Promise<RpcOutput<typeof reportDeviceSnapshotRpc>> {
    await store.ensureInitialized();
    const updatedAt = store.saveDeviceSnapshot({
      clientId: input.clientId,
      deviceName: input.deviceName,
      platform: input.platform,
      isHostClient: input.isHostClient,
      snapshot: input.snapshot,
    });
    return {
      ok: true,
      updatedAt,
      knownDevices: store.getKnownDevices(),
    };
  }

  async function handleRequestDeviceSnapshots(
    input: RpcInput<typeof requestDeviceSnapshotsRpc>,
  ): Promise<RpcOutput<typeof requestDeviceSnapshotsRpc>> {
    await store.ensureInitialized();
    const requestedCount = store.requestAllDeviceSnapshots(input.requesterClientId);
    return {
      requestedCount,
      knownDevices: store.getKnownDevices(),
    };
  }

  async function handleCopyDeviceSettings(
    input: RpcInput<typeof copyDeviceSettingsRpc>,
  ): Promise<RpcOutput<typeof copyDeviceSettingsRpc>> {
    await store.ensureInitialized();
    store.touchDevice(input.requestedByClientId);

    const uniqueTargets = Array.from(
      new Set(input.targetClientIds.filter((id) => id && id !== input.sourceClientId)),
    );
    if (uniqueTargets.length === 0) {
      throw new Error("Select at least one target device different from the source device.");
    }

    if (store.isDeviceOnline(input.sourceClientId)) {
      await store.requestLiveDeviceSnapshot(input.sourceClientId, 1_200);
    }

    const sourceSnapshot = store.getDeviceSnapshot(input.sourceClientId);
    if (!sourceSnapshot) {
      throw new Error(
        "The selected source device has no saved device settings snapshot yet. Open Paseo on that device and try again.",
      );
    }

    const sourceDevice = store.getKnownDevice(input.sourceClientId);
    const sourceDeviceName = sourceDevice?.deviceName ?? input.sourceClientId;
    const requesterName =
      store.getKnownDevice(input.requestedByClientId)?.deviceName ?? input.requestedByClientId;

    transferSeq += 1;
    const transferId = `copy_${Date.now().toString(36)}_${transferSeq}`;
    const transfer: DeviceSettingsTransfer = {
      transferId,
      sourceClientId: input.sourceClientId,
      sourceDeviceName,
      sections: [...input.sections],
      snapshot: sourceSnapshot,
      createdAt: Date.now(),
    };

    const appliedLiveDeviceNames: string[] = [];
    const queuedOfflineDeviceNames: string[] = [];

    for (const targetClientId of uniqueTargets) {
      const targetName = store.getKnownDevice(targetClientId)?.deviceName ?? targetClientId;
      // Persist pending transfer first so an in-flight disconnect still applies on reconnect.
      store.queuePendingTransfer(targetClientId, transfer);
      const sent = store.sendToClient(targetClientId, {
        kind: "apply_device_settings",
        serverRev: store.getState().serverRev,
        originClientId: input.requestedByClientId,
        deviceTransfer: transfer,
      });
      if (sent) {
        appliedLiveDeviceNames.push(targetName);
      } else {
        queuedOfflineDeviceNames.push(targetName);
      }
    }

    const sectionSummary = formatSectionLabels(input.sections);
    const allTargetNames = [...appliedLiveDeviceNames, ...queuedOfflineDeviceNames];
    const targetSummary =
      allTargetNames.length <= 2
        ? allTargetNames.join(", ")
        : `${allTargetNames.slice(0, 2).join(", ")} +${allTargetNames.length - 2} more`;

    store.recordEvent(
      "device_settings_copy",
      requesterName,
      `Copied ${sectionSummary} from ${sourceDeviceName} to ${targetSummary}`,
    );
    store.broadcastDevices();

    return {
      transferId,
      sourceDeviceName,
      appliedLiveDeviceNames,
      queuedOfflineDeviceNames,
      sections: [...input.sections],
      knownDevices: store.getKnownDevices(),
    };
  }

  async function handleAckDeviceTransfer(
    input: RpcInput<typeof ackDeviceTransferRpc>,
  ): Promise<RpcOutput<typeof ackDeviceTransferRpc>> {
    await store.ensureInitialized();
    const ok = store.clearPendingTransfer(input.clientId, input.transferId);
    return { ok };
  }

  async function handleGetStatus(
    _input: RpcInput<typeof getStatusRpc>,
  ): Promise<RpcOutput<typeof getStatusRpc>> {
    await store.ensureInitialized();
    const snap = store.getState();
    const devicePluginSettingsKeys = Object.entries(snap.settings)
      .filter(([, entry]) => entry.value !== null)
      .map(([key]) => {
        const parsed = parseDevicePluginSettingKey(key);
        return parsed ? `${parsed.pluginId}/${parsed.settingsId}` : key;
      })
      .sort();

    return {
      serverId: store.getServerId(),
      hostHostname: store.getHostHostname(),
      hostPlatform: store.getHostPlatform(),
      serverRev: snap.serverRev,
      draftRev: store.getDraftRev(),
      hostPluginSettingsRev: store.getHostPluginSettingsRev(),
      devicePluginSettingsKeys,
      hostPluginSettingsFiles: store.getHostPluginSettingsFiles(),
      connectedDevices: store.getConnectedDevices(),
      knownDevices: store.getKnownDevices(),
      recentEvents: store.getRecentEvents(),
    };
  }

  const execRunner = createDefaultExecRunner();

  function buildHostTransferEnv(): HostTransferEnv {
    return {
      serverId: store.getServerId(),
      hostname: store.getHostHostname(),
      platform: process.platform,
      arch: process.arch,
      homeDir: os.homedir(),
      paseoHome: store.getPaseoHome(),
      exec: execRunner,
    };
  }

  async function handleHostSummary(): Promise<RpcOutput<typeof hostSummaryRpc>> {
    await store.ensureInitialized();
    return getHostSummary(buildHostTransferEnv());
  }

  async function handleExportHostBundle(
    input: RpcInput<typeof exportHostBundleRpc>,
  ): Promise<RpcOutput<typeof exportHostBundleRpc>> {
    await store.ensureInitialized();
    return exportHostBundle(buildHostTransferEnv(), input);
  }

  async function handleExportHostPluginArchive(
    input: RpcInput<typeof exportHostPluginArchiveRpc>,
  ): Promise<RpcOutput<typeof exportHostPluginArchiveRpc>> {
    await store.ensureInitialized();
    return exportLocalPluginArchive(buildHostTransferEnv(), input.pluginId);
  }

  async function handleUploadHostPluginArchive(
    input: RpcInput<typeof uploadHostPluginArchiveRpc>,
  ): Promise<RpcOutput<typeof uploadHostPluginArchiveRpc>> {
    await store.ensureInitialized();
    return stageUploadedPluginArchive(buildHostTransferEnv(), input);
  }

  const importJobs = new Map<
    string,
    {
      status: "running" | "done" | "error";
      progress?: string;
      result?: HostImportResult;
      error?: string;
      updatedAt: number;
    }
  >();

  function pruneImportJobs(): void {
    const cutoff = Date.now() - 30 * 60_000;
    for (const [id, job] of importJobs) {
      if (job.updatedAt < cutoff && job.status !== "running") {
        importJobs.delete(id);
      }
    }
  }

  async function handleImportHostBundle(
    input: RpcInput<typeof importHostBundleRpc>,
  ): Promise<RpcOutput<typeof importHostBundleRpc>> {
    await store.ensureInitialized();
    const res = await importHostBundle(buildHostTransferEnv(), input);
    if (!input.dryRun) {
      store.recordEvent(
        "host_settings_copy",
        input.bundle.sourceHostname || input.bundle.sourceServerId,
        `Pasted ${formatHostSectionLabels(input.bundle.sections)} from ${input.bundle.sourceHostname} (+${res.pluginsInstalled.length} installed, -${res.pluginsUninstalled.length} uninstalled)`,
      );
    }
    return res;
  }

  async function handleStartHostImport(
    input: RpcInput<typeof startHostImportRpc>,
  ): Promise<RpcOutput<typeof startHostImportRpc>> {
    await store.ensureInitialized();
    pruneImportJobs();
    const env = buildHostTransferEnv();
    const job: {
      status: "running" | "done" | "error";
      progress?: string;
      result?: HostImportResult;
      error?: string;
      updatedAt: number;
    } = {
      status: "running",
      progress: `Applying settings & plugins on ${env.hostname}…`,
      updatedAt: Date.now(),
    };
    importJobs.set(input.transferId, job);

    // Run outside the 30s RPC window so multi-plugin installs on mobile/remote hosts never time out.
    void importHostBundle(env, input)
      .then((res) => {
        if (!input.dryRun) {
          store.recordEvent(
            "host_settings_copy",
            input.bundle.sourceHostname || input.bundle.sourceServerId,
            `Pasted ${formatHostSectionLabels(input.bundle.sections)} from ${input.bundle.sourceHostname} (+${res.pluginsInstalled.length} installed, -${res.pluginsUninstalled.length} uninstalled)`,
          );
        }
        job.status = "done";
        job.result = res;
        job.progress = "Done";
        job.updatedAt = Date.now();
      })
      .catch((err) => {
        job.status = "error";
        job.error = err instanceof Error ? err.message : String(err);
        job.updatedAt = Date.now();
      });

    return { accepted: true, transferId: input.transferId };
  }

  async function handleGetHostImportStatus(
    input: RpcInput<typeof getHostImportStatusRpc>,
  ): Promise<RpcOutput<typeof getHostImportStatusRpc>> {
    pruneImportJobs();
    const job = importJobs.get(input.transferId);
    if (!job) {
      return { status: "not_found" };
    }
    return {
      status: job.status,
      progress: job.progress,
      result: job.result,
      error: job.error,
    };
  }

  return {
    handleHandshake,
    handlePush,
    handlePullFull,
    handleDraftHandshake,
    handleDraftPush,
    handleGetDraft,
    handleUploadDraftBlob,
    handleDownloadDraftBlob,
    handleReportDeviceSnapshot,
    handleRequestDeviceSnapshots,
    handleCopyDeviceSettings,
    handleAckDeviceTransfer,
    handleGetStatus,
    handleHostSummary,
    handleExportHostBundle,
    handleExportHostPluginArchive,
    handleUploadHostPluginArchive,
    handleImportHostBundle,
    handleStartHostImport,
    handleGetHostImportStatus,
  };
}
