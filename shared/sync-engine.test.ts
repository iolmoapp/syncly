import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDevicePluginSettingKey,
  hashSettingValue,
  isSyncedPluginSettingKey,
  isValidDevicePluginSettingPayload,
  parseDevicePluginSettingKey,
} from "./plugin-settings.ts";
import {
  applyClientPush,
  createEmptySyncState,
  reconcileHandshake,
} from "./sync-engine.ts";

describe("plugin-settings key filtering and semantic hashing", () => {
  it("accepts only third-party @paseo:plugin-device-settings:<plugin>/<id> keys", () => {
    assert.deepEqual(
      parseDevicePluginSettingKey("@paseo:plugin-device-settings:sidebarly/sidebar"),
      { pluginId: "sidebarly", settingsId: "sidebar" },
    );
    assert.equal(isSyncedPluginSettingKey("@paseo:plugin-device-settings:token-tally/usage-page"), true);

    // Must ignore Syncly's own probe key and every Paseo core / draft / layout key.
    assert.equal(isSyncedPluginSettingKey("@paseo:plugin-device-settings:syncly/bridge-probe"), false);
    assert.equal(isSyncedPluginSettingKey("@paseo:app-settings"), false);
    assert.equal(isSyncedPluginSettingKey("paseo-drafts"), false);
    assert.equal(isSyncedPluginSettingKey("panel-state"), false);
    assert.equal(isSyncedPluginSettingKey("sidebar.view"), false);
    assert.equal(isSyncedPluginSettingKey("@paseo:plugin-device-settings:bad/key/extra"), false);
  });

  it("hashes semantically equal JSON identically regardless of key order", () => {
    const a = JSON.stringify({ version: 8, values: { density: "compact", showScripts: true } });
    const b = JSON.stringify({ values: { showScripts: true, density: "compact" }, version: 8 });
    assert.equal(hashSettingValue(a), hashSettingValue(b));
    assert.equal(isValidDevicePluginSettingPayload(a), true);
    assert.equal(isValidDevicePluginSettingPayload("not-json"), false);
    assert.equal(isValidDevicePluginSettingPayload(JSON.stringify({ version: 0, values: {} })), false);
  });
});

