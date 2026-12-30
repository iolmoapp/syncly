import { Platform } from "react-native";

interface WebStorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface PaseoDesktopApi {
  readonly platform?: string;
  readonly deviceName?: string;
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}

interface WebWindowLike {
  readonly localStorage?: WebStorageLike;
  readonly paseoDesktop?: PaseoDesktopApi;
  readonly location?: { readonly hostname?: string };
  readonly navigator?: { readonly userAgent?: string };
  readonly StorageEvent?: new (
    type: string,
    init?: {
      key?: string | null;
      newValue?: string | null;
      oldValue?: string | null;
      storageArea?: WebStorageLike | null;
    },
  ) => unknown;
  readonly Event?: new (type: string) => unknown;
  dispatchEvent?: (event: unknown) => boolean;
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
}

interface WebDocumentLike {
  readonly visibilityState?: string;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

function getWebWindow(): WebWindowLike | null {
  if (Platform.OS !== "web") return null;
  const w = (globalThis as unknown as { window?: WebWindowLike }).window;
  return w && typeof w === "object" ? w : null;
}

function getWebDocument(): WebDocumentLike | null {
  if (Platform.OS !== "web") return null;
  const d = (globalThis as unknown as { document?: WebDocumentLike }).document;
  return d && typeof d === "object" ? d : null;
}

export function isWebRuntime(): boolean {
  return Platform.OS === "web" && getWebWindow() !== null;
}

export function isElectronDesktopRuntime(): boolean {
  const win = getWebWindow();
  return Boolean(win?.paseoDesktop && typeof win.paseoDesktop.invoke === "function");
}

function isRawIpName(name: string): boolean {
  const trimmed = name.trim();
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(trimmed) || trimmed.includes(":");
}

export function getWebDeviceName(): string | null {
  const win = getWebWindow();
  if (!win) return null;
  const desktopName = win.paseoDesktop?.deviceName?.trim();
  if (desktopName && !isRawIpName(desktopName)) return desktopName;
  const ua = win.navigator?.userAgent ?? "";
  if (/Macintosh|Mac OS/i.test(ua)) return isElectronDesktopRuntime() ? "Mac Desktop" : "Mac Browser";
  if (/Windows/i.test(ua)) return isElectronDesktopRuntime() ? "Windows Desktop" : "Windows Browser";
  if (/Linux/i.test(ua)) return isElectronDesktopRuntime() ? "Linux Desktop" : "Linux Browser";
  return isElectronDesktopRuntime() ? "Paseo Desktop" : "Paseo Web";
}

/**
 * Parses Paseo's `@paseo:daemon-registry` JSON string (shared across web localStorage and mobile
 * AsyncStorage) to determine whether `serverId` is configured as a localhost daemon on this device.
 * Returns `true` if localhost, `false` if matched as remote, or `null` if unknown.
 */
export function isRegistryEntryLocalhost(
  rawRegistry: string | null | undefined,
  serverId: string,
): boolean | null {
  if (!rawRegistry || !serverId) return null;
  try {
    const parsed = JSON.parse(rawRegistry) as unknown;
    const hosts = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { hosts?: unknown[] }).hosts)
        ? (parsed as { hosts: unknown[] }).hosts
        : [];
    for (const item of hosts) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id =
        typeof rec.serverId === "string"
          ? rec.serverId
          : typeof rec.id === "string"
            ? rec.id
            : "";
      if (id && id !== serverId) continue;
      if (!id && hosts.length > 1) continue;
      const serialized = JSON.stringify(rec);
      if (
        /"type"\s*:\s*"directSocket"|"socket:|"127\.0\.0\.1(?::\d+)?"|"localhost(?::\d+)?"|"\[::1\](?::\d+)?"|"local:/i.test(
          serialized,
        )
      ) {
        return true;
      }
      if (id === serverId) {
        return false;
      }
    }
  } catch {
    // Ignore malformed registry payload.
  }
  return null;
}

/**
 * Determines whether the current web/Electron client runs directly on the host machine for `serverId`.
 */
export function isWebHostClientForServer(serverId: string, _hostHostname?: string): boolean {
  const win = getWebWindow();
  if (!win) return false;

  const registryMatch = isRegistryEntryLocalhost(
    win.localStorage?.getItem("@paseo:daemon-registry"),
    serverId,
  );
  if (registryMatch !== null) return registryMatch;

  if (isElectronDesktopRuntime()) {
    return true;
  }

  const locHost = win.location?.hostname?.trim().toLowerCase() ?? "";
  return locHost === "127.0.0.1" || locHost === "localhost" || locHost === "::1";
}

