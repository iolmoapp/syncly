import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EMPTY_DRAFT_HASH,
  type SyncedDraftRecord,
  buildNewWorkspaceSyncKey,
  buildWorkspaceDraftSyncKey,
  extractImageAttachments,
  extractServerDraftsFromStorage,
  hashDraftRecord,
  isDraftEmpty,
  isServerDraftKey,
  mergeDraftsIntoPersistedStore,
  rewriteImageAttachmentsForLocalStore,
  summarizeAttachments,
} from "./session-inputs.ts";

describe("session-inputs canonical hashing, image rewriting, and persisted draft merge", () => {
  it("hashes identical drafts with platform-different image storage paths identically", () => {
    const desktopDraft: SyncedDraftRecord = {
      input: {
        text: "Check this screenshot @folder",
        attachments: [
          {
            kind: "image",
            metadata: {
              id: "img_123",
              mimeType: "image/png",
              storageType: "desktop-file",
              storageKey: "/Users/alice/Library/Application Support/Paseo/attachments/img_123.png",
              fileName: "shot.png",
              byteSize: 4096,
              createdAt: 1000,
            },
          },
          {
            kind: "agent_attachment",
            attachment: {
              type: "text",
              mimeType: "text/plain",
              title: "Attached folder: /repo/src",
              text: "contents",
            },
          },
        ],
      },
      lifecycle: "active",
      updatedAt: 1000,
      version: 1,
    };

    const androidDraft: SyncedDraftRecord = {
      input: {
        text: "Check this screenshot @folder",
        attachments: [
          {
            kind: "image",
            metadata: {
              id: "img_123",
              mimeType: "image/png",
              storageType: "native-file",
              storageKey: "/data/user/0/sh.paseo/cache/paseo-native-attachments/img_123.png",
              fileName: "shot.png",
              byteSize: 4096,
              createdAt: 2000,
            },
          },
          {
            kind: "agent_attachment",
            attachment: {
              type: "text",
              mimeType: "text/plain",
              title: "Attached folder: /repo/src",
              text: "contents",
            },
          },
        ],
      },
      lifecycle: "active",
      updatedAt: 5000,
      version: 9,
    };

    assert.equal(hashDraftRecord(desktopDraft), hashDraftRecord(androidDraft));
    assert.equal(extractImageAttachments(desktopDraft).length, 1);

    const rewritten = rewriteImageAttachmentsForLocalStore(
      desktopDraft,
      new Map([
        [
          "img_123",
          {
            storageType: "native-file",
            storageKey: "/cache/paseo-native-attachments/img_123.png",
            byteSize: 4096,
          },
        ],
      ]),
    );
    assert.equal(hashDraftRecord(rewritten), hashDraftRecord(desktopDraft));
    const img = extractImageAttachments(rewritten)[0]!;
    assert.equal(img.storageType, "native-file");
    assert.equal(img.storageKey, "/cache/paseo-native-attachments/img_123.png");
  });

  it("merges incoming drafts monotonically while preserving drafts for other hosts", () => {
    const existingRaw = JSON.stringify({
      state: {
        drafts: {
          "agent:srv_other:a1": {
            input: { text: "other host", attachments: [] },
            lifecycle: "active",
            updatedAt: 500,
            version: 2,
          },
          "agent:srv_1:a1": {
            input: { text: "old text", attachments: [] },
            lifecycle: "active",
            updatedAt: 1000,
            version: 4,
          },
        },
        createModalDraft: null,
      },
      version: 5,
    });

    const incoming: Record<string, SyncedDraftRecord> = {
      "agent:srv_1:a1": {
        input: {
          text: "new text from phone",
          attachments: [
            { kind: "workspace_file", path: "src/app.ts", selection: { kind: "whole_file" } },
          ],
        },
        lifecycle: "active",
        updatedAt: 900, // Even if remote clock lags, merge bumps monotonically > existing.updatedAt!
        version: 1,
      },
    };

    const { nextRaw, changedKeys } = mergeDraftsIntoPersistedStore(existingRaw, incoming, 950);
    assert.deepEqual(changedKeys, ["agent:srv_1:a1"]);

    const otherHostDrafts = extractServerDraftsFromStorage(nextRaw, "srv_other");
    assert.equal(otherHostDrafts["agent:srv_other:a1"]?.input.text, "other host");

    const srv1Drafts = extractServerDraftsFromStorage(nextRaw, "srv_1");
    const updated = srv1Drafts["agent:srv_1:a1"]!;
    assert.equal(updated.input.text, "new text from phone");
    assert.equal(updated.input.attachments.length, 1);
    assert.ok(updated.updatedAt > 1000);
    assert.ok(updated.version > 4);

    const summary = summarizeAttachments(updated.input.attachments);
    assert.equal(summary[0]?.label, "app.ts");
  });

  it("collapses sent, abandoned, and empty-active drafts to EMPTY_DRAFT_HASH and supports ws-draft & new-workspace keys", () => {
    const sent: SyncedDraftRecord = {
      input: { text: "", attachments: [] },
      lifecycle: "sent",
      updatedAt: 1000,
      version: 2,
    };
    const abandoned: SyncedDraftRecord = {
      input: { text: "", attachments: [] },
      lifecycle: "abandoned",
      updatedAt: 2000,
      version: 3,
    };
    const emptyActive: SyncedDraftRecord = {
      input: { text: "", attachments: [] },
      lifecycle: "active",
      updatedAt: 3000,
      version: 4,
    };

    assert.equal(hashDraftRecord(sent), EMPTY_DRAFT_HASH);
    assert.equal(hashDraftRecord(abandoned), EMPTY_DRAFT_HASH);
    assert.equal(hashDraftRecord(emptyActive), EMPTY_DRAFT_HASH);
    assert.equal(hashDraftRecord(null), EMPTY_DRAFT_HASH);
    assert.equal(isDraftEmpty(sent), true);

    assert.equal(isServerDraftKey(buildWorkspaceDraftSyncKey("srv_1", "ws_abc"), "srv_1"), true);
    assert.equal(isServerDraftKey(buildNewWorkspaceSyncKey("srv_1"), "srv_1"), true);
    assert.equal(isServerDraftKey("draft:srv_1:random_local_id", "srv_1"), false);
  });
});
