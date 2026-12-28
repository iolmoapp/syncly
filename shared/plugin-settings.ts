export const PLUGIN_DEVICE_SETTINGS_PREFIX = "@paseo:plugin-device-settings:";
export const SYNCLY_LOCAL_PREFIX = "syncly:";

export interface ParsedDevicePluginSettingKey {
  readonly pluginId: string;
  readonly settingsId: string;
}

const VALID_SEGMENT_RE = /^[a-z][a-z0-9_-]*$/;

/** Parses `@paseo:plugin-device-settings:<pluginId>/<settingsId>`, returning null for non-plugin or Syncly keys. */
export function parseDevicePluginSettingKey(key: string): ParsedDevicePluginSettingKey | null {
  if (!key.startsWith(PLUGIN_DEVICE_SETTINGS_PREFIX)) return null;
  const rest = key.slice(PLUGIN_DEVICE_SETTINGS_PREFIX.length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0 || slashIdx !== rest.lastIndexOf("/") || slashIdx >= rest.length - 1) {
    return null;
  }
  const pluginId = rest.slice(0, slashIdx);
  const settingsId = rest.slice(slashIdx + 1);
  if (pluginId === "syncly") return null;
  if (!VALID_SEGMENT_RE.test(pluginId) || !VALID_SEGMENT_RE.test(settingsId)) return null;
  return { pluginId, settingsId };
}

export function buildDevicePluginSettingKey(pluginId: string, settingsId: string): string {
  return `${PLUGIN_DEVICE_SETTINGS_PREFIX}${pluginId}/${settingsId}`;
}

export function isSyncedPluginSettingKey(key: string): boolean {
  return parseDevicePluginSettingKey(key) !== null;
}

/** Validates Paseo's persisted device plugin settings payload `{ version: number, values: Json }`. */
export function isValidDevicePluginSettingPayload(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const rec = parsed as Record<string, unknown>;
    return (
      typeof rec.version === "number" &&
      Number.isInteger(rec.version) &&
      rec.version > 0 &&
      "values" in rec
    );
  } catch {
    return false;
  }
}

/** Deterministic sorted-key JSON serialization so semantically equal JSON values hash identically. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : stableStringify(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${stableStringify(v)}`);
  }
  return `{${parts.join(",")}}`;
}

/** Fast deterministic 64-bit FNV-1a hash shared identically between client and server. */
export function stableHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch ^ ((i & 0xff) + 1);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** Computes a semantic hash for a stored plugin setting JSON string (independent of key order). */
export function hashSettingValue(rawValue: string | null): string {
  if (rawValue === null) return "null";
  try {
    return stableHash(stableStringify(JSON.parse(rawValue)));
  } catch {
    return stableHash(rawValue);
  }
}
