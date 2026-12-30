import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { DEVICE_SETTINGS_SECTION_IDS } from "./device-settings.ts";
import { HOST_SETTINGS_SECTION_IDS, isSafeId } from "./host-settings.ts";

export const synclySettingsSchema = z.object({
  syncSessionInputs: z.boolean().default(true),
  syncHostPluginSettings: z.boolean().default(true),
  syncDevicePluginSettings: z.boolean().default(true),
});

export type SynclySettings = z.infer<typeof synclySettingsSchema>;

export const DEFAULT_SYNCLY_SETTINGS: SynclySettings = synclySettingsSchema.parse({});

export const synclySettings = defineSettings({
  id: "syncly",
  scope: "host",
  version: 1,
  schema: synclySettingsSchema,
});

// Read-only device probe used strictly so Paseo's useSettings binds appQueryClient cleanly on mount.
export const synclyBridgeProbeSettings = defineSettings({
  id: "bridge-probe",
  scope: "device",
  version: 1,
  schema: z.object({}).default({}),
});

export const devicePlatformSchema = z.enum(["desktop", "web", "android", "ios", "unknown"]);
export type DevicePlatform = z.infer<typeof devicePlatformSchema>;

export const deviceSettingsSectionSchema = z.enum(DEVICE_SETTINGS_SECTION_IDS);

export const deviceSettingsSnapshotSchema = z.object({
  capturedAt: z.number(),
  entries: z.record(z.string(), z.string().nullable()),
});

export const deviceSettingsTransferSchema = z.object({
  transferId: z.string(),
  sourceClientId: z.string(),
  sourceDeviceName: z.string(),
  sections: z.array(deviceSettingsSectionSchema).min(1),
  snapshot: deviceSettingsSnapshotSchema,
  createdAt: z.number(),
});

export type DeviceSettingsTransfer = z.infer<typeof deviceSettingsTransferSchema>;

export const deviceInfoSchema = z.object({
  clientId: z.string(),
  deviceName: z.string(),
  platform: devicePlatformSchema,
  isHostClient: z.boolean(),
  online: z.boolean(),
  connectedAt: z.number(),
  lastSeenAt: z.number(),
  hasDeviceSettingsSnapshot: z.boolean(),
  deviceSettingsUpdatedAt: z.number().nullable(),
  pendingTransferCount: z.number().int().nonnegative(),
});

export type DeviceInfo = z.infer<typeof deviceInfoSchema>;

export const syncEntrySchema = z.object({
  value: z.string().nullable(),
  hash: z.string(),
  rev: z.number().int().nonnegative(),
  updatedAt: z.number(),
  updatedBy: z.string(),
});

export type SyncEntry = z.infer<typeof syncEntrySchema>;

export const syncedDraftInputSchema = z.object({
  text: z.string(),
  attachments: z.array(z.unknown()),
  cwd: z.string().optional(),
});

export const syncedDraftRecordSchema = z.object({
  input: syncedDraftInputSchema,
  lifecycle: z.enum(["active", "abandoned", "sent"]),
  updatedAt: z.number(),
  version: z.number().int().positive(),
});

export const syncedDraftEntrySchema = z.object({
  rev: z.number().int().nonnegative(),
  record: syncedDraftRecordSchema,
  updatedBy: z.string(),
  updatedAt: z.number(),
});

export type SyncedDraftEntry = z.infer<typeof syncedDraftEntrySchema>;

export const syncLogEventSchema = z.object({
  id: z.string(),
  timestamp: z.number(),
  kind: z.enum([
    "seed",
    "push",
    "reconnect_host_wins",
    "host_overwrite",
    "host_plugin_settings",
    "device_settings_copy",
    "host_settings_copy",
    "session_input",
  ]),
  actor: z.string(),
  summary: z.string(),
});

export type SyncLogEvent = z.infer<typeof syncLogEventSchema>;

export const handshakeRpc = defineRpc({
  name: "syncly.handshake",
  input: z.object({
    clientId: z.string().min(1),
    deviceName: z.string().min(1).max(120),
    platform: devicePlatformSchema,
    isHostClient: z.boolean(),
    lastSyncedServerRev: z.number().int().nonnegative(),
    localHashes: z.record(z.string(), z.string()),
    locallyModifiedKeys: z.array(z.string()).optional(),
    hostSeedValues: z.record(z.string(), z.string().nullable()).optional(),
  }),
  output: z.object({
    serverId: z.string(),
    hostHostname: z.string(),
    hostPlatform: z.string(),
    serverRev: z.number().int().nonnegative(),
    hostPluginSettingsRev: z.number().int().nonnegative(),
    seeded: z.boolean(),
    mode: z.enum([
      "seeded_from_host",
      "host_authoritative_pull",
      "host_reconcile",
      "in_sync",
      "awaiting_host_seed",
    ]),
    settingsToApply: z.record(z.string(), syncEntrySchema),
    hostShouldPushKeys: z.array(z.string()),
    conflictCount: z.number().int().nonnegative(),
    connectedDevices: z.array(deviceInfoSchema),
  }),
});