export function webStorageGetItem(key: string): string | null {
  const storage = getWebWindow()?.localStorage;
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function webStorageSetItem(key: string, value: string): void {
  const storage = getWebWindow()?.localStorage;
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // Ignore quota or security errors.
  }
}

export function webStorageRemoveItem(key: string): void {
  const storage = getWebWindow()?.localStorage;
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore security errors.
  }
}

export function webStorageGetAllKeys(): string[] {
  const storage = getWebWindow()?.localStorage;
  if (!storage) return [];
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (typeof k === "string") keys.push(k);
    }
    return keys;
  } catch {
    return [];
  }
}

export function subscribeWebLifecycle(handlers: {
  onOnline?: () => void;
  onOffline?: () => void;
  onVisible?: () => void;
  onStorage?: (key: string) => void;
}): () => void {
  const win = getWebWindow();
  const doc = getWebDocument();
  if (!win) return () => {};

  const handleOnline = () => handlers.onOnline?.();
  const handleOffline = () => handlers.onOffline?.();
  const handleVisibility = () => {
    if (doc?.visibilityState === "visible") handlers.onVisible?.();
  };
  const handleStorage = (ev: unknown) => {
    const rec = ev as { key?: unknown } | null;
    if (typeof rec?.key === "string") {
      handlers.onStorage?.(rec.key);
    }
  };

  win.addEventListener?.("online", handleOnline);
  win.addEventListener?.("offline", handleOffline);
  win.addEventListener?.("storage", handleStorage);
  doc?.addEventListener?.("visibilitychange", handleVisibility);

  return () => {
    win.removeEventListener?.("online", handleOnline);
    win.removeEventListener?.("offline", handleOffline);
    win.removeEventListener?.("storage", handleStorage);
    doc?.removeEventListener?.("visibilitychange", handleVisibility);
  };
}

/**
 * Dispatches a browser StorageEvent on window so Paseo's built-in `paseo-drafts` storage listener
 * merges remote text and attachments straight into `useDraftStore` live without JSX patching.
 */
export function dispatchWebStorageEvent(
  key: string,
  newValue: string | null,
  oldValue: string | null,
): void {
  const win = getWebWindow();
  if (!win || typeof win.dispatchEvent !== "function") return;
  try {
    if (typeof win.StorageEvent === "function") {
      win.dispatchEvent(
        new win.StorageEvent("storage", {
          key,
          newValue,
          oldValue,
          storageArea: win.localStorage ?? null,
        }),
      );
      return;
    }
    if (typeof win.Event === "function") {
      const ev = new win.Event("storage") as Record<string, unknown>;
      ev.key = key;
      ev.newValue = newValue;
      ev.oldValue = oldValue;
      win.dispatchEvent(ev);
    }
  } catch {
    // Ignore storage event dispatch errors in restricted runtimes.
  }
}

function stripFileProtocol(inputPath: string): string {
  if (!inputPath.startsWith("file://")) return inputPath;
  try {
    const url = new URL(inputPath);
    return decodeURIComponent(url.pathname);
  } catch {
    return inputPath.replace(/^file:\/\//, "");
  }
}

export async function readDesktopAttachmentBase64(storageKey: string): Promise<string | null> {
  const win = getWebWindow();
  const invoke = win?.paseoDesktop?.invoke;
  if (typeof invoke !== "function") return null;
  try {
    const res = await invoke("read_file_base64", { path: stripFileProtocol(storageKey) });
    return typeof res === "string" && res.length > 0 ? res : null;
  } catch {
    return null;
  }
}

export async function writeDesktopAttachmentBase64(input: {
  attachmentId: string;
  base64: string;
  extension: string;
}): Promise<{ path: string; byteSize: number | null } | null> {
  const win = getWebWindow();
  const invoke = win?.paseoDesktop?.invoke;
  if (typeof invoke !== "function") return null;
  try {
    const res = (await invoke("write_attachment_base64", {
      attachmentId: input.attachmentId,
      base64: input.base64,
      extension: input.extension,
    })) as { path?: unknown; byteSize?: unknown } | null;
    if (res && typeof res.path === "string" && res.path.length > 0) {
      return {
        path: res.path,
        byteSize: typeof res.byteSize === "number" ? res.byteSize : null,
      };
    }
  } catch {
    // Fall back gracefully if desktop attachment IPC is unavailable.
  }
  return null;
}

const PASEO_IDB_NAME = "paseo-attachment-bytes";
const PASEO_IDB_STORE = "attachments";
const PASEO_IDB_VERSION = 1;

interface IndexedDbRequestLike<T = unknown> {
  result: T;
  error?: unknown;
  onupgradeneeded?: (() => void) | null;
  addEventListener(type: string, listener: () => void): void;
}

interface IndexedDbDatabaseLike {
  objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string, options: { keyPath: string }): void;
  transaction(
    storeName: string,
    mode: "readonly" | "readwrite",
  ): {
    objectStore(name: string): {
      get(key: string): IndexedDbRequestLike;
      put(value: unknown): IndexedDbRequestLike;
    };
    addEventListener(type: string, listener: () => void): void;
    error?: unknown;
  };
  close(): void;
}

