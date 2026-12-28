import { stableHash, stableStringify } from "./plugin-settings.ts";

export const PASEO_DRAFTS_KEY = "paseo-drafts";
export const PASEO_DRAFT_STORE_VERSION = 5;
export const EMPTY_DRAFT_HASH = "empty";

export type DraftLifecycle = "active" | "abandoned" | "sent";

export interface ImageAttachmentMetadata {
  id: string;
  mimeType: string;
  storageType: "web-indexeddb" | "desktop-file" | "native-file";
  storageKey: string;
  fileName?: string | null;
  byteSize?: number | null;
  createdAt: number;
}

export interface SyncedDraftInput {
  text: string;
  attachments: unknown[];
  cwd?: string;
}

export interface SyncedDraftRecord {
  input: SyncedDraftInput;
  lifecycle: DraftLifecycle;
  updatedAt: number;
  version: number;
}

export interface ResolvedLocalImageMetadata {
  storageType: "web-indexeddb" | "desktop-file" | "native-file";
  storageKey: string;
  byteSize?: number | null;
}

export interface SyncedAttachmentSummary {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly detail?: string;
}

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/tiff": ".tiff",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
};

export function extensionForAttachment(fileName: string | null | undefined, mimeType: string): string {
  if (typeof fileName === "string") {
    const trimmed = fileName.trim();
    const dot = trimmed.lastIndexOf(".");
    if (dot > 0 && dot < trimmed.length - 1) {
      const ext = trimmed.slice(dot).toLowerCase();
      if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
    }
  }
  return MIME_EXTENSIONS[mimeType.toLowerCase()] ?? ".png";
}

/** Matches canonical session-input sync keys belonging strictly to `serverId`. */
export function isServerDraftKey(draftKey: string, serverId: string): boolean {
  if (!serverId) return false;
  const agentPrefix = `agent:${serverId}:`;
  if (draftKey.startsWith(agentPrefix)) {
    const rest = draftKey.slice(agentPrefix.length);
    if (!rest || rest.startsWith("draft_") || rest.startsWith("tab_")) return false;
    return true;
  }
  return (
    draftKey.startsWith(`ws-draft:${serverId}:`) ||
    draftKey === `new-workspace:${serverId}`
  );
}

/** Extracts `agentId` from `agent:<serverId>:<agentId>`, or returns null for non-agent drafts. */
export function parseAgentIdFromDraftKey(draftKey: string, serverId: string): string | null {
  const prefix = `agent:${serverId}:`;
  if (!serverId || !draftKey.startsWith(prefix)) return null;
  const agentId = draftKey.slice(prefix.length).trim();
  return agentId.length > 0 ? agentId : null;
}

export function buildAgentDraftKey(serverId: string, agentId: string): string {
  return `agent:${serverId}:${agentId}`;
}

export function buildWorkspaceDraftSyncKey(serverId: string, workspaceId: string): string {
  return `ws-draft:${serverId}:${workspaceId}`;
}

export function buildNewWorkspaceSyncKey(serverId: string): string {
  return `new-workspace:${serverId}`;
}

/** True when a syncKey maps 1-to-1 to Paseo's persisted `"paseo-drafts"` storage key. */
export function isPersistedAgentDraftKey(draftKey: string, serverId: string): boolean {
  if (!serverId) return false;
  const prefix = `agent:${serverId}:`;
  if (!draftKey.startsWith(prefix)) return false;
  const rest = draftKey.slice(prefix.length);
  return rest.length > 0 && !rest.startsWith("draft_") && !rest.startsWith("tab_");
}

export function isImageAttachment(item: unknown): item is { kind: "image"; metadata: ImageAttachmentMetadata } {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  if (rec.kind !== "image") return false;
  const meta = rec.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const m = meta as Record<string, unknown>;
  return (
    typeof m.id === "string" &&
    m.id.length > 0 &&
    typeof m.mimeType === "string" &&
    typeof m.storageKey === "string" &&
    (m.storageType === "desktop-file" ||
      m.storageType === "web-indexeddb" ||
      m.storageType === "native-file") &&
    typeof m.createdAt === "number"
  );
}

export function extractImageAttachments(record: SyncedDraftRecord): ImageAttachmentMetadata[] {
  if (record.lifecycle !== "active") return [];
  const out: ImageAttachmentMetadata[] = [];
  for (const item of record.input.attachments) {
    if (isImageAttachment(item)) {
      out.push(item.metadata);
    }
  }
  return out;
}