export const pushRpc = defineRpc({
  name: "syncly.push",
  input: z.object({
    clientId: z.string().min(1),
    deviceName: z.string().min(1).max(120).optional(),
    isHostClient: z.boolean(),
    baseServerRev: z.number().int().nonnegative(),
    forceHostOverwrite: z.boolean().optional(),
    settings: z.record(z.string(), z.string().nullable()),
  }),
  output: z.object({
    serverRev: z.number().int().nonnegative(),
    acceptedKeys: z.array(z.string()),
    rejectedSettings: z.record(z.string(), syncEntrySchema),
  }),
});

export const pullFullRpc = defineRpc({
  name: "syncly.pull_full",
  input: z.object({
    clientId: z.string().min(1),
  }),
  output: z.object({
    serverId: z.string(),
    serverRev: z.number().int().nonnegative(),
    hostPluginSettingsRev: z.number().int().nonnegative(),
    settings: z.record(z.string(), syncEntrySchema),
  }),
});

export const draftHandshakeRpc = defineRpc({
  name: "syncly.drafts.handshake",
  input: z.object({
    clientId: z.string().min(1),
    deviceName: z.string().min(1).max(120),
    isHostClient: z.boolean(),
    localHashes: z.record(z.string(), z.string()),
    hostSeedDrafts: z.record(z.string(), syncedDraftRecordSchema).optional(),
  }),
  output: z.object({
    draftRev: z.number().int().nonnegative(),
    draftEntriesToApply: z.record(z.string(), syncedDraftEntrySchema),
    currentRevs: z.record(z.string(), z.number().int().nonnegative()),
    seeded: z.boolean(),
  }),
});

export const draftPushRpc = defineRpc({
  name: "syncly.drafts.push",
  input: z.object({
    clientId: z.string().min(1),
    deviceName: z.string().min(1).max(120).optional(),
    isHostClient: z.boolean(),
    drafts: z.record(
      z.string(),
      z.object({
        baseRev: z.number().int().nonnegative(),
        record: syncedDraftRecordSchema,
      }),
    ),
  }),
  output: z.object({
    draftRev: z.number().int().nonnegative(),
    acceptedRevs: z.record(z.string(), z.number().int().nonnegative()),
    rejectedEntries: z.record(z.string(), syncedDraftEntrySchema),
  }),
});

export const getDraftRpc = defineRpc({
  name: "syncly.drafts.get",
  input: z.object({
    syncKey: z.string().min(1),
  }),
  output: z.object({
    draftRev: z.number().int().nonnegative(),
    entry: syncedDraftEntrySchema.nullable(),
  }),
});

export const uploadDraftBlobRpc = defineRpc({
  name: "syncly.drafts.blob.upload",
  input: z.object({
    blobId: z.string().min(1).max(160),
    mimeType: z.string().min(1).max(120),
    fileName: z.string().nullable().optional(),
    base64: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    blobId: z.string(),
    byteSize: z.number().int().nonnegative(),
  }),
});

export const downloadDraftBlobRpc = defineRpc({
  name: "syncly.drafts.blob.download",
  input: z.object({
    blobId: z.string().min(1).max(160),
  }),
  output: z.object({
    found: z.boolean(),
    blobId: z.string(),
    mimeType: z.string().optional(),
    fileName: z.string().nullable().optional(),
    base64: z.string().optional(),
    byteSize: z.number().int().nonnegative().optional(),
  }),
});

export const reportDeviceSnapshotRpc = defineRpc({
  name: "syncly.device_snapshot.report",
  input: z.object({
    clientId: z.string().min(1),
    deviceName: z.string().min(1).max(120),
    platform: devicePlatformSchema,
    isHostClient: z.boolean(),
    snapshot: deviceSettingsSnapshotSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    updatedAt: z.number(),
    knownDevices: z.array(deviceInfoSchema),
  }),
});

export const requestDeviceSnapshotsRpc = defineRpc({
  name: "syncly.device_snapshot.refresh_all",
  input: z.object({
    requesterClientId: z.string().min(1),
  }),
  output: z.object({
    requestedCount: z.number().int().nonnegative(),
    knownDevices: z.array(deviceInfoSchema),
  }),
});

