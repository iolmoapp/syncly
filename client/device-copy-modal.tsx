import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { DeviceInfo, DevicePlatform } from "../shared/contracts";
import {
  DEFAULT_COPY_SECTIONS,
  DEVICE_SETTINGS_SECTIONS,
  type DeviceSettingsSectionId,
} from "../shared/device-settings";

export interface DeviceCopyModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  devices: readonly DeviceInfo[];
  currentClientId: string;
  onRefreshDevices: () => Promise<void>;
  onCopy: (input: {
    sourceClientId: string;
    targetClientIds: string[];
    sections: DeviceSettingsSectionId[];
  }) => Promise<void>;
}

function platformIconName(platform: DevicePlatform): string {
  if (platform === "android" || platform === "ios") return "Smartphone";
  if (platform === "desktop") return "Laptop";
  return "Globe";
}

function formatAge(ts: number | null): string {
  if (!ts) return "No snapshot yet";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 10) return "Updated just now";
  if (diffSec < 60) return `Updated ${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Updated ${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `Updated ${diffHr}h ago`;
  return `Updated ${new Date(ts).toLocaleDateString()}`;
}

export function DeviceCopyModal({
  open,
  onOpenChange,
  theme,
  layout,
  devices,
  currentClientId,
  onRefreshDevices,
  onCopy,
}: DeviceCopyModalProps) {
  const [sourceClientId, setSourceClientId] = useState<string | null>(null);
  const [targetClientIds, setTargetClientIds] = useState<string[]>([]);
  const [sections, setSections] = useState<DeviceSettingsSectionId[]>([...DEFAULT_COPY_SECTIONS]);
  const [refreshing, setRefreshing] = useState(false);
  const [copying, setCopying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const colors = theme.colors;
  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;

  // Initialize sensible defaults whenever the modal opens.
  useEffect(() => {
    if (!open) return;
    setError(null);
    setSections([...DEFAULT_COPY_SECTIONS]);

    const selfDevice = devices.find((d) => d.clientId === currentClientId && d.hasDeviceSettingsSnapshot);
    const firstWithSnapshot = devices.find((d) => d.hasDeviceSettingsSnapshot);
    const initialSource = selfDevice?.clientId ?? firstWithSnapshot?.clientId ?? null;
    setSourceClientId(initialSource);
    setTargetClientIds([]);
  }, [open]);

  // Keep source valid if snapshots arrive after opening.
  useEffect(() => {
    if (!open || sourceClientId) return;
    const selfDevice = devices.find((d) => d.clientId === currentClientId && d.hasDeviceSettingsSnapshot);
    const firstWithSnapshot = devices.find((d) => d.hasDeviceSettingsSnapshot);
    const picked = selfDevice?.clientId ?? firstWithSnapshot?.clientId ?? null;
    if (picked) setSourceClientId(picked);
  }, [open, sourceClientId, devices, currentClientId]);

  const targetCandidates = useMemo(
    () => devices.filter((d) => d.clientId !== sourceClientId),
    [devices, sourceClientId],
  );

  // Strip targets that are no longer valid (e.g. chosen as source).
  const validSelectedTargets = useMemo(() => {
    const allowed = new Set(targetCandidates.map((d) => d.clientId));
    return targetClientIds.filter((id) => allowed.has(id));
  }, [targetCandidates, targetClientIds]);

  const selectSource = (clientId: string) => {
    setSourceClientId(clientId);
    setTargetClientIds((prev) => prev.filter((id) => id !== clientId));
    setError(null);
  };

  const toggleTarget = (clientId: string) => {
    setTargetClientIds((prev) =>
      prev.includes(clientId) ? prev.filter((id) => id !== clientId) : [...prev, clientId],
    );
    setError(null);
  };

  const selectAllTargets = () => {
    setTargetClientIds(targetCandidates.map((d) => d.clientId));
    setError(null);
  };

  const clearTargets = () => {
    setTargetClientIds([]);
  };

  const toggleSection = (id: DeviceSettingsSectionId) => {
    setSections((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
    setError(null);
  };

  const handleRefresh = async () => {
    if (refreshing || copying) return;
    setRefreshing(true);
    setError(null);
    try {
      await onRefreshDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to refresh device snapshots.");
    } finally {
      setRefreshing(false);
    }
  };

  const handleConfirmCopy = async () => {
    if (copying || !sourceClientId || validSelectedTargets.length === 0 || sections.length === 0) {
      return;
    }
    setCopying(true);
    setError(null);
    try {
      await onCopy({
        sourceClientId,
        targetClientIds: validSelectedTargets,
        sections,
      });
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to copy device settings.");
    } finally {
      setCopying(false);
    }
  };

  const canSubmit =
    !copying &&
    sourceClientId !== null &&
    validSelectedTargets.length > 0 &&
    sections.length > 0;

  const hostsSelected = sections.includes("hosts");
  const onlineCount = devices.filter((d) => d.online).length;

  return (
    <Modal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!copying) onOpenChange(nextOpen);
      }}
      title="Copy & paste device settings"
      icon={<Icon name="Copy" size={16} color={colors.accent} />}
    >
      <Modal.Content
        contentContainerStyle={{
          padding: layout.compact ? 16 : 20,
          gap: 16,
        }}
      >
        {/* Top bar: summary + refresh */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSm, flex: 1 }}>
            {devices.length} known device{devices.length === 1 ? "" : "s"} ({onlineCount} online)
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Refresh device snapshots"
            disabled={refreshing || copying}
            onPress={() => void handleRefresh()}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              opacity: refreshing || copying ? 0.55 : pressed ? 0.75 : 1,
            })}
          >
            {refreshing ? (
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
            ) : (
              <Icon name="RefreshCw" size={13} color={colors.foregroundMuted} />
            )}
            <Text style={{ color: colors.foreground, fontSize: fontSm, fontWeight: "500" }}>
              {refreshing ? "Refreshing…" : "Refresh"}
            </Text>
          </Pressable>
        </View>

        {/* Step 1: Copy from (single select) */}
        <View style={{ gap: 8 }}>
          <Text style={{ color: colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
            1. Copy from
          </Text>
          <View
            style={{
              borderRadius: 10,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              overflow: "hidden",
            }}
          >
            {devices.length === 0 ? (
              <View style={{ padding: 14 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>
                  No devices available yet. Wait a moment for this device to connect.
                </Text>
              </View>
            ) : (
              devices.map((dev, idx) => {
                const isSelected = sourceClientId === dev.clientId;
                const isSelf = dev.clientId === currentClientId;
                const disabled = !dev.hasDeviceSettingsSnapshot || copying;
                return (
                  <Pressable
                    key={dev.clientId}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: isSelected, disabled }}
                    disabled={disabled}
                    onPress={() => selectSource(dev.clientId)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                      ...(idx > 0
                        ? { borderTopWidth: 1, borderTopColor: colors.border }
                        : {}),
                      backgroundColor: isSelected ? colors.surface2 : "transparent",
                      opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
                    })}
                  >
                    <View
                      style={{
                        width: 18,
                        height: 18,
                        borderRadius: 9,
                        borderWidth: 2,
                        borderColor: isSelected ? colors.accent : colors.foregroundMuted,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {isSelected ? (
                        <View
                          style={{
                            width: 9,
                            height: 9,
                            borderRadius: 5,
                            backgroundColor: colors.accent,
                          }}
                        />
                      ) : null}
                    </View>

                    <Icon
                      name={platformIconName(dev.platform)}
                      size={16}
                      color={isSelected ? colors.accent : colors.foregroundMuted}
                    />

                    <View style={{ flex: 1, gap: 2 }}>
                      <Text
                        style={{
                          color: colors.foreground,
                          fontSize: fontBase,
                          fontWeight: isSelected ? "600" : "500",
                        }}
                        numberOfLines={1}
                      >
                        {dev.deviceName}
                        {isSelf ? " (This device)" : ""}
                      </Text>
                      <Text
                        style={{ color: colors.foregroundMuted, fontSize: fontSm }}
                        numberOfLines={1}
                      >
                        {dev.platform}
                        {dev.isHostClient ? " · Host" : ""}
                        {" · "}
                        {dev.online ? "Online" : "Offline"}
                        {" · "}
                        {formatAge(dev.deviceSettingsUpdatedAt)}
                      </Text>
                    </View>

                    <View
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 4,
                        backgroundColor: dev.online
                          ? colors.statusSuccess
                          : colors.foregroundMuted,
                      }}
                    />
                  </Pressable>
                );
              })
            )}
          </View>
        </View>

        {/* Step 2: Copy to (multi-select) */}
        <View style={{ gap: 8 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
              2. Copy to ({validSelectedTargets.length} selected)
            </Text>
            {targetCandidates.length > 0 ? (
              <View style={{ flexDirection: "row", gap: 10 }}>
                <Pressable
                  accessibilityRole="button"
                  disabled={copying}
                  onPress={selectAllTargets}
                  style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
                >
                  <Text style={{ color: colors.accent, fontSize: fontSm, fontWeight: "500" }}>
                    Select all
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={copying || validSelectedTargets.length === 0}
                  onPress={clearTargets}
                  style={({ pressed }) => ({
                    opacity: validSelectedTargets.length === 0 ? 0.4 : pressed ? 0.65 : 1,
                  })}
                >
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>Clear</Text>
                </Pressable>
              </View>
            ) : null}
          </View>

          <View
            style={{
              borderRadius: 10,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              overflow: "hidden",
            }}
          >
            {targetCandidates.length === 0 ? (
              <View style={{ padding: 14 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>
                  No other devices found yet. Open Paseo on another device (Android, iOS, web, or
                  desktop) connected to this host and tap Refresh.
                </Text>
              </View>
            ) : (
              targetCandidates.map((dev, idx) => {
                const isChecked = validSelectedTargets.includes(dev.clientId);
                const isSelf = dev.clientId === currentClientId;
                return (
                  <Pressable
                    key={dev.clientId}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: isChecked, disabled: copying }}
                    disabled={copying}
                    onPress={() => toggleTarget(dev.clientId)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                      ...(idx > 0
                        ? { borderTopWidth: 1, borderTopColor: colors.border }
                        : {}),
                      backgroundColor: isChecked ? colors.surface2 : "transparent",
                      opacity: copying ? 0.55 : pressed ? 0.8 : 1,
                    })}
                  >
                    <View
                      style={{
                        width: 18,
                        height: 18,
                        borderRadius: 5,
                        borderWidth: 2,
                        borderColor: isChecked ? colors.accent : colors.foregroundMuted,
                        backgroundColor: isChecked ? colors.accent : "transparent",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {isChecked ? (
                        <Icon name="Check" size={12} color={colors.accentForeground} />
                      ) : null}
                    </View>

                    <Icon
                      name={platformIconName(dev.platform)}
                      size={16}
                      color={isChecked ? colors.accent : colors.foregroundMuted}
                    />

                    <View style={{ flex: 1, gap: 2 }}>
                      <Text
                        style={{
                          color: colors.foreground,
                          fontSize: fontBase,
                          fontWeight: isChecked ? "600" : "500",
                        }}
                        numberOfLines={1}
                      >
                        {dev.deviceName}
                        {isSelf ? " (This device)" : ""}
                      </Text>
                      <Text
                        style={{ color: colors.foregroundMuted, fontSize: fontSm }}
                        numberOfLines={1}
                      >
                        {dev.platform}
                        {dev.isHostClient ? " · Host" : ""}
                        {" · "}
                        {dev.online ? "Online · applies immediately" : "Offline · queued until reconnect"}
                      </Text>
                    </View>

                    <View
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 4,
                        backgroundColor: dev.online
                          ? colors.statusSuccess
                          : colors.statusWarning,
                      }}
                    />
                  </Pressable>
                );
              })
            )}
          </View>
        </View>

        {/* Step 3: Sections to copy ("This device" tabs) */}
        <View style={{ gap: 8 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
              3. Settings to copy
            </Text>
            <View style={{ flexDirection: "row", gap: 10 }}>
              <Pressable
                accessibilityRole="button"
                disabled={copying}
                onPress={() => setSections(DEVICE_SETTINGS_SECTIONS.map((s) => s.id))}
                style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
              >
                <Text style={{ color: colors.accent, fontSize: fontSm, fontWeight: "500" }}>All</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={copying}
                onPress={() => setSections([...DEFAULT_COPY_SECTIONS])}
                style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>Defaults</Text>
              </Pressable>
            </View>
          </View>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {DEVICE_SETTINGS_SECTIONS.map((section) => {
              const active = sections.includes(section.id);
              return (
                <Pressable
                  key={section.id}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: active, disabled: copying }}
                  disabled={copying}
                  onPress={() => toggleSection(section.id)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 7,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: active ? colors.accent : colors.border,
                    backgroundColor: active ? colors.surface2 : colors.surface1,
                    opacity: copying ? 0.55 : pressed ? 0.8 : 1,
                  })}
                >
                  <Icon
                    name={section.icon}
                    size={14}
                    color={active ? colors.accent : colors.foregroundMuted}
                  />
                  <Text
                    style={{
                      color: active ? colors.foreground : colors.foregroundMuted,
                      fontSize: fontSm,
                      fontWeight: active ? "600" : "400",
                    }}
                  >
                    {section.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {hostsSelected ? (
            <View
              style={{
                padding: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.statusWarning,
                backgroundColor: colors.surface1,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>
                Hosts uses safe merge: existing target host connections stay intact, localhost-only
                entries are skipped, and host names, appearance, and portable relay/remote hosts are
                copied.
              </Text>
            </View>
          ) : null}

          <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>
            General, Appearance, Chat & panes, Shortcuts, and Notifications update live. Sidebar
            view/order updates on next reload. Desktop-only daemon options and per-device pane sizes
            always stay local.
          </Text>
        </View>

        {error ? (
          <Text style={{ color: colors.statusDanger, fontSize: fontSm }}>{error}</Text>
        ) : null}

        {/* Footer actions */}
        <View
          style={{
            flexDirection: "row",
            justifyContent: "flex-end",
            alignItems: "center",
            gap: 10,
            paddingTop: 4,
          }}
        >
          <Pressable
            accessibilityRole="button"
            disabled={copying}
            onPress={() => onOpenChange(false)}
            style={({ pressed }) => ({
              paddingHorizontal: 14,
              paddingVertical: 9,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              opacity: copying ? 0.5 : pressed ? 0.75 : 1,
            })}
          >
            <Text style={{ color: colors.foreground, fontSize: fontBase, fontWeight: "500" }}>
              Cancel
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={!canSubmit}
            onPress={() => void handleConfirmCopy()}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 16,
              paddingVertical: 9,
              borderRadius: 8,
              backgroundColor: colors.accent,
              opacity: !canSubmit ? 0.45 : pressed ? 0.8 : 1,
            })}
          >
            {copying ? (
              <ActivityIndicator size="small" color={colors.accentForeground} />
            ) : (
              <Icon name="Copy" size={14} color={colors.accentForeground} />
            )}
            <Text style={{ color: colors.accentForeground, fontSize: fontBase, fontWeight: "600" }}>
              {copying
                ? "Copying…"
                : validSelectedTargets.length === 0
                  ? "Copy settings"
                  : `Copy to ${validSelectedTargets.length} device${validSelectedTargets.length === 1 ? "" : "s"}`}
            </Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
