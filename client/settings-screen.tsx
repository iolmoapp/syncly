import {
  type PluginScreenProps,
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import {
  DEFAULT_SYNCLY_SETTINGS,
  type DevicePlatform,
  type SynclySettings,
  getStatusRpc,
  synclyBridgeProbeSettings,
  synclySettings,
} from "../shared/contracts";
import { DeviceCopyModal } from "./device-copy-modal";
import { HostCopyModal } from "./host-copy-modal";
import {
  getSynclyHostsSnapshot,
  refreshAllSynclyHostSummaries,
  subscribeSynclyHosts,
} from "./host-registry";
import type { SyncConnectionPhase, SynclyController } from "./sync-controller";

export type SynclySettingsProps = (PluginSurfaceProps | PluginScreenProps) & {
  controller: SynclyController;
};

function formatRelativeTime(ts: number | null): string {
  if (!ts) return "Never";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 5) return "Just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString();
}

function phaseLabel(phase: SyncConnectionPhase, settings: SynclySettings): string {
  const activeCount =
    Number(settings.syncSessionInputs) +
    Number(settings.syncHostPluginSettings) +
    Number(settings.syncDevicePluginSettings);

  switch (phase) {
    case "connected":
      if (activeCount === 3) return "Connected · Live 2-way sync active";
      return `Connected · ${activeCount} of 3 live sync channels active`;
    case "syncing":
      return "Syncing with host…";
    case "connecting":
      return "Connecting to host…";
    case "awaiting_host":
      return "Waiting for host desktop to seed settings";
    case "offline":
      return "Offline · Aligns with host on reconnect";
    case "disabled":
      return "Paused · All live sync toggles off";
    case "error":
      return "Sync error";
    default:
      return "Starting…";
  }
}

function platformIconName(platform: DevicePlatform): string {
  if (platform === "android" || platform === "ios") return "Smartphone";
  if (platform === "desktop") return "Laptop";
  return "Globe";
}