export const copyDeviceSettingsRpc = defineRpc({
  name: "syncly.device_settings.copy",
  input: z.object({
    requestedByClientId: z.string().min(1),
    sourceClientId: z.string().min(1),
    targetClientIds: z.array(z.string().min(1)).min(1),
    sections: z.array(deviceSettingsSectionSchema).min(1),
  }),
  output: z.object({
    transferId: z.string(),
    sourceDeviceName: z.string(),
    appliedLiveDeviceNames: z.array(z.string()),
    queuedOfflineDeviceNames: z.array(z.string()),
    sections: z.array(deviceSettingsSectionSchema),
    knownDevices: z.array(deviceInfoSchema),
  }),
});

export const ackDeviceTransferRpc = defineRpc({
  name: "syncly.device_settings.ack",
  input: z.object({
    clientId: z.string().min(1),
    transferId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const getStatusRpc = defineRpc({
  name: "syncly.status",
  input: z.object({}),
  output: z.object({
    serverId: z.string(),
    hostHostname: z.string(),
    hostPlatform: z.string(),
    serverRev: z.number().int().nonnegative(),
    draftRev: z.number().int().nonnegative(),
    hostPluginSettingsRev: z.number().int().nonnegative(),
    devicePluginSettingsKeys: z.array(z.string()),
    hostPluginSettingsFiles: z.array(z.string()),
    connectedDevices: z.array(deviceInfoSchema),
    knownDevices: z.array(deviceInfoSchema),
    recentEvents: z.array(syncLogEventSchema),
  }),
});

export const syncStreamEventSchema = z.object({
  kind: z.enum([
    "patch",
    "full_reset",
    "devices",
    "host_plugin_settings",
    "draft_patch",
    "draft_reset",
    "request_device_snapshot",
    "apply_device_settings",
    "ping",
  ]),
  serverRev: z.number().int().nonnegative(),
  draftRev: z.number().int().nonnegative().optional(),
  originClientId: z.string().optional(),
  originDeviceName: z.string().optional(),
  settings: z.record(z.string(), syncEntrySchema).optional(),
  draftEntries: z.record(z.string(), syncedDraftEntrySchema).optional(),
  hostPluginSettingsRev: z.number().int().nonnegative().optional(),
  connectedDevices: z.array(deviceInfoSchema).optional(),
  knownDevices: z.array(deviceInfoSchema).optional(),
  deviceTransfer: deviceSettingsTransferSchema.optional(),
  reason: z.string().optional(),
});

export type SyncStreamEvent = z.infer<typeof syncStreamEventSchema>;

export const syncStreamSub = defineSubscription({
  name: "syncly.stream",
  input: z.object({
    clientId: z.string().min(1),
    deviceName: z.string().min(1).max(120),
    platform: devicePlatformSchema,
    isHostClient: z.boolean(),
  }),
  event: syncStreamEventSchema,
});

// ---------------------------------------------------------------------------
// Host-to-host manual copy & paste contracts
// ---------------------------------------------------------------------------

export const hostSettingsSectionSchema = z.enum(HOST_SETTINGS_SECTION_IDS);

const safeIdSchema = z
  .string()
  .min(1)
  .max(120)
  .refine(isSafeId, "Must be a single safe identifier without dot segments or path separators.");

export const hostPluginDescriptorSchema = z.object({
  id: safeIdSchema,
  name: z.string().optional(),
  enabled: z.boolean(),
  required: z.boolean(),
  sourceKind: z.enum(["registry", "git", "npm", "directory"]),
  installSpec: z.string().min(1),
  revision: z.string().optional(),
  pluginPath: z.string().optional(),
  isSelf: z.boolean().optional(),
  hasLocalArchive: z.boolean().optional(),
});

export type HostPluginDescriptor = z.infer<typeof hostPluginDescriptorSchema>;

export const portableFileEntrySchema = z.object({
  relPath: z.string().min(1),
  encoding: z.enum(["utf8", "base64"]),
  content: z.string(),
  mode: z.number().int().optional(),
  tokenizePaths: z.boolean().optional(),
});

export type PortableFileEntry = z.infer<typeof portableFileEntrySchema>;

export const hostSummaryRpc = defineRpc({
  name: "syncly.host.summary",
  input: z.object({}),
  output: z.object({
    serverId: z.string(),
    hostname: z.string(),
    platform: z.string(),
    arch: z.string(),
    homeDir: z.string(),
    paseoHome: z.string(),
    pluginCount: z.number().int().nonnegative(),
    enabledPluginCount: z.number().int().nonnegative(),
    localPluginCount: z.number().int().nonnegative(),
    marketplacePluginCount: z.number().int().nonnegative().optional(),
    terminalProfileCount: z.number().int().nonnegative(),
    detectedLogins: z.array(z.string()),
    detectedClis: z.array(z.string()),
    mcpServerCount: z.number().int().nonnegative(),
    skillCount: z.number().int().nonnegative(),
  }),
});

export type HostSummary = z.infer<typeof hostSummaryRpc.output>;

export const hostExportBundleSchema = z.object({
  schemaVersion: z.literal(1),
  exportedAt: z.number(),
  sourceServerId: z.string(),
  sourceHostname: z.string(),
  sourcePlatform: z.string(),
  sections: z.array(hostSettingsSectionSchema),
  paseoConfig: z
    .object({
      daemon: z.record(z.string(), z.unknown()).optional(),
      terminalProfiles: z.array(z.unknown()).optional(),
      daemonMcp: z.record(z.string(), z.unknown()).optional(),
      agents: z.record(z.string(), z.unknown()).optional(),
      agentsSkills: z.unknown().optional(),
      features: z.record(z.string(), z.unknown()).optional(),
      providers: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  plugins: z.array(hostPluginDescriptorSchema).optional(),
  pluginSettingsFiles: z.array(portableFileEntrySchema).optional(),
  pluginDataFiles: z.array(portableFileEntrySchema).optional(),
  mcpFiles: z.array(portableFileEntrySchema).optional(),
  claudeMcpServers: z.record(z.string(), z.unknown()).optional(),
  codexMcpBlock: z.string().nullable().optional(),
  opencodeMcpConfig: z.unknown().optional(),
  skillFiles: z.array(portableFileEntrySchema).optional(),
  harnessLoginFiles: z.array(portableFileEntrySchema).optional(),
  claudeKeychainCredentials: z.string().nullable().optional(),
  claudeJsonAuthFields: z.record(z.string(), z.unknown()).optional(),
  detectedLogins: z.array(z.string()),
  warnings: z.array(z.string()),
});

export type HostExportBundle = z.infer<typeof hostExportBundleSchema>;

export const exportHostBundleRpc = defineRpc({
  name: "syncly.host.export_bundle",
  input: z.object({
    sections: z.array(hostSettingsSectionSchema).min(1),
    includeLocalPluginArchives: z.boolean().default(true),
  }),
  output: z.object({
    bundle: hostExportBundleSchema,
    localPluginIdsToTransfer: z.array(z.string()),
  }),
});

export const exportHostPluginArchiveRpc = defineRpc({
  name: "syncly.host.export_plugin_archive",
  input: z.object({
    pluginId: safeIdSchema,
  }),
  output: z.object({
    pluginId: z.string(),
    found: z.boolean(),
    gzipBase64: z.string().optional(),
    fileCount: z.number().int().nonnegative(),
    byteSize: z.number().int().nonnegative(),
    error: z.string().optional(),
  }),
});

export const uploadHostPluginArchiveRpc = defineRpc({
  name: "syncly.host.upload_plugin_archive",
  input: z.object({
    transferId: safeIdSchema,
    pluginId: safeIdSchema,
    gzipBase64: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    pluginId: z.string(),
    stagedDir: z.string(),
    fileCount: z.number().int().nonnegative(),
  }),
});

export const hostImportInputSchema = z.object({
  transferId: safeIdSchema,
  bundle: hostExportBundleSchema,
  uninstallExtraPlugins: z.boolean().default(true),
  overwriteLocalPlugins: z.boolean().default(true),
  dryRun: z.boolean().default(false),
});

export const hostImportResultSchema = z.object({
  ok: z.boolean(),
  targetHostname: z.string(),
  targetServerId: z.string(),
  dryRun: z.boolean(),
  appliedSections: z.array(hostSettingsSectionSchema),
  pluginsInstalled: z.array(z.string()),
  pluginsUpdated: z.array(z.string()),
  pluginsUninstalled: z.array(z.string()),
  pluginsSkipped: z.array(z.string()),
  pluginsFailed: z.array(z.object({ id: z.string(), error: z.string() })),
  loginsApplied: z.array(z.string()),
  loginsSkipped: z.array(z.string()),
  missingClis: z.array(z.string()),
  warnings: z.array(z.string()),
  backupPath: z.string().nullable(),
  reloaded: z.boolean(),
});

export const importHostBundleRpc = defineRpc({
  name: "syncly.host.import_bundle",
  input: hostImportInputSchema,
  output: hostImportResultSchema,
});

export const startHostImportRpc = defineRpc({
  name: "syncly.host.import_start",
  input: hostImportInputSchema,
  output: z.object({
    accepted: z.boolean(),
    transferId: z.string(),
  }),
});

export const getHostImportStatusRpc = defineRpc({
  name: "syncly.host.import_status",
  input: z.object({
    transferId: safeIdSchema,
  }),
  output: z.object({
    status: z.enum(["running", "done", "error", "not_found"]),
    progress: z.string().optional(),
    result: hostImportResultSchema.optional(),
    error: z.string().optional(),
  }),
});

export type HostImportResult = z.infer<typeof hostImportResultSchema>;