function openPaseoAttachmentDb(): Promise<IndexedDbDatabaseLike | null> {
  if (Platform.OS !== "web") return Promise.resolve(null);
  const idb = (globalThis as unknown as {
    indexedDB?: { open(name: string, version: number): IndexedDbRequestLike<IndexedDbDatabaseLike> };
  }).indexedDB;
  if (!idb || typeof idb.open !== "function") return Promise.resolve(null);

  return new Promise((resolve) => {
    try {
      const req = idb.open(PASEO_IDB_NAME, PASEO_IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(PASEO_IDB_STORE)) {
          db.createObjectStore(PASEO_IDB_STORE, { keyPath: "id" });
        }
      };
      req.addEventListener("success", () => resolve(req.result));
      req.addEventListener("error", () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

function uint8ToBase64Web(bytes: Uint8Array): string {
  const btoaFn = (globalThis as unknown as { btoa?: (s: string) => string }).btoa;
  if (typeof btoaFn !== "function") return "";
  const chunks: string[] = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoaFn(chunks.join(""));
}

function base64ToUint8Web(base64: string): Uint8Array {
  const atobFn = (globalThis as unknown as { atob?: (s: string) => string }).atob;
  if (typeof atobFn !== "function") return new Uint8Array(0);
  const bin = atobFn(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export async function readIndexedDbAttachmentBase64(storageKey: string): Promise<string | null> {
  const db = await openPaseoAttachmentDb();
  if (!db) return null;
  try {
    const rec = await new Promise<{ blob?: { arrayBuffer?: () => Promise<ArrayBuffer> } } | null>(
      (resolve) => {
        try {
          const tx = db.transaction(PASEO_IDB_STORE, "readonly");
          const req = tx.objectStore(PASEO_IDB_STORE).get(storageKey);
          req.addEventListener("success", () =>
            resolve((req.result as { blob?: { arrayBuffer?: () => Promise<ArrayBuffer> } }) ?? null),
          );
          req.addEventListener("error", () => resolve(null));
        } catch {
          resolve(null);
        }
      },
    );
    if (!rec?.blob || typeof rec.blob.arrayBuffer !== "function") return null;
    const buf = await rec.blob.arrayBuffer();
    const b64 = uint8ToBase64Web(new Uint8Array(buf));
    return b64.length > 0 ? b64 : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function writeIndexedDbAttachmentBase64(input: {
  attachmentId: string;
  base64: string;
  mimeType: string;
  fileName: string | null;
}): Promise<{ storageKey: string; byteSize: number } | null> {
  const db = await openPaseoAttachmentDb();
  if (!db) return null;
  try {
    const bytes = base64ToUint8Web(input.base64);
    const BlobCtor = (globalThis as unknown as {
      Blob?: new (parts: ArrayBuffer[], options: { type: string }) => { size: number };
    }).Blob;
    if (typeof BlobCtor !== "function") return null;
    const ab = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(ab).set(bytes);
    const blob = new BlobCtor([ab], { type: input.mimeType });
    const ok = await new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(PASEO_IDB_STORE, "readwrite");
        const req = tx.objectStore(PASEO_IDB_STORE).put({
          id: input.attachmentId,
          blob,
          createdAt: Date.now(),
          fileName: input.fileName,
        });
        req.addEventListener("success", () => resolve(true));
        req.addEventListener("error", () => resolve(false));
      } catch {
        resolve(false);
      }
    });
    if (!ok) return null;
    return { storageKey: input.attachmentId, byteSize: blob.size };
  } catch {
    return null;
  } finally {
    db.close();
  }
}