export function rewriteImageAttachmentsForLocalStore(
  record: SyncedDraftRecord,
  resolvedById: ReadonlyMap<string, ResolvedLocalImageMetadata>,
): SyncedDraftRecord {
  if (record.input.attachments.length === 0) return record;
  let changed = false;
  const nextAttachments: unknown[] = [];

  for (const item of record.input.attachments) {
    if (!isImageAttachment(item)) {
      nextAttachments.push(item);
      continue;
    }
    const resolved = resolvedById.get(item.metadata.id);
    if (!resolved) {
      // Skip unmaterializable remote image rather than inserting a broken platform path.
      changed = true;
      continue;
    }
    changed = true;
    nextAttachments.push({
      kind: "image",
      metadata: {
        ...item.metadata,
        storageType: resolved.storageType,
        storageKey: resolved.storageKey,
        ...(typeof resolved.byteSize === "number" ? { byteSize: resolved.byteSize } : {}),
      },
    });
  }

  if (!changed) return record;
  return {
    ...record,
    input: {
      ...record.input,
      attachments: nextAttachments,
    },
  };
}

function canonicalizeAttachmentForHash(item: unknown): unknown {
  if (isImageAttachment(item)) {
    // Exclude platform-specific storage fields and optional byteSize so desktop/web/native hash identically.
    return {
      kind: "image",
      id: item.metadata.id,
      mimeType: item.metadata.mimeType,
      fileName: item.metadata.fileName ?? null,
    };
  }
  return item;
}

/** Canonical hash for an attachment array (ignoring platform-specific image paths). */
export function hashAttachmentList(attachments: readonly unknown[]): string {
  if (attachments.length === 0) return "none";
  return stableHash(stableStringify(attachments.map(canonicalizeAttachmentForHash)));
}

/**
 * Semantic content hash of a draft record.
 * All empty/finalized states ("sent", "abandoned", or active with empty text + no attachments)
 * intentionally collapse to EMPTY_DRAFT_HASH so devices never ping-pong after sending or clearing.
 */
export function hashDraftRecord(record: SyncedDraftRecord | null | undefined): string {
  if (!record || record.lifecycle !== "active") return EMPTY_DRAFT_HASH;
  if (record.input.text.length === 0 && record.input.attachments.length === 0) {
    return EMPTY_DRAFT_HASH;
  }
  const canonical = {
    text: record.input.text,
    attachments: record.input.attachments.map(canonicalizeAttachmentForHash),
  };
  return stableHash(stableStringify(canonical));
}

export function isDraftEmpty(record: SyncedDraftRecord | null | undefined): boolean {
  return hashDraftRecord(record) === EMPTY_DRAFT_HASH;
}

export function hasDraftContent(record: SyncedDraftRecord | null | undefined): boolean {
  return !isDraftEmpty(record);
}

function normalizeDraftRecord(raw: unknown): SyncedDraftRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const lifecycle = rec.lifecycle;
  if (lifecycle !== "active" && lifecycle !== "abandoned" && lifecycle !== "sent") return null;
  const input = rec.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const inp = input as Record<string, unknown>;
  if (typeof inp.text !== "string" || !Array.isArray(inp.attachments)) return null;
  const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now();
  const version =
    typeof rec.version === "number" && Number.isInteger(rec.version) && rec.version > 0
      ? rec.version
      : 1;

  return {
    input: {
      text: inp.text,
      attachments: inp.attachments,
      ...(typeof inp.cwd === "string" ? { cwd: inp.cwd } : {}),
    },
    lifecycle,
    updatedAt,
    version,
  };
}

/** Extracts all valid running-agent drafts for `serverId` from Paseo's persisted `"paseo-drafts"` JSON string. */
export function extractServerDraftsFromStorage(
  raw: string | null | undefined,
  serverId: string,
): Record<string, SyncedDraftRecord> {
  const out: Record<string, SyncedDraftRecord> = {};
  if (!raw || !serverId) return out;
  try {
    const parsed = JSON.parse(raw) as { state?: { drafts?: Record<string, unknown> } };
    const drafts = parsed?.state?.drafts;
    if (!drafts || typeof drafts !== "object") return out;
    for (const [key, val] of Object.entries(drafts)) {
      if (!isPersistedAgentDraftKey(key, serverId)) continue;
      const normalized = normalizeDraftRecord(val);
      if (normalized) out[key] = normalized;
    }
  } catch {
    // Ignore invalid JSON.
  }
  return out;
}

/**
 * Merges incoming synced session drafts into Paseo's persisted `"paseo-drafts"` payload,
 * preserving drafts from other hosts and ensuring monotonic `updatedAt` + `version` so Paseo's
 * `applyPersistedDraftStorageUpdate` accepts every update immediately.
 */
