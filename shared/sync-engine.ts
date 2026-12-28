import type { SyncEntry } from "./contracts.ts";
import { hashSettingValue, isSyncedPluginSettingKey } from "./plugin-settings.ts";

export interface SyncStateSnapshot {
  serverRev: number;
  settings: Record<string, SyncEntry>;
}

export interface HandshakeRequest {
  clientId: string;
  isHostClient: boolean;
  lastSyncedServerRev: number;
  localHashes: Record<string, string>;
  locallyModifiedKeys?: readonly string[];
  hostSeedValues?: Record<string, string | null>;
}

export interface HandshakeResult {
  nextState: SyncStateSnapshot;
  seeded: boolean;
  mode:
    | "seeded_from_host"
    | "host_authoritative_pull"
    | "host_reconcile"
    | "in_sync"
    | "awaiting_host_seed";
  settingsToApply: Record<string, SyncEntry>;
  hostShouldPushKeys: string[];
  conflictCount: number;
  broadcastSettings?: Record<string, SyncEntry>;
}

export interface PushRequest {
  clientId: string;
  isHostClient: boolean;
  baseServerRev: number;
  forceHostOverwrite?: boolean;
  settings: Record<string, string | null>;
}

export interface PushResult {
  nextState: SyncStateSnapshot;
  changed: boolean;
  acceptedKeys: string[];
  rejectedSettings: Record<string, SyncEntry>;
  broadcastSettings: Record<string, SyncEntry>;
}

export function createEmptySyncState(): SyncStateSnapshot {
  return {
    serverRev: 0,
    settings: {},
  };
}

/**
 * Reconciles a connecting/reconnecting device against the host daemon's current plugin-settings state.
 *
 * Simple hub alignment model:
 * - Remotes can only connect while the host daemon is running; on reconnect, every device aligns
 *   directly with the host daemon's current state (seeded once from the host machine if empty).
 * - While connected, all devices (host machine and remotes) push live edits equally.
 */
export function reconcileHandshake(
  state: SyncStateSnapshot,
  req: HandshakeRequest,
  nowMs: number = Date.now(),
): HandshakeResult {
  if (state.serverRev === 0) {
    if (!req.isHostClient && !req.hostSeedValues) {
      return {
        nextState: state,
        seeded: false,
        mode: "awaiting_host_seed",
        settingsToApply: {},
        hostShouldPushKeys: [],
        conflictCount: 0,
      };
    }

    const nextRev = 1;
    const settings: Record<string, SyncEntry> = {};
    for (const [key, value] of Object.entries(req.hostSeedValues ?? {})) {
      if (!isSyncedPluginSettingKey(key)) continue;
      settings[key] = {
        value,
        hash: hashSettingValue(value),
        rev: nextRev,
        updatedAt: nowMs,
        updatedBy: req.clientId,
      };
    }

    return {
      nextState: { serverRev: nextRev, settings },
      seeded: true,
      mode: "seeded_from_host",
      settingsToApply: {},
      hostShouldPushKeys: [],
      conflictCount: 0,
      broadcastSettings: settings,
    };
  }

  // Align the connecting/reconnecting device with the host daemon's current state.
  const settingsToApply: Record<string, SyncEntry> = {};
  let conflictCount = 0;

  for (const [key, hostEntry] of Object.entries(state.settings)) {
    if (!isSyncedPluginSettingKey(key)) continue;
    const localHash = req.localHashes[key] ?? "null";
    if (localHash !== hostEntry.hash) {
      settingsToApply[key] = hostEntry;
      if (localHash !== "null") conflictCount += 1;
    }
  }

  // Remove local-only keys that are no longer present in the host daemon's state.
  for (const [key, localHash] of Object.entries(req.localHashes)) {
    if (!isSyncedPluginSettingKey(key) || key in state.settings) continue;
    if (localHash !== "null") {
      settingsToApply[key] = {
        value: null,
        hash: "null",
        rev: state.serverRev,
        updatedAt: nowMs,
        updatedBy: "host",
      };
      conflictCount += 1;
    }
  }

  const hasUpdates = Object.keys(settingsToApply).length > 0;
  return {
    nextState: state,
    seeded: false,
    mode: hasUpdates ? "host_authoritative_pull" : "in_sync",
    settingsToApply,
    hostShouldPushKeys: [],
    conflictCount,
  };
}

/**
 * Applies a live 2-way plugin-settings push from any connected device.
 * - Equal peers while live: any device with up-to-date `baseServerRev` (or consecutive pushes
 *   from the same device) updates the host daemon and broadcasts to all other devices.
 * - Out-of-order stale packets (`existing.rev > baseServerRev && updatedBy !== clientId`) are
 *   rejected so lagging packets never clobber a newer edit from another device.
 */
export function applyClientPush(
  state: SyncStateSnapshot,
  req: PushRequest,
  nowMs: number = Date.now(),
): PushResult {
  const acceptedKeys: string[] = [];
  const rejectedSettings: Record<string, SyncEntry> = {};
  const broadcastSettings: Record<string, SyncEntry> = {};
  const nextSettings: Record<string, SyncEntry> = { ...state.settings };
  const forceOverwrite = req.forceHostOverwrite === true;

  let nextRev = state.serverRev;
  let dirty = false;

  const bumpRev = (): number => {
    if (!dirty) {
      nextRev = state.serverRev + 1;
      dirty = true;
    }
    return nextRev;
  };

  if (forceOverwrite) {
    for (const existingKey of Object.keys(nextSettings)) {
      if (!(existingKey in req.settings) && nextSettings[existingKey]?.value !== null) {
        const rev = bumpRev();
        const tombstone: SyncEntry = {
          value: null,
          hash: "null",
          rev,
          updatedAt: nowMs,
          updatedBy: req.clientId,
        };
        nextSettings[existingKey] = tombstone;
        broadcastSettings[existingKey] = tombstone;
        acceptedKeys.push(existingKey);
      }
    }
  }

  for (const [key, value] of Object.entries(req.settings)) {
    if (!isSyncedPluginSettingKey(key)) continue;
    const hash = hashSettingValue(value);
    const existing = nextSettings[key];

    if (existing && existing.hash === hash) {
      acceptedKeys.push(key);
      continue;
    }

    if (
      !forceOverwrite &&
      existing &&
      existing.rev > req.baseServerRev &&
      existing.updatedBy !== req.clientId
    ) {
      rejectedSettings[key] = existing;
      continue;
    }

    const rev = bumpRev();
    const entry: SyncEntry = {
      value,
      hash,
      rev,
      updatedAt: nowMs,
      updatedBy: req.clientId,
    };
    nextSettings[key] = entry;
    broadcastSettings[key] = entry;
    acceptedKeys.push(key);
  }

  const nextState: SyncStateSnapshot = dirty
    ? { serverRev: nextRev, settings: nextSettings }
    : state;

  return {
    nextState,
    changed: dirty,
    acceptedKeys,
    rejectedSettings,
    broadcastSettings,
  };
}
