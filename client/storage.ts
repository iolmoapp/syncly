import { NativeModules, Platform, TurboModuleRegistry } from "react-native";
import {
  PREFERRED_EDITOR_PREFIX,
  STATIC_DEVICE_SETTINGS_KEYS,
} from "../shared/device-settings";
import {
  SYNCLY_LOCAL_PREFIX,
  isSyncedPluginSettingKey,
} from "../shared/plugin-settings";
import {
  isWebRuntime,
  webStorageGetAllKeys,
  webStorageGetItem,
  webStorageRemoveItem,
  webStorageSetItem,
} from "./web";

export interface SyncStorageAdapter {
  readonly backend: "web-localstorage" | "native-asyncstorage" | "memory-fallback";
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<string[]>;
  multiGet(keys: readonly string[]): Promise<Record<string, string | null>>;
}

interface NativeAsyncStorageModule {
  multiGet?: (
    keys: readonly string[],
    callback?: (errors: unknown, result?: readonly [string, string | null][]) => void,
  ) => unknown;
  multiSet?: (
    pairs: readonly [string, string][],
    callback?: (errors: unknown) => void,
  ) => unknown;
  multiRemove?: (
    keys: readonly string[],
    callback?: (errors: unknown) => void,
  ) => unknown;
  getAllKeys?: (callback?: (error: unknown, keys?: readonly string[]) => void) => unknown;
  getItem?: (key: string) => Promise<string | null>;
  setItem?: (key: string, value: string) => Promise<void>;
  removeItem?: (key: string) => Promise<void>;
}

const NATIVE_CALL_TIMEOUT_MS = 5_000;
const memoryFallback = new Map<string, string>();

const NATIVE_MODULE_CANDIDATES = [
  "RNCAsyncStorage",
  "RNC_AsyncSQLiteDBStorage",
  "PlatformLocalStorage",
  "RCTAsyncLocalStorage",
  "AsyncSQLiteDBStorage",
] as const;

function resolveNativeAsyncStorage(): NativeAsyncStorageModule | null {
  if (Platform.OS === "web") return null;

  try {
    if (TurboModuleRegistry && typeof TurboModuleRegistry.get === "function") {
      for (const name of NATIVE_MODULE_CANDIDATES) {
        const mod = TurboModuleRegistry.get(name) as NativeAsyncStorageModule | null;
        if (mod && (typeof mod.multiGet === "function" || typeof mod.getItem === "function")) {
          return mod;
        }
      }
    }
  } catch {
    // Fall back to legacy NativeModules.
  }

  try {
    const nm = NativeModules as Record<string, NativeAsyncStorageModule | undefined> | undefined;
    if (nm) {
      for (const name of NATIVE_MODULE_CANDIDATES) {
        const mod = nm[name];
        if (mod && (typeof mod.multiGet === "function" || typeof mod.getItem === "function")) {
          return mod;
        }
      }
    }
  } catch {
    // Ignore native module lookup errors.
  }

  return null;
}

function isNonEmptyNativeError(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  if (Array.isArray(err)) return err.length > 0;
  return true;
}

function callNativeCallbackOrPromise<T>(
  invoke: (cb: (err: unknown, result?: T) => void) => unknown,
  fallbackValue: T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error("Native AsyncStorage call timed out"));
      }
    }, NATIVE_CALL_TIMEOUT_MS);

    const finish = (err: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (isNonEmptyNativeError(err)) {
        reject(err instanceof Error ? err : new Error(String(err)));
      } else {
        resolve(value === undefined ? fallbackValue : value);
      }
    };

    try {
      const maybePromise = invoke(finish);
      if (maybePromise && typeof (maybePromise as Promise<T>).then === "function") {
        (maybePromise as Promise<T>).then(
          (val) => finish(null, val),
          (err) => finish(err),
        );
      }
    } catch (err) {
      finish(err);
    }
  });
}

async function nativeMultiGet(
  mod: NativeAsyncStorageModule,
  keys: readonly string[],
): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  if (keys.length === 0) return out;
  if (typeof mod.multiGet === "function") {
    const pairs = await callNativeCallbackOrPromise<readonly [string, string | null][]>(
      (cb) => mod.multiGet!(keys, cb),
      [],
    );
    for (const k of keys) out[k] = null;
    if (Array.isArray(pairs)) {
      for (const pair of pairs) {
        if (Array.isArray(pair) && typeof pair[0] === "string") {
          out[pair[0]] = typeof pair[1] === "string" ? pair[1] : null;
        }
      }
    }
    return out;
  }
  if (typeof mod.getItem === "function") {
    await Promise.all(
      keys.map(async (key) => {
        try {
          const val = await mod.getItem!(key);
          out[key] = typeof val === "string" ? val : null;
        } catch {
          out[key] = null;
        }
      }),
    );
  }
  return out;
}

async function nativeSetItem(mod: NativeAsyncStorageModule, key: string, value: string): Promise<void> {
  if (typeof mod.multiSet === "function") {
    await callNativeCallbackOrPromise<void>((cb) => mod.multiSet!([[key, value]], cb), undefined);
    return;
  }
  if (typeof mod.setItem === "function") {
    await mod.setItem(key, value);
  }
}

