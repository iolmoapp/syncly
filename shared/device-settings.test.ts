import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  APP_SETTINGS_KEY,
  DAEMON_REGISTRY_KEY,
  KEYBOARD_SHORTCUTS_KEY,
  PANEL_STATE_KEY,
  SIDEBAR_VIEW_SELECTION_KEY,
  buildDeviceSettingsSnapshot,
  computeDeviceSettingsUpdates,
  mergeDaemonRegistrySafely,
} from "./device-settings.ts";

describe("device-settings snapshot and copy merge", () => {
  it("strips desktop-only app-settings fields and viewport geometry from panel-state snapshots", () => {
    const snap = buildDeviceSettingsSnapshot(
      {
        [APP_SETTINGS_KEY]: JSON.stringify({
          theme: "dark",
          language: "en",
          manageBuiltInDaemon: false,
          releaseChannel: "beta",
          needsWrite: true,
        }),
        [PANEL_STATE_KEY]: JSON.stringify({
          version: 17,
          state: {
            sidebarWidth: 340,
            treeRailWidth: 280,
            fileTreeVisible: true,
            desktop: { agentListOpen: true, focusModeEnabled: false },
            explorerSortOption: "modified",
            explorerShowHiddenFiles: true,
          },
        }),
        "unrelated-key": "should-not-be-captured",
      },
      1_000,
    );

    assert.equal("unrelated-key" in snap.entries, false);

    const appObj = JSON.parse(snap.entries[APP_SETTINGS_KEY]!);
    assert.equal(appObj.theme, "dark");
    assert.equal(appObj.language, "en");
    assert.equal("manageBuiltInDaemon" in appObj, false);
    assert.equal("releaseChannel" in appObj, false);
    assert.equal("needsWrite" in appObj, false);

    const panelObj = JSON.parse(snap.entries[PANEL_STATE_KEY]!);
    assert.deepEqual(panelObj.state, {
      explorerSortOption: "modified",
      explorerShowHiddenFiles: true,
    });
  });

  it("copies only selected sections and preserves unselected fields + target viewport geometry", () => {
    const sourceSnap = buildDeviceSettingsSnapshot({
      [APP_SETTINGS_KEY]: JSON.stringify({
        theme: "catppuccin",
        uiBaseFontSize: 15,
        language: "it",
        notifications: { enabled: false },
        chatDisplay: "full",
      }),
      [KEYBOARD_SHORTCUTS_KEY]: JSON.stringify({ "focus-search": "mod+k" }),
      [SIDEBAR_VIEW_SELECTION_KEY]: "sidebarly/sidebarly",
      [PANEL_STATE_KEY]: JSON.stringify({
        version: 17,
        state: {
          explorerSortOption: "name",
          explorerShowHiddenFiles: true,
        },
      }),
    });

    const targetCurrent = {
      [APP_SETTINGS_KEY]: JSON.stringify({
        theme: "auto",
        uiBaseFontSize: 13,
        language: "en",
        notifications: { enabled: true },
        chatDisplay: "collapseTurns",
        manageBuiltInDaemon: true,
        releaseChannel: "stable",
      }),
      [PANEL_STATE_KEY]: JSON.stringify({
        version: 17,
        state: {
          sidebarWidth: 260,
          mobilePanel: "chat",
          explorerSortOption: "modified",
        },
      }),
    };

    const updates = computeDeviceSettingsUpdates(targetCurrent, sourceSnap, [
      "appearance",
      "shortcuts",
    ]);

    assert.equal(SIDEBAR_VIEW_SELECTION_KEY in updates, false);
    assert.equal(PANEL_STATE_KEY in updates, false);
    assert.equal(updates[KEYBOARD_SHORTCUTS_KEY], JSON.stringify({ "focus-search": "mod+k" }));

    const mergedApp = JSON.parse(updates[APP_SETTINGS_KEY]!);
    assert.equal(mergedApp.theme, "catppuccin");
    assert.equal(mergedApp.uiBaseFontSize, 15);
    // Unselected sections & desktop-only flags stay intact on target.
    assert.equal(mergedApp.language, "en");
    assert.deepEqual(mergedApp.notifications, { enabled: true });
    assert.equal(mergedApp.chatDisplay, "collapseTurns");
    assert.equal(mergedApp.manageBuiltInDaemon, true);
    assert.equal(mergedApp.releaseChannel, "stable");

    // When chatPanes is selected, panel-state merges safe prefs without clobbering sidebarWidth/mobilePanel.
    const chatUpdates = computeDeviceSettingsUpdates(targetCurrent, sourceSnap, ["chatPanes"]);
    const mergedPanel = JSON.parse(chatUpdates[PANEL_STATE_KEY]!);
    assert.equal(mergedPanel.state.sidebarWidth, 260);
    assert.equal(mergedPanel.state.mobilePanel, "chat");
    assert.equal(mergedPanel.state.explorerSortOption, "name");
    assert.equal(mergedPanel.state.explorerShowHiddenFiles, true);
  });

  it("safe-merges Hosts without breaking target's relay connection or adding localhost-only desktop hosts", () => {
    const macHosts = JSON.stringify([
      {
        serverId: "srv_mac",
        label: "Olmo MacBook",
        appearance: { color: "blue" },
        connections: [
          { id: "direct:localhost:6767", type: "directTcp", endpoint: "localhost:6767" },
          { id: "socket:/tmp/paseo.sock", type: "directSocket", path: "/tmp/paseo.sock" },
        ],
        preferredConnectionId: "direct:localhost:6767",
      },
      {
        serverId: "srv_local_only",
        label: "Local Dev",
        connections: [{ id: "direct:127.0.0.1:7777", type: "directTcp", endpoint: "127.0.0.1:7777" }],
      },
      {
        serverId: "srv_cloud",
        label: "Cloud Box",
        connections: [
          {
            id: "relay:cloud",
            type: "relay",
            relayEndpoint: "relay.paseo.sh",
            daemonPublicKeyB64: "abc",
          },
        ],
        preferredConnectionId: "relay:cloud",
      },
    ]);

    const androidHosts = JSON.stringify([
      {
        serverId: "srv_mac",
        label: "Old Name",
        connections: [
          {
            id: "relay:mac",
            type: "relay",
            relayEndpoint: "relay.paseo.sh",
            daemonPublicKeyB64: "xyz",
          },
        ],
        preferredConnectionId: "relay:mac",
      },
    ]);

    const mergedRaw = mergeDaemonRegistrySafely(androidHosts, macHosts);
    assert.ok(mergedRaw);
    const merged = JSON.parse(mergedRaw) as Array<Record<string, unknown>>;

    // Local-only host was skipped; existing Mac host + portable Cloud host remain.
    assert.deepEqual(
      merged.map((h) => h.serverId),
      ["srv_mac", "srv_cloud"],
    );

    const macOnAndroid = merged[0]!;
    assert.equal(macOnAndroid.label, "Olmo MacBook");
    assert.deepEqual(macOnAndroid.appearance, { color: "blue" });
    assert.equal(macOnAndroid.preferredConnectionId, "relay:mac");
    assert.equal((macOnAndroid.connections as unknown[]).length, 1);

    const cloudOnAndroid = merged[1]!;
    assert.equal(cloudOnAndroid.label, "Cloud Box");
    assert.equal(cloudOnAndroid.preferredConnectionId, "relay:cloud");
  });
});
