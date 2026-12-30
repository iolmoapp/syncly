import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  DEFAULT_SYNCLY_SETTINGS,
  type SynclySettings,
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
  syncStreamSub,
  synclySettings,
  uploadDraftBlobRpc,
  uploadHostPluginArchiveRpc,
} from "./shared/contracts";
import { createSynclyHandlers } from "./server/handlers";
import { SynclyStore, resolvePaseoHome } from "./server/store";
import {
  buildAgentDraftKey,
  buildNewWorkspaceSyncKey,
  buildWorkspaceDraftSyncKey,
} from "./shared/session-inputs";

export default function contribute(server: PluginServerContext) {
  const registeredSettings = server.registerSettings(synclySettings);

  async function readSettings(): Promise<SynclySettings> {
    try {
      const res = await registeredSettings.read();
      if (res.status === "ready") return res.values;
    } catch {
      // Fall back to defaults.
    }
    return DEFAULT_SYNCLY_SETTINGS;
  }

  const store = new SynclyStore(resolvePaseoHome(), {
    shouldBroadcastHostPluginSettings: async () => (await readSettings()).syncHostPluginSettings,
  });
  void store.ensureInitialized().catch((err) => {
    console.error("[Syncly] Failed to initialize store:", err);
  });

  const handlers = createSynclyHandlers(store, readSettings);

  server.handle(handshakeRpc, handlers.handleHandshake);
  server.handle(pushRpc, handlers.handlePush);
  server.handle(pullFullRpc, handlers.handlePullFull);
  server.handle(draftHandshakeRpc, handlers.handleDraftHandshake);
  server.handle(draftPushRpc, handlers.handleDraftPush);
  server.handle(getDraftRpc, handlers.handleGetDraft);
  server.handle(uploadDraftBlobRpc, handlers.handleUploadDraftBlob);
  server.handle(downloadDraftBlobRpc, handlers.handleDownloadDraftBlob);
  server.handle(reportDeviceSnapshotRpc, handlers.handleReportDeviceSnapshot);
  server.handle(requestDeviceSnapshotsRpc, handlers.handleRequestDeviceSnapshots);
  server.handle(copyDeviceSettingsRpc, handlers.handleCopyDeviceSettings);
  server.handle(ackDeviceTransferRpc, handlers.handleAckDeviceTransfer);
  server.handle(getStatusRpc, handlers.handleGetStatus);
  server.handle(hostSummaryRpc, handlers.handleHostSummary);
  server.handle(exportHostBundleRpc, handlers.handleExportHostBundle);
  server.handle(exportHostPluginArchiveRpc, handlers.handleExportHostPluginArchive);
  server.handle(uploadHostPluginArchiveRpc, handlers.handleUploadHostPluginArchive);
  server.handle(importHostBundleRpc, handlers.handleImportHostBundle);
  server.handle(startHostImportRpc, handlers.handleStartHostImport);
  server.handle(getHostImportStatusRpc, handlers.handleGetHostImportStatus);

  const broadcastHostDraftCleared = async (draftKey: string) => {
    await store.ensureInitialized();
    const cfg = await readSettings();
    if (!cfg.syncSessionInputs) return;
    const res = store.markDraftSentByHost(draftKey);
    if (!res) return;
    store.broadcast({
      kind: "draft_patch",
      serverRev: store.getState().serverRev,
      draftRev: res.draftRev,
      originDeviceName: store.getHostHostname(),
      draftEntries: { [draftKey]: res.clearedEntry },
      reason: "message_sent",
    });
  };

  const stopTurnHook = server.addHook("agent.turn.before", async ({ agent }) => {
    if (agent.background) return;
    await store.ensureInitialized();
    await broadcastHostDraftCleared(buildAgentDraftKey(store.getServerId(), agent.id));
  });

  const stopCreateAgentHook = server.addHook("agent.create.after", async ({ agent }) => {
    if (agent.background || !agent.workspaceId) return;
    await store.ensureInitialized();
    await broadcastHostDraftCleared(
      buildWorkspaceDraftSyncKey(store.getServerId(), agent.workspaceId),
    );
  });

  const stopCreateWorkspaceHook = server.addHook("workspace.create.after", async () => {
    await store.ensureInitialized();
    await broadcastHostDraftCleared(buildNewWorkspaceSyncKey(store.getServerId()));
  });

  server.handle(syncStreamSub, async (input, { push, signal }) => {
    await store.ensureInitialized();
    if (signal.aborted) return () => {};

    const emit = (event: Parameters<typeof push>[0]) => {
      if (signal.aborted) return;
      void push(event).catch(() => {});
    };

    const removeSubscriber = store.addSubscriber({
      clientId: input.clientId,
      deviceName: input.deviceName,
      platform: input.platform,
      isHostClient: input.isHostClient,
      emit,
    });

    // Deliver any device-settings copy queued while this device was offline.
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;
    const pending = store.getPendingTransfer(input.clientId);
    if (pending) {
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        if (signal.aborted) return;
        const stillPending = store.getPendingTransfer(input.clientId);
        if (!stillPending) return;
        emit({
          kind: "apply_device_settings",
          serverRev: store.getState().serverRev,
          deviceTransfer: stillPending,
        });
      }, 150);
      pendingTimer.unref?.();
    }

    const pingTimer = setInterval(() => {
      if (signal.aborted) return;
      emit({
        kind: "ping",
        serverRev: store.getState().serverRev,
      });
    }, 25_000);
    pingTimer.unref?.();

    const cleanup = () => {
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      clearInterval(pingTimer);
      removeSubscriber();
    };

    signal.addEventListener("abort", cleanup, { once: true });
    return cleanup;
  });

  return async () => {
    stopTurnHook();
    stopCreateAgentHook();
    stopCreateWorkspaceHook();
    await store.dispose();
  };
}
