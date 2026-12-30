import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  type HostImportResult,
  type HostPluginDescriptor,
  type HostSummary,
  exportHostBundleRpc,
  exportHostPluginArchiveRpc,
  getHostImportStatusRpc,
  hostSummaryRpc,
  importHostBundleRpc,
  startHostImportRpc,
  uploadHostPluginArchiveRpc,
} from "../shared/contracts";
import type { HostSettingsSectionId } from "../shared/host-settings";

export interface RegisteredSynclyHost {
  readonly instanceId: string;
  readonly serverId: string;
  readonly hostname: string;
  readonly platform: string;
  readonly summary: HostSummary | null;
  readonly lastRefreshedAt: number | null;
  readonly lastError: string | null;
}

interface InternalHostEntry {
  readonly instanceId: string;
  readonly client: PluginClientContext;
  readonly registeredAt: number;
  serverId: string;
  hostname: string;
  platform: string;
  summary: HostSummary | null;
  lastRefreshedAt: number | null;
  lastError: string | null;
}

interface GlobalHostRegistryState {
  readonly entries: Map<string, InternalHostEntry>;
  readonly listeners: Set<() => void>;
  snapshot: RegisteredSynclyHost[];
}

const HOST_REGISTRY_KEY = Symbol.for("syncly.hostRegistry.v1");

function getRegistryState(): GlobalHostRegistryState {
  const g = globalThis as Record<symbol, unknown>;
  let state = g[HOST_REGISTRY_KEY] as GlobalHostRegistryState | undefined;
  if (!state) {
    state = {
      entries: new Map(),
      listeners: new Set(),
      snapshot: [],
    };
    g[HOST_REGISTRY_KEY] = state;
  }
  return state;
}

function rebuildSnapshot(state: GlobalHostRegistryState): void {
  // Deduplicate by serverId (newest active instance wins on reload); keep unresolved instances keyed by instanceId.
  const byKey = new Map<string, InternalHostEntry>();
  for (const entry of state.entries.values()) {
    const key = entry.serverId || entry.instanceId;
    const prev = byKey.get(key);
    if (!prev || entry.registeredAt >= prev.registeredAt) {
      byKey.set(key, entry);
    }
  }

  state.snapshot = Array.from(byKey.values())
    .map((e) => ({
      instanceId: e.instanceId,
      serverId: e.serverId,
      hostname: e.hostname || e.summary?.hostname || e.serverId || "Connecting host…",
      platform: e.platform || e.summary?.platform || "unknown",
      summary: e.summary,
      lastRefreshedAt: e.lastRefreshedAt,
      lastError: e.lastError,
    }))
    .sort((a, b) => a.hostname.localeCompare(b.hostname));
}

