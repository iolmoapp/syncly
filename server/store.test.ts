import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_SYNCLY_SETTINGS, type SyncStreamEvent } from "../shared/contracts.ts";
import {
  APP_SETTINGS_KEY,
  buildDeviceSettingsSnapshot,
} from "../shared/device-settings.ts";
import { buildDevicePluginSettingKey, hashSettingValue } from "../shared/plugin-settings.ts";
import { createSynclyHandlers } from "./handlers.ts";
import { SynclyStore } from "./store.ts";

describe("SynclyStore & handlers end-to-end (plugin settings)", () => {
  it("seeds from host, syncs 2-way live, enforces host wins on reconnect, and persists atomically", async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), "syncly-v2-test-"));
    try {
      await writeFile(path.join(tmpHome, "server-id"), "srv_test_host\n", "utf8");
      await mkdir(path.join(tmpHome, "plugin-settings", "vividly"), { recursive: true });
      await writeFile(
        path.join(tmpHome, "plugin-settings", "vividly", "display.json"),
        JSON.stringify({ version: 1, values: { density: "compact" } }),
        "utf8",
      );

      const store = new SynclyStore(tmpHome);
      await store.ensureInitialized();
      const handlers = createSynclyHandlers(store, async () => DEFAULT_SYNCLY_SETTINGS);

      const macEvents: SyncStreamEvent[] = [];
      const androidEvents: SyncStreamEvent[] = [];

      const unsubMac = store.addSubscriber({
        clientId: "mac-1",
        deviceName: "MacBook Pro",
        platform: "desktop",
        isHostClient: true,
        emit: (ev) => macEvents.push(ev),
      });
      const unsubAndroid = store.addSubscriber({
        clientId: "android-1",
        deviceName: "Pixel 9",
        platform: "android",
        isHostClient: false,
        emit: (ev) => androidEvents.push(ev),
      });

      const sidebarKey = buildDevicePluginSettingKey("sidebarly", "sidebar");
      const v1 = JSON.stringify({ version: 8, values: { density: "compact", showScripts: true } });

      // 1. Host Mac seeds initial plugin settings snapshot.
      const seedRes = await handlers.handleHandshake({
        clientId: "mac-1",
        deviceName: "MacBook Pro",
        platform: "desktop",
        isHostClient: true,
        lastSyncedServerRev: 0,
        localHashes: { [sidebarKey]: hashSettingValue(v1) },
        hostSeedValues: { [sidebarKey]: v1 },
      });
      assert.equal(seedRes.mode, "seeded_from_host");
      assert.equal(seedRes.serverRev, 1);

      // Android receives the full_reset broadcast on seed.
      assert.ok(androidEvents.some((ev) => ev.kind === "full_reset" && ev.settings?.[sidebarKey]?.value === v1));

      // 2. Android edits Sidebarly live -> Mac receives live patch immediately.
      const v2Android = JSON.stringify({ version: 8, values: { density: "relaxed", showScripts: false } });
      const pushFromAndroid = await handlers.handlePush({
        clientId: "android-1",
        deviceName: "Pixel 9",
        isHostClient: false,
        baseServerRev: 1,
        settings: { [sidebarKey]: v2Android },
      });
      assert.equal(pushFromAndroid.serverRev, 2);
      assert.deepEqual(pushFromAndroid.acceptedKeys, [sidebarKey]);
      assert.ok(macEvents.some((ev) => ev.kind === "patch" && ev.settings?.[sidebarKey]?.value === v2Android));

      // 3. Android disconnects; Mac edits Sidebarly -> rev 3; Android edits offline and reconnects -> Mac wins!
      unsubAndroid();
      const v3Mac = JSON.stringify({ version: 8, values: { density: "standard", showScripts: true } });
      await handlers.handlePush({
        clientId: "mac-1",
        deviceName: "MacBook Pro",
        isHostClient: true,
        baseServerRev: 2,
        settings: { [sidebarKey]: v3Mac },
      });

      const reconnectRes = await handlers.handleHandshake({
        clientId: "android-1",
        deviceName: "Pixel 9",
        platform: "android",
        isHostClient: false,
        lastSyncedServerRev: 2,
        localHashes: {
          [sidebarKey]: hashSettingValue(JSON.stringify({ version: 8, values: { density: "compact", showScripts: false } })),
        },
      });
      assert.equal(reconnectRes.mode, "host_authoritative_pull");
      assert.equal(reconnectRes.settingsToApply[sidebarKey]?.value, v3Mac);
      assert.equal(reconnectRes.conflictCount, 1);

      // 4. Status reflects both device-scoped and host-scoped plugin settings.
      const status = await handlers.handleGetStatus({});
      assert.deepEqual(status.devicePluginSettingsKeys, ["sidebarly/sidebar"]);
      assert.deepEqual(status.hostPluginSettingsFiles, ["vividly/display"]);

      // 5. Persist and reload cleanly.
      unsubMac();
      await store.dispose();

      const reloaded = new SynclyStore(tmpHome);
      await reloaded.ensureInitialized();
      assert.equal(reloaded.getState().serverRev, 3);
      assert.equal(reloaded.getState().settings[sidebarKey]?.value, v3Mac);
      await reloaded.dispose();
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  it("copies device settings from 1 source to multiple targets (live + queued offline) and persists across reload", async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), "syncly-device-copy-test-"));
    try {
      const store = new SynclyStore(tmpHome);
      await store.ensureInitialized();
      const handlers = createSynclyHandlers(store, async () => DEFAULT_SYNCLY_SETTINGS);

      const macEvents: SyncStreamEvent[] = [];
      const pixelEvents: SyncStreamEvent[] = [];

      const unsubMac = store.addSubscriber({
        clientId: "mac-1",
        deviceName: "MacBook Pro",
        platform: "desktop",
        isHostClient: true,
        emit: (ev) => {
          macEvents.push(ev);
          // Simulate live snapshot refresh reply when requested by server.
          if (ev.kind === "request_device_snapshot") {
            void handlers.handleReportDeviceSnapshot({
              clientId: "mac-1",
              deviceName: "MacBook Pro",
              platform: "desktop",
              isHostClient: true,
              snapshot: buildDeviceSettingsSnapshot({
                [APP_SETTINGS_KEY]: JSON.stringify({ theme: "dark", language: "en" }),
              }),
            });
          }
        },
      });

      const unsubPixel = store.addSubscriber({
        clientId: "pixel-1",
        deviceName: "Pixel 9",
        platform: "android",
        isHostClient: false,
        emit: (ev) => pixelEvents.push(ev),
      });

      // iPad connected earlier, uploaded snapshot, then went offline.
      const unsubIpad = store.addSubscriber({
        clientId: "ipad-1",
        deviceName: "iPad Air",
        platform: "ios",
        isHostClient: false,
        emit: () => {},
      });
      await handlers.handleReportDeviceSnapshot({
        clientId: "ipad-1",
        deviceName: "iPad Air",
        platform: "ios",
        isHostClient: false,
        snapshot: buildDeviceSettingsSnapshot({
          [APP_SETTINGS_KEY]: JSON.stringify({ theme: "light" }),
        }),
      });
      unsubIpad();

      // Copy from Mac -> Pixel (online) + iPad (offline).
      const copyRes = await handlers.handleCopyDeviceSettings({
        requestedByClientId: "mac-1",
        sourceClientId: "mac-1",
        targetClientIds: ["pixel-1", "ipad-1", "mac-1"],
        sections: ["appearance", "general"],
      });

      assert.deepEqual(copyRes.appliedLiveDeviceNames, ["Pixel 9"]);
      assert.deepEqual(copyRes.queuedOfflineDeviceNames, ["iPad Air"]);
      assert.ok(
        pixelEvents.some(
          (ev) =>
            ev.kind === "apply_device_settings" &&
            ev.deviceTransfer?.transferId === copyRes.transferId &&
            ev.deviceTransfer.sourceDeviceName === "MacBook Pro",
        ),
      );

      // Pixel acknowledges delivery -> pending transfer cleared for Pixel, remains for offline iPad.
      await handlers.handleAckDeviceTransfer({
        clientId: "pixel-1",
        transferId: copyRes.transferId,
      });
      assert.equal(store.getPendingTransfer("pixel-1"), null);
      assert.equal(store.getPendingTransfer("ipad-1")?.transferId, copyRes.transferId);

      // Persist & reload: known devices, snapshots, and iPad's queued transfer survive restart.
      unsubMac();
      unsubPixel();
      await store.dispose();

      const reloaded = new SynclyStore(tmpHome);
      await reloaded.ensureInitialized();
      assert.equal(reloaded.getKnownDevices().length, 3);
      assert.equal(reloaded.getPendingTransfer("ipad-1")?.transferId, copyRes.transferId);
      assert.ok(reloaded.getDeviceSnapshot("mac-1"));
      await reloaded.dispose();
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  it("syncs session inputs with text + attachments + image blobs 2-way and respects individual sync toggles", async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), "syncly-drafts-test-"));
    try {
      await writeFile(path.join(tmpHome, "server-id"), "srv_host_1\n", "utf8");
      const store = new SynclyStore(tmpHome);
      await store.ensureInitialized();

      let currentSettings = { ...DEFAULT_SYNCLY_SETTINGS };
      const handlers = createSynclyHandlers(store, async () => currentSettings);

      const macEvents: SyncStreamEvent[] = [];
      const phoneEvents: SyncStreamEvent[] = [];

      const unsubMac = store.addSubscriber({
        clientId: "mac-1",
        deviceName: "MacBook Pro",
        platform: "desktop",
        isHostClient: true,
        emit: (ev) => macEvents.push(ev),
      });
      const unsubPhone = store.addSubscriber({
        clientId: "phone-1",
        deviceName: "POCO",
        platform: "android",
        isHostClient: false,
        emit: (ev) => phoneEvents.push(ev),
      });

      // 1. Upload an image blob and push a draft with text + image + Attachly agent_attachment from Phone -> Mac.
      const pngBase64 = Buffer.from("fake-png-bytes").toString("base64");
      const upRes = await handlers.handleUploadDraftBlob({
        blobId: "img_poco_1",
        mimeType: "image/png",
        fileName: "photo.png",
        base64: pngBase64,
      });
      assert.equal(upRes.ok, true);

      const draftKey = "agent:srv_host_1:ag_42";
      const pushRes = await handlers.handleDraftPush({
        clientId: "phone-1",
        deviceName: "POCO",
        isHostClient: false,
        drafts: {
          [draftKey]: {
            baseRev: 0,
            record: {
              input: {
                text: "Fix this layout bug",
                attachments: [
                  {
                    kind: "image",
                    metadata: {
                      id: "img_poco_1",
                      mimeType: "image/png",
                      storageType: "native-file",
                      storageKey: "/cache/img_poco_1.png",
                      fileName: "photo.png",
                      byteSize: upRes.byteSize,
                      createdAt: Date.now(),
                    },
                  },
                  {
                    kind: "agent_attachment",
                    attachment: {
                      type: "text",
                      mimeType: "text/plain",
                      title: "Attached folder: /src",
                      text: "folder context",
                    },
                  },
                ],
              },
              lifecycle: "active",
              updatedAt: Date.now(),
              version: 1,
            },
          },
        },
      });
      assert.equal(pushRes.acceptedRevs[draftKey], 1);
      assert.deepEqual(pushRes.rejectedEntries, {});
      assert.ok(
        macEvents.some(
          (ev) =>
            ev.kind === "draft_patch" &&
            ev.draftEntries?.[draftKey]?.rev === 1 &&
            ev.draftEntries?.[draftKey]?.record.input.text === "Fix this layout bug" &&
            ev.draftEntries?.[draftKey]?.record.input.attachments.length === 2,
        ),
      );

      // 1b. Out-of-order stale push from Mac (still at baseRev 0 with empty attachments) MUST be rejected
      // so Phone's attached image can never disappear by itself!
      const staleMacEmpty = await handlers.handleDraftPush({
        clientId: "mac-1",
        deviceName: "MacBook Pro",
        isHostClient: true,
        drafts: {
          [draftKey]: {
            baseRev: 0,
            record: {
              input: { text: "", attachments: [] },
              lifecycle: "abandoned",
              updatedAt: Date.now(),
              version: 1,
            },
          },
        },
      });
      assert.equal(staleMacEmpty.acceptedRevs[draftKey], undefined);
      assert.equal(staleMacEmpty.rejectedEntries[draftKey]?.rev, 1);
      assert.equal(staleMacEmpty.rejectedEntries[draftKey]?.record.input.attachments.length, 2);
      // Phone MUST NOT receive any wipe broadcast from Mac's stale push.
      assert.equal(phoneEvents.filter((ev) => ev.kind === "draft_patch").length, 0);

      // 2. Mac downloads the uploaded image blob cleanly.
      const dlRes = await handlers.handleDownloadDraftBlob({ blobId: "img_poco_1" });
      assert.equal(dlRes.found, true);
      assert.equal(dlRes.base64, pngBase64);

      // 3. Disabling ONLY syncSessionInputs blocks draft pushes while keeping plugin settings enabled.
      currentSettings = {
        syncSessionInputs: false,
        syncHostPluginSettings: true,
        syncDevicePluginSettings: true,
      };
      const blockedRes = await handlers.handleDraftPush({
        clientId: "mac-1",
        deviceName: "MacBook Pro",
        isHostClient: true,
        drafts: {
          [draftKey]: {
            baseRev: 1,
            record: {
              input: { text: "Should be ignored while disabled", attachments: [] },
              lifecycle: "active",
              updatedAt: Date.now(),
              version: 2,
            },
          },
        },
      });
      assert.deepEqual(blockedRes.acceptedRevs, {});
      assert.equal(phoneEvents.filter((ev) => ev.kind === "draft_patch").length, 0);

      // 4. Host marks draft sent -> stale echo of the exact sent text is rejected, while a brand new message succeeds.
      currentSettings = {
        syncSessionInputs: true,
        syncHostPluginSettings: true,
        syncDevicePluginSettings: true,
      };
      const cleared = store.markDraftSentByHost(draftKey);
      assert.ok(cleared);
      assert.equal(cleared.clearedEntry.record.lifecycle, "sent");
      const revAfterClear = cleared.clearedEntry.rev;

      const staleEchoRes = await handlers.handleDraftPush({
        clientId: "mac-1",
        deviceName: "MacBook Pro",
        isHostClient: true,
        drafts: {
          [draftKey]: {
            baseRev: revAfterClear,
            record: {
              input: {
                text: "Fix this layout bug",
                attachments: [
                  {
                    kind: "image",
                    metadata: {
                      id: "img_poco_1",
                      mimeType: "image/png",
                      storageType: "desktop-file",
                      storageKey: "/Users/me/img_poco_1.png",
                      fileName: "photo.png",
                      byteSize: upRes.byteSize,
                      createdAt: Date.now(),
                    },
                  },
                  {
                    kind: "agent_attachment",
                    attachment: {
                      type: "text",
                      mimeType: "text/plain",
                      title: "Attached folder: /src",
                      text: "folder context",
                    },
                  },
                ],
              },
              lifecycle: "active",
              updatedAt: Date.now(),
              version: 9,
            },
          },
        },
      });
      assert.deepEqual(staleEchoRes.acceptedRevs, {});
      assert.equal(store.getDrafts()[draftKey]?.lifecycle, "sent");

      // Typing a brand new message right after sending is accepted immediately, including brand new ws-draft sessions.
      const wsDraftKey = "ws-draft:srv_host_1:ws_main";
      const freshRes = await handlers.handleDraftPush({
        clientId: "mac-1",
        deviceName: "MacBook Pro",
        isHostClient: true,
        drafts: {
          [draftKey]: {
            baseRev: revAfterClear,
            record: {
              input: { text: "Brand new follow-up", attachments: [] },
              lifecycle: "active",
              updatedAt: Date.now(),
              version: 10,
            },
          },
          [wsDraftKey]: {
            baseRev: 0,
            record: {
              input: { text: "Hello brand new session", attachments: [] },
              lifecycle: "active",
              updatedAt: Date.now(),
              version: 1,
            },
          },
        },
      });
      assert.deepEqual(Object.keys(freshRes.acceptedRevs).sort(), [draftKey, wsDraftKey].sort());

      // On-mount single-key lookup returns the exact active entry so unopened agents hydrate immediately.
      const fetchedWsDraft = await handlers.handleGetDraft({ syncKey: wsDraftKey });
      assert.equal(fetchedWsDraft.entry?.record.input.text, "Hello brand new session");
      const fetchedUnknown = await handlers.handleGetDraft({ syncKey: "agent:srv_host_1:unknown" });
      assert.equal(fetchedUnknown.entry, null);

      // 5. Drafts survive daemon reload.
      unsubMac();
      unsubPhone();
      await store.dispose();

      const reloaded = new SynclyStore(tmpHome);
      await reloaded.ensureInitialized();
      assert.equal(reloaded.getDrafts()[draftKey]?.input.text, "Brand new follow-up");
      assert.equal(reloaded.getDrafts()[wsDraftKey]?.input.text, "Hello brand new session");
      const reloadedBlob = await reloaded.readDraftBlob("img_poco_1");
      assert.equal(reloadedBlob.found, true);
      assert.equal(reloadedBlob.base64, pngBase64);
      await reloaded.dispose();
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  it("reads friendly hostname from host-name.txt (e.g. Android Paseolly host) instead of raw localhost", async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), "syncly-hostname-test-"));
    try {
      await writeFile(path.join(tmpHome, "host-name.txt"), "POCO F7\n", "utf8");
      const store = new SynclyStore(tmpHome);
      await store.ensureInitialized();
      assert.equal(store.getHostHostname(), "POCO F7");
      await store.dispose();
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });
});