describe("plugin-settings 2-way sync and host-wins reconnect reconciliation", () => {
  const sidebarlyKey = buildDevicePluginSettingKey("sidebarly", "sidebar");
  const tallyKey = buildDevicePluginSettingKey("token-tally", "usage-page");

  it("seeds from host, syncs 2-way live from Android -> Mac and Mac -> Android", () => {
    let state = createEmptySyncState();
    const v1 = JSON.stringify({ version: 8, values: { density: "standard", showDiffStats: true } });

    // Android connects before host seeds -> waits.
    const earlyAndroid = reconcileHandshake(state, {
      clientId: "android-1",
      isHostClient: false,
      lastSyncedServerRev: 0,
      localHashes: { [sidebarlyKey]: hashSettingValue(JSON.stringify({ version: 8, values: { density: "relaxed" } })) },
    });
    assert.equal(earlyAndroid.mode, "awaiting_host_seed");

    // Host Mac connects -> seeds rev 1.
    const hostSeed = reconcileHandshake(state, {
      clientId: "mac-host",
      isHostClient: true,
      lastSyncedServerRev: 0,
      localHashes: { [sidebarlyKey]: hashSettingValue(v1) },
      hostSeedValues: { [sidebarlyKey]: v1 },
    }, 1000);
    state = hostSeed.nextState;
    assert.equal(hostSeed.mode, "seeded_from_host");
    assert.equal(state.serverRev, 1);

    // Android connects -> receives host value.
    const androidJoin = reconcileHandshake(state, {
      clientId: "android-1",
      isHostClient: false,
      lastSyncedServerRev: 0,
      localHashes: { [sidebarlyKey]: hashSettingValue(JSON.stringify({ version: 8, values: { density: "relaxed" } })) },
    }, 1001);
    assert.equal(androidJoin.mode, "host_authoritative_pull");
    assert.equal(androidJoin.settingsToApply[sidebarlyKey]?.value, v1);
    assert.equal(androidJoin.conflictCount, 1);

    // Android changes Sidebarly density to "compact" live -> rev 2, broadcast to Mac.
    const v2Android = JSON.stringify({ version: 8, values: { density: "compact", showDiffStats: true } });
    const pushFromAndroid = applyClientPush(state, {
      clientId: "android-1",
      isHostClient: false,
      baseServerRev: 1,
      settings: { [sidebarlyKey]: v2Android },
    }, 2000);
    state = pushFromAndroid.nextState;
    assert.equal(pushFromAndroid.changed, true);
    assert.equal(state.serverRev, 2);
    assert.deepEqual(pushFromAndroid.acceptedKeys, [sidebarlyKey]);
    assert.equal(pushFromAndroid.broadcastSettings[sidebarlyKey]?.value, v2Android);

    // Mac changes showDiffStats to false live -> rev 3, broadcast to Android.
    const v3Mac = JSON.stringify({ version: 8, values: { density: "compact", showDiffStats: false } });
    const pushFromMac = applyClientPush(state, {
      clientId: "mac-host",
      isHostClient: true,
      baseServerRev: 2,
      settings: { [sidebarlyKey]: v3Mac },
    }, 3000);
    state = pushFromMac.nextState;
    assert.equal(state.serverRev, 3);
    assert.equal(pushFromMac.broadcastSettings[sidebarlyKey]?.value, v3Mac);
  });

  it("enforces host as source of truth when Android diverges offline and reconnects", () => {
    const v1 = JSON.stringify({ version: 8, values: { density: "standard" } });
    let state = reconcileHandshake(createEmptySyncState(), {
      clientId: "mac-host",
      isHostClient: true,
      lastSyncedServerRev: 0,
      localHashes: { [sidebarlyKey]: hashSettingValue(v1) },
      hostSeedValues: { [sidebarlyKey]: v1 },
    }, 1000).nextState;

    // Mac updates Sidebarly while Android is offline -> rev 2.
    const macV2 = JSON.stringify({ version: 8, values: { density: "compact" } });
    state = applyClientPush(state, {
      clientId: "mac-host",
      isHostClient: true,
      baseServerRev: 1,
      settings: { [sidebarlyKey]: macV2 },
    }, 2000).nextState;

    // Android edited sidebarly offline AND created a new key offline while stuck at rev 1.
    const androidOffline = JSON.stringify({ version: 8, values: { density: "relaxed" } });
    const androidExtra = JSON.stringify({ version: 1, values: { compact: true } });

    // Even a racing push with stale baseServerRev 1 is rejected with host's winner.
    const stalePush = applyClientPush(state, {
      clientId: "android-1",
      isHostClient: false,
      baseServerRev: 1,
      settings: { [sidebarlyKey]: androidOffline },
    }, 2500);
    assert.equal(stalePush.acceptedKeys.length, 0);
    assert.equal(stalePush.rejectedSettings[sidebarlyKey]?.value, macV2);

    // On reconnect handshake, host overwrites divergent key AND clears offline-only remote key.
    const reconnect = reconcileHandshake(state, {
      clientId: "android-1",
      isHostClient: false,
      lastSyncedServerRev: 1,
      localHashes: {
        [sidebarlyKey]: hashSettingValue(androidOffline),
        [tallyKey]: hashSettingValue(androidExtra),
      },
    }, 3000);
    assert.equal(reconnect.mode, "host_authoritative_pull");
    assert.equal(reconnect.conflictCount, 2);
    assert.equal(reconnect.settingsToApply[sidebarlyKey]?.value, macV2);
    assert.equal(reconnect.settingsToApply[tallyKey]?.value, null);
  });

  it("aligns any reconnecting device directly with the host daemon's current state", () => {
    const s1 = JSON.stringify({ version: 8, values: { density: "standard" } });
    const t1 = JSON.stringify({ version: 1, values: { compact: false } });
    let state = reconcileHandshake(createEmptySyncState(), {
      clientId: "mac-host",
      isHostClient: true,
      lastSyncedServerRev: 0,
      localHashes: { [sidebarlyKey]: hashSettingValue(s1), [tallyKey]: hashSettingValue(t1) },
      hostSeedValues: { [sidebarlyKey]: s1, [tallyKey]: t1 },
    }, 1000).nextState;

    // Android updates BOTH sidebarly and token-tally live -> rev 2 on the host daemon.
    const sAndroid = JSON.stringify({ version: 8, values: { density: "compact" } });
    const tAndroid = JSON.stringify({ version: 1, values: { compact: true } });
    state = applyClientPush(state, {
      clientId: "android-1",
      isHostClient: false,
      baseServerRev: 1,
      settings: { [sidebarlyKey]: sAndroid, [tallyKey]: tAndroid },
    }, 2000).nextState;

    // Any client reconnecting (including desktop reopening) aligns cleanly with the daemon's current state.
    const reconnect = reconcileHandshake(state, {
      clientId: "mac-host",
      isHostClient: true,
      lastSyncedServerRev: 1,
      localHashes: { [sidebarlyKey]: hashSettingValue(s1), [tallyKey]: hashSettingValue(t1) },
    }, 3000);

    assert.equal(reconnect.mode, "host_authoritative_pull");
    assert.deepEqual(reconnect.hostShouldPushKeys, []);
    assert.equal(reconnect.settingsToApply[sidebarlyKey]?.value, sAndroid);
    assert.equal(reconnect.settingsToApply[tallyKey]?.value, tAndroid);
  });
});
