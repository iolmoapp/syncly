import type { PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { SynclySettingsScreen } from "./settings-screen";
import type { SynclyController } from "./sync-controller";

export const SYNCLY_SCREEN_ID = "syncly";

export function SynclySidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="RefreshCw"
      active={currentScreen?.screenId === SYNCLY_SCREEN_ID}
      onPress={() => openScreen({ screenId: SYNCLY_SCREEN_ID })}
    />
  );
}

export function SynclyFullScreen(props: PluginScreenProps & { controller: SynclyController }) {
  const compact = props.layout.compact;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }}
      contentContainerStyle={{
        padding: compact ? 16 : 24,
        paddingBottom: compact ? 32 : 36,
        maxWidth: 780,
        width: "100%",
        alignSelf: "center",
      }}
      keyboardShouldPersistTaps="handled"
    >
      <SynclySettingsScreen {...props} />
    </ScrollView>
  );
}