export function mergeDraftsIntoPersistedStore(
  existingRaw: string | null | undefined,
  incomingDrafts: Record<string, SyncedDraftRecord>,
  now: number = Date.now(),
): { nextRaw: string; changedKeys: string[] } {
  let stateDrafts: Record<string, unknown> = {};
  let createModalDraft: unknown = null;
  let version = PASEO_DRAFT_STORE_VERSION;

  if (existingRaw) {
    try {
      const parsed = JSON.parse(existingRaw) as {
        version?: unknown;
        state?: { drafts?: Record<string, unknown>; createModalDraft?: unknown };
      };
      if (typeof parsed?.version === "number") version = parsed.version;
      if (parsed?.state?.drafts && typeof parsed.state.drafts === "object") {
        stateDrafts = { ...parsed.state.drafts };
      }
      if (parsed?.state && "createModalDraft" in parsed.state) {
        createModalDraft = parsed.state.createModalDraft ?? null;
      }
    } catch {
      stateDrafts = {};
    }
  }

  const changedKeys: string[] = [];
  for (const [draftKey, incoming] of Object.entries(incomingDrafts)) {
    const existing = normalizeDraftRecord(stateDrafts[draftKey]);
    if (hashDraftRecord(existing) === hashDraftRecord(incoming)) {
      continue;
    }
    const nextEmpty = isDraftEmpty(incoming);
    const nextUpdatedAt = Math.max(now, incoming.updatedAt, (existing?.updatedAt ?? 0) + 1);
    const nextVersion = Math.max(incoming.version, (existing?.version ?? 0) + 1, 1);
    stateDrafts[draftKey] = {
      input: {
        text: nextEmpty ? "" : incoming.input.text,
        attachments: nextEmpty ? [] : incoming.input.attachments,
        ...(incoming.input.cwd && !nextEmpty ? { cwd: incoming.input.cwd } : {}),
      },
      lifecycle: nextEmpty ? (incoming.lifecycle === "sent" ? "sent" : "abandoned") : "active",
      updatedAt: nextUpdatedAt,
      version: nextVersion,
    };
    changedKeys.push(draftKey);
  }

  const nextRaw = JSON.stringify({
    state: {
      drafts: stateDrafts,
      createModalDraft,
    },
    version,
  });

  return { nextRaw, changedKeys };
}

/** Human-readable summary of attachments in a draft (for mobile synced-attachments indicator). */
export function summarizeAttachments(attachments: readonly unknown[]): SyncedAttachmentSummary[] {
  const out: SyncedAttachmentSummary[] = [];
  for (let i = 0; i < attachments.length; i += 1) {
    const item = attachments[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const kind = typeof rec.kind === "string" ? rec.kind : "attachment";

    if (isImageAttachment(item)) {
      out.push({
        id: item.metadata.id,
        kind: "image",
        label: item.metadata.fileName || "Image",
        detail: item.metadata.mimeType,
      });
    } else if (kind === "file" && rec.attachment && typeof rec.attachment === "object") {
      const att = rec.attachment as Record<string, unknown>;
      out.push({
        id: String(att.id ?? `file-${i}`),
        kind: "file",
        label: String(att.fileName ?? "Uploaded file"),
        detail: typeof att.mimeType === "string" ? att.mimeType : undefined,
      });
    } else if (kind === "workspace_file" && typeof rec.path === "string") {
      out.push({
        id: `ws-${rec.path}-${i}`,
        kind: "workspace_file",
        label: rec.path.split("/").pop() || rec.path,
        detail: rec.path,
      });
    } else if (kind === "agent_attachment" && rec.attachment && typeof rec.attachment === "object") {
      const att = rec.attachment as Record<string, unknown>;
      out.push({
        id: `agent-att-${i}`,
        kind: "agent_attachment",
        label: typeof att.title === "string" && att.title.trim() ? att.title.trim() : "Attached context",
        detail: typeof att.mimeType === "string" ? att.mimeType : undefined,
      });
    } else if (kind === "plugin_resource" && rec.item && typeof rec.item === "object") {
      const it = rec.item as Record<string, unknown>;
      out.push({
        id: String(it.id ?? `plugin-${i}`),
        kind: "plugin_resource",
        label: String(it.title ?? it.identifier ?? "Plugin attachment"),
        detail: typeof rec.sourceTitle === "string" ? rec.sourceTitle : undefined,
      });
    } else {
      out.push({
        id: `att-${i}`,
        kind,
        label: kind.replace(/_/g, " "),
      });
    }
  }
  return out;
}

export function sanitizeBlobId(blobId: string): string {
  return blobId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
}
