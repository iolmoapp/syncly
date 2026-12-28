import {
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginScreenProps,
  type PluginSurfaceProps,
  useSettings,
} from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { SynclySettingsScreen } from "./client/settings-screen";
import {
  SYNCLY_SCREEN_ID,
  SynclyFullScreen,
  SynclySidebarItem,
} from "./client/sidebar-item";
import { SynclyController } from "./client/sync-controller";
import { synclyBridgeProbeSettings, synclySettings } from "./shared/contracts";

export default function contribute(client: PluginClientContext) {
  const controller = new SynclyController(client);
  const stopController = controller.start();

  // Zero-UI mount point: binds Paseo's appQueryClient via public useSettings, maps composer workspaceId, and surfaces apply toasts.
  function SynclyBridgeMount({ workspaceId, agentId }: PluginComposerPillItemProps) {
    const toast = useToast();
    useSettings(synclyBridgeProbeSettings);
    const settingsState = useSettings(synclySettings);
    const ready = settingsState.status === "ready";
    const syncSessionInputs = ready ? settingsState.values.syncSessionInputs : null;
    const syncHostPluginSettings = ready ? settingsState.values.syncHostPluginSettings : null;
    const syncDevicePluginSettings = ready ? settingsState.values.syncDevicePluginSettings : null;

    useEffect(() => {
      if (agentId && workspaceId) {
        controller.registerComposerWorkspace(agentId, workspaceId);
      }
    }, [agentId, workspaceId]);

    useEffect(() => {
      if (
        syncSessionInputs !== null &&
        syncHostPluginSettings !== null &&
        syncDevicePluginSettings !== null
      ) {
        controller.applySynclySettings({
          syncSessionInputs,
          syncHostPluginSettings,
          syncDevicePluginSettings,
        });
      }
    }, [syncSessionInputs, syncHostPluginSettings, syncDevicePluginSettings]);

    useEffect(() => {
      return controller.subscribeToast(({ message, variant }) => {
        if (variant === "error") toast.error(message);
        else toast.show(message, { variant });
      });
    }, [toast]);

    return null;
  }

  function BoundSettingsScreen(props: PluginSurfaceProps) {
    return <SynclySettingsScreen {...props} controller={controller} />;
  }

  function BoundFullScreen(props: PluginScreenProps) {
    return <SynclyFullScreen {...props} controller={controller} />;
  }

  const cleanups: Array<() => void> = [
    stopController,
    client.addSettingsScreen({
      id: SYNCLY_SCREEN_ID,
      title: "Syncly",
      icon: "RefreshCw",
      Component: BoundSettingsScreen,
    }),
    client.addScreen({
      id: SYNCLY_SCREEN_ID,
      title: "Syncly",
      Component: BoundFullScreen,
    }),
    client.addSidebarHeaderItem({
      id: SYNCLY_SCREEN_ID,
      title: "Syncly",
      Component: SynclySidebarItem,
    }),
    client.addCommandCenterItem({
      id: "open-syncly",
      title: "Open Syncly settings",
      icon: "RefreshCw",
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: SYNCLY_SCREEN_ID });
      },
    }),
    client.addCommandCenterItem({
      id: "syncly-copy-device-settings",
      title: "Syncly: Copy & paste device settings",
      icon: "Copy",
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: SYNCLY_SCREEN_ID, params: { modal: "copy" } });
      },
    }),
    client.addCommandCenterItem({
      id: "syncly-copy-host-settings",
      title: "Syncly: Copy & paste host settings",
      icon: "Server",
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: SYNCLY_SCREEN_ID, params: { modal: "host-copy" } });
      },
    }),
    client.addCommandCenterItem({
      id: "syncly-pull-from-host",
      title: "Syncly: Pull plugin settings from host",
      icon: "RefreshCw",
      context: "global",
      onSelect() {
        void controller.syncFromHostNow();
      },
    }),
    client.addCommandCenterItem({
      id: "syncly-push-as-host",
      title: "Syncly: Push this device's plugin settings to all devices",
      icon: "RefreshCw",
      context: "global",
      onSelect() {
        void controller.pushDeviceAsHostNow();
      },
    }),
    client.addComposerPillItem({
      id: "syncly-bridge",
      title: "Syncly",
      Component: SynclyBridgeMount,
    }),
  ];

  return () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        cleanups[i]!();
      } catch {
        // Ignore cleanup errors during reload.
      }
    }
  };
}