function notifyListeners(state: GlobalHostRegistryState): void {
  rebuildSnapshot(state);
  for (const listener of state.listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function registerSynclyHostInstance(input: {
  instanceId: string;
  client: PluginClientContext;
  serverId?: string;
  hostname?: string;
  platform?: string;
}): () => void {
  const state = getRegistryState();
  state.entries.set(input.instanceId, {
    instanceId: input.instanceId,
    client: input.client,
    registeredAt: Date.now(),
    serverId: input.serverId ?? "",
    hostname: input.hostname ?? "",
    platform: input.platform ?? "",
    summary: null,
    lastRefreshedAt: null,
    lastError: null,
  });
  notifyListeners(state);

  return () => {
    if (state.entries.delete(input.instanceId)) {
      notifyListeners(state);
    }
  };
}

export function updateSynclyHostMeta(
  instanceId: string,
  patch: { serverId?: string; hostname?: string; platform?: string },
): void {
  const state = getRegistryState();
  const entry = state.entries.get(instanceId);
  if (!entry) return;
  let changed = false;
  if (patch.serverId && entry.serverId !== patch.serverId) {
    entry.serverId = patch.serverId;
    changed = true;
  }
  if (patch.hostname && entry.hostname !== patch.hostname) {
    entry.hostname = patch.hostname;
    changed = true;
  }
  if (patch.platform && entry.platform !== patch.platform) {
    entry.platform = patch.platform;
    changed = true;
  }
  if (changed) notifyListeners(state);
}

export function subscribeSynclyHosts(listener: () => void): () => void {
  const state = getRegistryState();
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

export function getSynclyHostsSnapshot(): readonly RegisteredSynclyHost[] {
  return getRegistryState().snapshot;
}

function findEntryByServerId(serverId: string): InternalHostEntry | null {
  const state = getRegistryState();
  let match: InternalHostEntry | null = null;
  for (const entry of state.entries.values()) {
    if (entry.serverId !== serverId) continue;
    if (!match || entry.registeredAt >= match.registeredAt) {
      match = entry;
    }
  }
  return match;
}

/** Fetches fresh HostSummary metadata from every connected host that has Syncly loaded. */
export async function refreshAllSynclyHostSummaries(): Promise<readonly RegisteredSynclyHost[]> {
  const state = getRegistryState();
  const activeEntries = Array.from(state.entries.values());

  await Promise.all(
    activeEntries.map(async (entry) => {
      try {
        const summary = await entry.client.rpc(hostSummaryRpc, {});
        entry.serverId = summary.serverId;
        entry.hostname = summary.hostname;
        entry.platform = summary.platform;
        entry.summary = summary;
        entry.lastRefreshedAt = Date.now();
        entry.lastError = null;
      } catch (err) {
        entry.lastError =
          err instanceof Error ? err.message : "Host does not support host copy (reload Syncly).";
      }
    }),
  );

  notifyListeners(state);
  return state.snapshot;
}

export interface HostCopyRunInput {
  sourceServerId: string;
  targetServerIds: string[];
  sections: HostSettingsSectionId[];
  uninstallExtraPlugins: boolean;
  overwriteLocalPlugins: boolean;
  dryRun?: boolean;
  onProgress?: (status: string) => void;
}

export interface HostCopyRunOutput {
  transferId: string;
  sourceHostname: string;
  dryRun: boolean;
  sourcePlugins: readonly HostPluginDescriptor[];
  results: HostImportResult[];
  errors: Array<{ serverId: string; hostname: string; error: string }>;
}

/**
 * Orchestrates host-to-host copy & paste directly through the Paseo client's active
 * authenticated RPC connections to each connected host.
 */
export async function copyHostSettingsAcrossHosts(
  input: HostCopyRunInput,
): Promise<HostCopyRunOutput> {
  const source = findEntryByServerId(input.sourceServerId);
  if (!source) {
    throw new Error("Source host is no longer connected.");
  }

  const targets = input.targetServerIds
    .filter((id) => id !== input.sourceServerId)
    .map((id) => ({ id, entry: findEntryByServerId(id) }));

  if (targets.length === 0) {
    throw new Error("Select at least one target host.");
  }

  const transferId = `hostcopy_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const dryRun = Boolean(input.dryRun);
  const sourceLabel = source.hostname || source.serverId;

  input.onProgress?.(`Exporting settings from ${sourceLabel}…`);
  const exported = await source.client.rpc(exportHostBundleRpc, {
    sections: input.sections,
    includeLocalPluginArchives: !dryRun && input.sections.includes("plugins"),
  });

  // Transfer each local directory plugin archive once from source -> every online target host.
  const localPluginIds = dryRun ? [] : exported.localPluginIdsToTransfer;
  const uploadedErrors = new Map<string, string[]>();

  for (let i = 0; i < localPluginIds.length; i += 1) {
    const pluginId = localPluginIds[i]!;
    input.onProgress?.(
      `Bundling local plugin ${pluginId} (${i + 1}/${localPluginIds.length})…`,
    );
    const archive = await source.client.rpc(exportHostPluginArchiveRpc, { pluginId });
    if (!archive.found || !archive.gzipBase64) {
      for (const t of targets) {
        const list = uploadedErrors.get(t.id) ?? [];
        list.push(`Could not archive local plugin '${pluginId}': ${archive.error ?? "not found"}`);
        uploadedErrors.set(t.id, list);
      }
      continue;
    }

    await Promise.all(
      targets.map(async (t) => {
        if (!t.entry) return;
        try {
          await t.entry.client.rpc(uploadHostPluginArchiveRpc, {
            transferId,
            pluginId,
            gzipBase64: archive.gzipBase64!,
          });
        } catch (err) {
          const list = uploadedErrors.get(t.id) ?? [];
          list.push(
            `Failed to upload local plugin '${pluginId}': ${err instanceof Error ? err.message : String(err)}`,
          );
          uploadedErrors.set(t.id, list);
        }
      }),
    );
  }

  // Import bundle into each target host.
  const results: HostImportResult[] = [];
  const errors: Array<{ serverId: string; hostname: string; error: string }> = [];

  for (let i = 0; i < targets.length; i += 1) {
    const t = targets[i]!;
    const targetLabel = t.entry?.hostname || t.id;
    if (!t.entry) {
      errors.push({ serverId: t.id, hostname: targetLabel, error: "Target host disconnected." });
      continue;
    }

    input.onProgress?.(
      dryRun
        ? `Previewing changes on ${targetLabel} (${i + 1}/${targets.length})…`
        : `Applying settings & plugins to ${targetLabel} (${i + 1}/${targets.length})…`,
    );

    try {
      const importPayload = {
        transferId,
        bundle: exported.bundle,
        uninstallExtraPlugins: input.uninstallExtraPlugins,
        overwriteLocalPlugins: input.overwriteLocalPlugins,
        dryRun,
      };
      let res: HostImportResult;
      if (dryRun) {
        res = await t.entry.client.rpc(importHostBundleRpc, importPayload);
      } else {
        // Prefer async start + status polling so multi-plugin installs never hit Paseo's 30s RPC timeout.
        let startedAsync = false;
        try {
          const started = await t.entry.client.rpc(startHostImportRpc, importPayload);
          startedAsync = Boolean(started.accepted);
        } catch (startErr) {
          const msg = startErr instanceof Error ? startErr.message : String(startErr);
          if (!/unknown|not found|unhandled|method|does not contribute/i.test(msg)) {
            throw startErr;
          }
        }
        if (startedAsync) {
          const deadline = Date.now() + 6 * 60_000;
          let resolved: HostImportResult | null = null;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 1_500));
            const st = await t.entry.client.rpc(getHostImportStatusRpc, { transferId });
            if (st.progress) {
              input.onProgress?.(`${st.progress} (${i + 1}/${targets.length})`);
            }
            if (st.status === "done" && st.result) {
              resolved = st.result;
              break;
            }
            if (st.status === "error") {
              throw new Error(st.error || "Host import failed.");
            }
            if (st.status === "not_found") {
              throw new Error("Host import job disappeared (target Syncly may have reloaded).");
            }
          }
          if (!resolved) {
            throw new Error("Timed out waiting for host import to finish.");
          }
          res = resolved;
        } else {
          res = await t.entry.client.rpc(importHostBundleRpc, importPayload);
        }
      }
      const extraWarns = uploadedErrors.get(t.id);
      if (extraWarns && extraWarns.length > 0) {
        res.warnings = [...extraWarns, ...res.warnings];
      }
      results.push(res);
    } catch (err) {
      errors.push({
        serverId: t.id,
        hostname: targetLabel,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!dryRun) {
    input.onProgress?.("Refreshing connected host summaries…");
    await refreshAllSynclyHostSummaries().catch(() => {});
  }

  return {
    transferId,
    sourceHostname: exported.bundle.sourceHostname || sourceLabel,
    dryRun,
    sourcePlugins: exported.bundle.plugins ?? [],
    results,
    errors,
  };
}