export function SynclySettingsScreen(props: SynclySettingsProps) {
  const { theme, layout, controller } = props;
  const toast = useToast();
  // Read-only probe binds Paseo's appQueryClient to the live bridge immediately.
  useSettings(synclyBridgeProbeSettings);
  const live = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const connectedHosts = useSyncExternalStore(
    subscribeSynclyHosts,
    getSynclyHostsSnapshot,
    getSynclyHostsSnapshot,
  );
  const settingsState = useSettings(synclySettings);
  const fetchStatus = useRpc(getStatusRpc);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copyModalOpen, setCopyModalOpen] = useState(false);
  const [hostCopyModalOpen, setHostCopyModalOpen] = useState(false);

  const screenParams = "params" in props ? props.params : undefined;

  useEffect(() => {
    if (screenParams?.modal === "copy") {
      setCopyModalOpen(true);
      void controller.refreshAllDeviceSnapshots();
    } else if (screenParams?.modal === "host-copy") {
      setHostCopyModalOpen(true);
      void refreshAllSynclyHostSummaries();
    }
  }, [controller, screenParams?.modal]);

  const values: SynclySettings =
    settingsState.status === "ready" ? settingsState.values : DEFAULT_SYNCLY_SETTINGS;
  const { syncSessionInputs, syncHostPluginSettings, syncDevicePluginSettings } = values;

  useEffect(() => {
    if (settingsState.status === "ready") {
      controller.applySynclySettings({
        syncSessionInputs,
        syncHostPluginSettings,
        syncDevicePluginSettings,
      });
    }
  }, [
    controller,
    settingsState.status,
    syncSessionInputs,
    syncHostPluginSettings,
    syncDevicePluginSettings,
  ]);

  const statusQuery = useQuery({
    queryKey: [
      "syncly-status",
      live.serverRev,
      live.draftRev,
      live.connectedDevices.length,
      live.knownDevices.length,
    ],
    queryFn: () => fetchStatus({}),
    refetchInterval: 5_000,
  });

  const updateSettingsPatch = async (patch: Partial<SynclySettings>) => {
    if (settingsState.status !== "ready") return;
    const next: SynclySettings = { ...values, ...patch };
    controller.applySynclySettings(next);
    const ok = await settingsState.save(next, settingsState.revision);
    if (!ok) {
      toast.error("Failed to save Syncly settings. Reload and try again.");
      await settingsState.reload();
    }
  };

  const runAction = async (id: string, fn: () => Promise<void>, successMessage: string) => {
    if (busyAction) return;
    setBusyAction(id);
    try {
      await fn();
      await statusQuery.refetch();
      toast.show(successMessage, { variant: "success" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Sync action failed.");
    } finally {
      setBusyAction(null);
    }
  };

  const openCopyModal = () => {
    setCopyModalOpen(true);
    void controller.refreshAllDeviceSnapshots().then(() => statusQuery.refetch());
  };

  const openHostCopyModal = () => {
    setHostCopyModalOpen(true);
    void refreshAllSynclyHostSummaries();
  };

  const statusColor =
    live.phase === "connected"
      ? (theme.colors.statusSuccess ?? theme.colors.accent)
      : live.phase === "offline" || live.phase === "error"
        ? (theme.colors.statusDanger ?? "#ef4444")
        : theme.colors.foregroundMuted;

  const fontSizeSm = theme.fontSize?.sm ?? 12;

  const serverStatus = statusQuery.data;
  const knownDevices =
    serverStatus?.knownDevices && serverStatus.knownDevices.length > 0
      ? serverStatus.knownDevices
      : live.knownDevices.length > 0
        ? live.knownDevices
        : live.connectedDevices;
  const onlineCount = knownDevices.filter((d) => d.online).length;

  return (
    <View style={{ gap: 18 }}>
      <SettingsSection title="Live 2-way sync">
        <SettingsCard>
          <SettingsSwitch
            label="Session inputs (text & attachments)"
            hint="Syncs unsent composer text, images, files, workspace files, and Attachly attachments in real time across devices."
            value={values.syncSessionInputs}
            disabled={settingsState.status !== "ready" || settingsState.saving}
            onValueChange={(nextVal) => void updateSettingsPatch({ syncSessionInputs: nextVal })}
          />

          <SettingsSwitch
            label="Host-scoped plugin settings"
            hint="Refreshes host-stored plugin settings live across connected devices when changed on the daemon."
            value={values.syncHostPluginSettings}
            disabled={settingsState.status !== "ready" || settingsState.saving}
            onValueChange={(nextVal) =>
              void updateSettingsPatch({ syncHostPluginSettings: nextVal })
            }
          />

          <SettingsSwitch
            label="Device-scoped plugin settings"
            hint="Syncs device-stored plugin settings two-way in real time between host and connected devices."
            value={values.syncDevicePluginSettings}
            disabled={settingsState.status !== "ready" || settingsState.saving}
            onValueChange={(nextVal) =>
              void updateSettingsPatch({ syncDevicePluginSettings: nextVal })
            }
          />

          <SettingsRow
            label={phaseLabel(live.phase, values)}
            hint={
              live.lastActionSummary ||
              `Host: ${live.hostHostname || serverStatus?.hostHostname || "Unknown"} · Rev ${live.serverRev}`
            }
            error={live.lastError}
          >
            <View
              style={{
                width: 10,
                height: 10,
                borderRadius: 5,
                backgroundColor: statusColor,
              }}
            />
          </SettingsRow>

          <SettingsRow
            label="This device"
            hint={`${live.deviceName} (${live.platform}) · ${
              live.isHostClient ? "Host machine" : "Remote device"
            } · ${live.storageBackend}${live.liveBridgeReady ? " · Query hook ready" : ""}${
              live.composerHookReady ? ` · Composer hook ready (${live.liveComposerCount})` : ""
            }`}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
              {formatRelativeTime(live.lastSyncAt)}
            </Text>
          </SettingsRow>

          <SettingsAction
            label="Pull from host"
            hint="Align this device's plugin settings with the host daemon's current state."
            actionLabel={busyAction === "pull" ? "Pulling…" : "Pull now"}
            disabled={busyAction !== null}
            onPress={() => {
              void runAction(
                "pull",
                () => controller.syncFromHostNow(),
                "Pulled plugin settings from host.",
              );
            }}
          />

          <SettingsAction
            label="Push to all devices"
            hint="Overwrite the host daemon and all connected devices with this device's plugin settings."
            actionLabel={busyAction === "push" ? "Pushing…" : "Push all"}
            disabled={busyAction !== null}
            onPress={() => {
              void runAction(
                "push",
                () => controller.pushDeviceAsHostNow(),
                "Pushed plugin settings to host and all connected devices.",
              );
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Device settings">
        <SettingsCard>
          <SettingsAction
            label="Copy & paste device settings"
            hint="Pick one source device and one or more target devices to copy Paseo 'This device' settings (General, Appearance, Sidebar, Chat & panes, Shortcuts, Notifications, Hosts)."
            actionLabel="Copy & paste…"
            disabled={busyAction !== null}
            onPress={openCopyModal}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Host settings">
        <SettingsCard>
          <SettingsAction
            label="Copy & paste host settings"
            hint={`Copy host Paseo settings, terminal profiles, MCPs, skills, plugins (with exact uninstall mirror), and logins (Claude, Codex, OpenCode, Pi, Antigravity, Gem CLI) across connected hosts (${connectedHosts.length} online).`}
            actionLabel="Copy & paste…"
            disabled={busyAction !== null}
            onPress={openHostCopyModal}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={`Devices (${onlineCount} online · ${knownDevices.length} known)`}>
        <SettingsCard>
          {knownDevices.length === 0 ? (
            <SettingsRow label="No devices connected yet" hint="Devices appear here once connected." />
          ) : (
            knownDevices.map((dev) => {
              const isSelf = dev.clientId === live.clientId;
              const roleText = dev.isHostClient ? "Host machine" : "Remote device";
              const stateText = dev.online ? "Online" : "Offline";
              const queuedText = dev.pendingTransferCount > 0 ? " · Copy queued" : "";
              return (
                <SettingsRow
                  key={dev.clientId}
                  label={`${dev.deviceName}${isSelf ? " (This device)" : ""}`}
                  hint={`${dev.platform} · ${roleText} · ${stateText}${queuedText} · Seen ${formatRelativeTime(dev.lastSeenAt)}`}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <View
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 4,
                        backgroundColor: dev.online
                          ? theme.colors.statusSuccess
                          : theme.colors.foregroundMuted,
                      }}
                    />
                    <Icon
                      name={platformIconName(dev.platform)}
                      size={16}
                      color={dev.isHostClient ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <HostCopyModal
        open={hostCopyModalOpen}
        onOpenChange={setHostCopyModalOpen}
        theme={theme}
        layout={layout}
        hosts={connectedHosts}
        currentServerId={live.serverId}
        onRefreshHosts={async () => {
          await refreshAllSynclyHostSummaries();
        }}
        onCompleted={(output) => {
          const okCount = output.results.filter((r) => r.ok).length;
          const totalCount = output.results.length + output.errors.length;
          toast.show(
            `Host settings copied from ${output.sourceHostname} to ${okCount}/${totalCount} host${totalCount === 1 ? "" : "s"}.`,
            { variant: okCount === totalCount ? "success" : "info" },
          );
          void statusQuery.refetch();
        }}
      />
    </View>
                </SettingsRow>
              );
            })
          )}
        </SettingsCard>
      </SettingsSection>

      <DeviceCopyModal
        open={copyModalOpen}
        onOpenChange={setCopyModalOpen}
        theme={theme}
        layout={layout}
        devices={knownDevices}
        currentClientId={live.clientId}
        onRefreshDevices={async () => {
          await controller.refreshAllDeviceSnapshots();
          await statusQuery.refetch();
        }}
        onCopy={async (input) => {
          const res = await controller.copyDeviceSettings(input);
          await statusQuery.refetch();
          const parts: string[] = [];
          if (res.appliedLiveDeviceNames.length > 0) {
            parts.push(`applied live to ${res.appliedLiveDeviceNames.join(", ")}`);
          }
          if (res.queuedOfflineDeviceNames.length > 0) {
            parts.push(`queued for ${res.queuedOfflineDeviceNames.join(", ")}`);
          }
          toast.show(
            `Copied settings from ${res.sourceDeviceName} (${parts.join("; ")}).`,
            { variant: "success" },
          );
        }}
      />
      <HostCopyModal
        open={hostCopyModalOpen}
        onOpenChange={setHostCopyModalOpen}
        theme={theme}
        layout={layout}
        hosts={connectedHosts}
        currentServerId={live.serverId}
        onRefreshHosts={async () => {
          await refreshAllSynclyHostSummaries();
        }}
        onCompleted={(output) => {
          const okCount = output.results.filter((r) => r.ok).length;
          const totalCount = output.results.length + output.errors.length;
          toast.show(
            `Host settings copied from ${output.sourceHostname} to ${okCount}/${totalCount} host${totalCount === 1 ? "" : "s"}.`,
            { variant: okCount === totalCount ? "success" : "info" },
          );
          void statusQuery.refetch();
        }}
      />
    </View>
  );
}