async function nativeRemoveItem(mod: NativeAsyncStorageModule, key: string): Promise<void> {
  if (typeof mod.multiRemove === "function") {
    await callNativeCallbackOrPromise<void>((cb) => mod.multiRemove!([key], cb), undefined);
    return;
  }
  if (typeof mod.removeItem === "function") {
    await mod.removeItem(key);
  }
}

async function nativeGetAllKeys(mod: NativeAsyncStorageModule): Promise<string[]> {
  if (typeof mod.getAllKeys === "function") {
    const keys = await callNativeCallbackOrPromise<readonly string[]>(
      (cb) => mod.getAllKeys!(cb),
      [],
    );
    return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string") : [];
  }
  return [];
}

export function createSyncStorageAdapter(): SyncStorageAdapter {
  const getNative = () => resolveNativeAsyncStorage();

  return {
    get backend() {
      if (isWebRuntime()) return "web-localstorage";
      if (getNative()) return "native-asyncstorage";
      return "memory-fallback";
    },

    async getItem(key: string): Promise<string | null> {
      if (isWebRuntime()) return webStorageGetItem(key);
      const native = getNative();
      if (native) {
        const res = await nativeMultiGet(native, [key]);
        return res[key] ?? null;
      }
      return memoryFallback.get(key) ?? null;
    },

    async setItem(key: string, value: string): Promise<void> {
      if (isWebRuntime()) {
        webStorageSetItem(key, value);
        return;
      }
      const native = getNative();
      if (native) {
        await nativeSetItem(native, key, value);
        return;
      }
      memoryFallback.set(key, value);
    },

    async removeItem(key: string): Promise<void> {
      if (isWebRuntime()) {
        webStorageRemoveItem(key);
        return;
      }
      const native = getNative();
      if (native) {
        await nativeRemoveItem(native, key);
        return;
      }
      memoryFallback.delete(key);
    },

    async getAllKeys(): Promise<string[]> {
      if (isWebRuntime()) return webStorageGetAllKeys();
      const native = getNative();
      if (native) return await nativeGetAllKeys(native);
      return Array.from(memoryFallback.keys());
    },

    async multiGet(keys: readonly string[]): Promise<Record<string, string | null>> {
      if (isWebRuntime()) {
        const out: Record<string, string | null> = {};
        for (const k of keys) out[k] = webStorageGetItem(k);
        return out;
      }
      const native = getNative();
      if (native) return await nativeMultiGet(native, keys);
      const out: Record<string, string | null> = {};
      for (const k of keys) out[k] = memoryFallback.get(k) ?? null;
      return out;
    },
  };
}

/** Lists all persisted device-scoped plugin settings keys currently present on this device. */
export async function listDevicePluginSettingKeys(storage: SyncStorageAdapter): Promise<string[]> {
  try {
    const all = await storage.getAllKeys();
    return all.filter(isSyncedPluginSettingKey).sort();
  } catch {
    return [];
  }
}

/** Lists all Paseo "This device" settings storage keys (static keys + dynamic per-project editor keys). */
export async function listDeviceSettingsKeys(storage: SyncStorageAdapter): Promise<string[]> {
  const keys = new Set<string>(STATIC_DEVICE_SETTINGS_KEYS);
  try {
    const all = await storage.getAllKeys();
    for (const k of all) {
      if (k.startsWith(PREFERRED_EDITOR_PREFIX)) {
        keys.add(k);
      }
    }
  } catch {
    // Static keys still remain readable via multiGet.
  }
  return Array.from(keys).sort();
}

export interface SyncWatermark {
  serverRev: number;
  hashes: Record<string, string>;
  updatedAt: number;
}

const CLIENT_ID_KEY = `${SYNCLY_LOCAL_PREFIX}client-id:v2`;

export async function getOrCreateSyncClientId(storage: SyncStorageAdapter): Promise<string> {
  try {
    const existing = await storage.getItem(CLIENT_ID_KEY);
    if (existing && existing.trim().length > 0) return existing.trim();
  } catch {
    // Generate fresh id below.
  }
  const rand = Math.random().toString(36).slice(2, 10);
  const id = `sync_${Platform.OS}_${Date.now().toString(36)}_${rand}`;
  await storage.setItem(CLIENT_ID_KEY, id).catch(() => {});
  return id;
}

export async function readSyncWatermark(
  storage: SyncStorageAdapter,
  serverId: string,
): Promise<SyncWatermark | null> {
  try {
    const raw = await storage.getItem(`${SYNCLY_LOCAL_PREFIX}watermark:v2:${serverId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SyncWatermark>;
    if (typeof parsed.serverRev !== "number" || !parsed.hashes) return null;
    return {
      serverRev: parsed.serverRev,
      hashes: parsed.hashes,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export async function writeSyncWatermark(
  storage: SyncStorageAdapter,
  serverId: string,
  watermark: SyncWatermark,
): Promise<void> {
  try {
    await storage.setItem(
      `${SYNCLY_LOCAL_PREFIX}watermark:v2:${serverId}`,
      JSON.stringify(watermark),
    );
  } catch {
    // Ignore storage errors.
  }
}
