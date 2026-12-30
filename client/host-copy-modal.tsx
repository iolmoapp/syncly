import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  DEFAULT_HOST_COPY_SECTIONS,
  HOST_SETTINGS_SECTIONS,
  type HostSettingsSectionId,
} from "../shared/host-settings";
import {
  type HostCopyRunOutput,
  type RegisteredSynclyHost,
  copyHostSettingsAcrossHosts,
} from "./host-registry";

export interface HostCopyModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  hosts: readonly RegisteredSynclyHost[];
  currentServerId: string;
  onRefreshHosts: () => Promise<void>;
  onCompleted?: (output: HostCopyRunOutput) => void;
}

function hostPlatformLabel(platform: string, arch?: string): string {
  const osLabel =
    platform === "darwin"
      ? "macOS"
      : platform === "linux"
        ? "Linux"
        : platform === "win32"
          ? "Windows"
          : platform || "Host";
  return arch ? `${osLabel} (${arch})` : osLabel;
}

function hostPlatformIcon(platform: string): string {
  if (platform === "darwin") return "Laptop";
  if (platform === "linux") return "Server";
  if (platform === "win32") return "Monitor";
  return "Server";
}

function formatHostMeta(host: RegisteredSynclyHost): string {
  const s = host.summary;
  if (!s) {
    return host.lastError
      ? `Error: ${host.lastError}`
      : `${hostPlatformLabel(host.platform)} · Loading summary…`;
  }
  const pluginBreakdown: string[] = [];
  if (typeof s.marketplacePluginCount === "number" && s.marketplacePluginCount > 0) {
    pluginBreakdown.push(`${s.marketplacePluginCount} marketplace`);
  }
  if (s.localPluginCount > 0) {
    pluginBreakdown.push(`${s.localPluginCount} local`);
  }
  const pluginLabel =
    pluginBreakdown.length > 0
      ? `${s.pluginCount} plugin${s.pluginCount === 1 ? "" : "s"} (${pluginBreakdown.join(", ")})`
      : `${s.pluginCount} plugin${s.pluginCount === 1 ? "" : "s"}`;
  const parts = [
    hostPlatformLabel(s.platform, s.arch),
    pluginLabel,
    `${s.mcpServerCount} MCP${s.mcpServerCount === 1 ? "" : "s"}`,
    `${s.skillCount} skill${s.skillCount === 1 ? "" : "s"}`,
  ];
  if (s.detectedLogins.length > 0) {
    parts.push(`Logins: ${s.detectedLogins.join(", ")}`);
  }
  return parts.join(" · ");
}

export function HostCopyModal({
  open,
  onOpenChange,
  theme,
  layout,
  hosts,
  currentServerId,
  onRefreshHosts,
  onCompleted,
}: HostCopyModalProps) {
  const [sourceServerId, setSourceServerId] = useState<string | null>(null);
  const [targetServerIds, setTargetServerIds] = useState<string[]>([]);
  const [sections, setSections] = useState<HostSettingsSectionId[]>([
    ...DEFAULT_HOST_COPY_SECTIONS,
  ]);
  const [uninstallExtraPlugins, setUninstallExtraPlugins] = useState(true);
  const [overwriteLocalPlugins, setOverwriteLocalPlugins] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [running, setRunning] = useState(false);
  const [progressText, setProgressText] = useState<string | null>(null);
  const [runOutput, setRunOutput] = useState<HostCopyRunOutput | null>(null);
  const [error, setError] = useState<string | null>(null);

  const colors = theme.colors;
  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;

  const readyHosts = useMemo(
    () => hosts.filter((h) => Boolean(h.serverId)),
    [hosts],
  );

  useEffect(() => {
    if (!open) return;
    setError(null);
    setRunOutput(null);
    setProgressText(null);
    setSections([...DEFAULT_HOST_COPY_SECTIONS]);
    setUninstallExtraPlugins(true);
    setOverwriteLocalPlugins(true);

    const selfHost = readyHosts.find((h) => h.serverId === currentServerId);
    const initialSource = selfHost?.serverId ?? readyHosts[0]?.serverId ?? null;
    setSourceServerId(initialSource);
    setTargetServerIds([]);
  }, [open]);

  useEffect(() => {
    if (!open || sourceServerId) return;
    const selfHost = readyHosts.find((h) => h.serverId === currentServerId);
    const picked = selfHost?.serverId ?? readyHosts[0]?.serverId ?? null;
    if (picked) setSourceServerId(picked);
  }, [open, sourceServerId, readyHosts, currentServerId]);

  const targetCandidates = useMemo(
    () => readyHosts.filter((h) => h.serverId !== sourceServerId),
    [readyHosts, sourceServerId],
  );

  const validSelectedTargets = useMemo(() => {
    const allowed = new Set(targetCandidates.map((h) => h.serverId));
    return targetServerIds.filter((id) => allowed.has(id));
  }, [targetCandidates, targetServerIds]);

  const selectSource = (serverId: string) => {
    setSourceServerId(serverId);
    setTargetServerIds((prev) => prev.filter((id) => id !== serverId));
    setRunOutput(null);
    setError(null);
  };

  const toggleTarget = (serverId: string) => {
    setTargetServerIds((prev) =>
      prev.includes(serverId) ? prev.filter((id) => id !== serverId) : [...prev, serverId],
    );
    setRunOutput(null);
    setError(null);
  };

  const toggleSection = (id: HostSettingsSectionId) => {
    setSections((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
    setRunOutput(null);
    setError(null);
  };

  const handleRefresh = async () => {
    if (refreshing || running) return;
    setRefreshing(true);
    setError(null);
    try {
      await onRefreshHosts();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to refresh connected hosts.");
    } finally {
      setRefreshing(false);
    }
  };

  const executeCopy = async (dryRun: boolean) => {
    if (running || !sourceServerId || validSelectedTargets.length === 0 || sections.length === 0) {
      return;
    }
    setRunning(true);
    setError(null);
    setRunOutput(null);
    setProgressText(dryRun ? "Calculating preview…" : "Starting host copy…");
    try {
      const output = await copyHostSettingsAcrossHosts({
        sourceServerId,
        targetServerIds: validSelectedTargets,
        sections,
        uninstallExtraPlugins,
        overwriteLocalPlugins,
        dryRun,
        onProgress: (msg) => setProgressText(msg),
      });
      setRunOutput(output);
      if (!dryRun) {
        onCompleted?.(output);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Host copy failed.");
    } finally {
      setRunning(false);
      setProgressText(null);
    }
  };

  const pluginsSelected = sections.includes("plugins");
  const canSubmit =
    !running &&
    sourceServerId !== null &&
    validSelectedTargets.length > 0 &&
    sections.length > 0;

  return (
    <Modal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!running) onOpenChange(nextOpen);
      }}
      title="Copy & paste host settings"
      icon={<Icon name="Server" size={16} color={colors.accent} />}
    >
      <Modal.Content
        contentContainerStyle={{
          padding: layout.compact ? 16 : 20,
          gap: 16,
        }}
      >
        {/* Top bar: connected host count + refresh */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSm, flex: 1 }}>
            {readyHosts.length} connected host{readyHosts.length === 1 ? "" : "s"} with Syncly
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Refresh connected hosts"
            disabled={refreshing || running}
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
              opacity: refreshing || running ? 0.55 : pressed ? 0.75 : 1,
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

        {/* Step 1: Copy from host (single select) */}
        <View style={{ gap: 8 }}>
          <Text style={{ color: colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
            1. Copy from host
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
            {readyHosts.length === 0 ? (
              <View style={{ padding: 14 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>
                  No connected hosts with Syncly found yet. Tap Refresh once connected.
                </Text>
              </View>
            ) : (
              readyHosts.map((host, idx) => {
                const isSelected = sourceServerId === host.serverId;
                const isCurrent = host.serverId === currentServerId;
                const disabled = running || Boolean(host.lastError && !host.summary);
                return (
                  <Pressable
                    key={host.serverId}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: isSelected, disabled }}
                    disabled={disabled}
                    onPress={() => selectSource(host.serverId)}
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
                      name={hostPlatformIcon(host.platform)}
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
                        {host.hostname}
                        {isCurrent ? " (Current host)" : ""}
                      </Text>
                      <Text
                        style={{ color: colors.foregroundMuted, fontSize: fontSm }}
                        numberOfLines={2}
                      >
                        {formatHostMeta(host)}
                      </Text>
                    </View>
                  </Pressable>
                );
              })
            )}
          </View>
        </View>

        {/* Step 2: Copy to target hosts (multi-select) */}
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
              2. Paste to host{validSelectedTargets.length === 1 ? "" : "s"} (
              {validSelectedTargets.length} selected)
            </Text>
            {targetCandidates.length > 0 ? (
              <View style={{ flexDirection: "row", gap: 10 }}>
                <Pressable
                  accessibilityRole="button"
                  disabled={running}
                  onPress={() => setTargetServerIds(targetCandidates.map((h) => h.serverId))}
                  style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
                >
                  <Text style={{ color: colors.accent, fontSize: fontSm, fontWeight: "500" }}>
                    Select all
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={running || validSelectedTargets.length === 0}
                  onPress={() => setTargetServerIds([])}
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
                  No other connected hosts with Syncly found. Add another host in Paseo Settings →
                  Hosts, install Syncly on it, and tap Refresh.
                </Text>
              </View>
            ) : (
              targetCandidates.map((host, idx) => {
                const isChecked = validSelectedTargets.includes(host.serverId);
                const isCurrent = host.serverId === currentServerId;
                return (
                  <Pressable
                    key={host.serverId}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: isChecked, disabled: running }}
                    disabled={running}
                    onPress={() => toggleTarget(host.serverId)}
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
                      opacity: running ? 0.55 : pressed ? 0.8 : 1,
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
                      name={hostPlatformIcon(host.platform)}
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
                        {host.hostname}
                        {isCurrent ? " (Current host)" : ""}
                      </Text>
                      <Text
                        style={{ color: colors.foregroundMuted, fontSize: fontSm }}
                        numberOfLines={2}
                      >
                        {formatHostMeta(host)}
                      </Text>
                    </View>
                  </Pressable>
                );
              })
            )}
          </View>
        </View>

        {/* Step 3: Host sections to copy */}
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
              3. What to copy
            </Text>
            <View style={{ flexDirection: "row", gap: 10 }}>
              <Pressable
                accessibilityRole="button"
                disabled={running}
                onPress={() => setSections(HOST_SETTINGS_SECTIONS.map((s) => s.id))}
                style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
              >
                <Text style={{ color: colors.accent, fontSize: fontSm, fontWeight: "500" }}>
                  All
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={running}
                onPress={() => setSections([])}
                style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>None</Text>
              </Pressable>
            </View>
          </View>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {HOST_SETTINGS_SECTIONS.map((section) => {
              const active = sections.includes(section.id);
              return (
                <Pressable
                  key={section.id}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: active, disabled: running }}
                  disabled={running}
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
                    opacity: running ? 0.55 : pressed ? 0.8 : 1,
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

          {/* Plugin mirror options */}
          {pluginsSelected ? (
            <View
              style={{
                borderRadius: 10,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
                overflow: "hidden",
                marginTop: 2,
              }}
            >
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: uninstallExtraPlugins, disabled: running }}
                disabled={running}
                onPress={() => setUninstallExtraPlugins((v) => !v)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  opacity: running ? 0.55 : pressed ? 0.8 : 1,
                })}
              >
                <View
                  style={{
                    width: 18,
                    height: 18,
                    borderRadius: 5,
                    borderWidth: 2,
                    borderColor: uninstallExtraPlugins ? colors.accent : colors.foregroundMuted,
                    backgroundColor: uninstallExtraPlugins ? colors.accent : "transparent",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {uninstallExtraPlugins ? (
                    <Icon name="Check" size={12} color={colors.accentForeground} />
                  ) : null}
                </View>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                    Uninstall plugins absent from source host
                  </Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>
                    Exact plugin mirror: removes extra plugins on target hosts (Syncly is always
                    kept).
                  </Text>
                </View>
              </Pressable>

              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: overwriteLocalPlugins, disabled: running }}
                disabled={running}
                onPress={() => setOverwriteLocalPlugins((v) => !v)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                  opacity: running ? 0.55 : pressed ? 0.8 : 1,
                })}
              >
                <View
                  style={{
                    width: 18,
                    height: 18,
                    borderRadius: 5,
                    borderWidth: 2,
                    borderColor: overwriteLocalPlugins ? colors.accent : colors.foregroundMuted,
                    backgroundColor: overwriteLocalPlugins ? colors.accent : "transparent",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {overwriteLocalPlugins ? (
                    <Icon name="Check" size={12} color={colors.accentForeground} />
                  ) : null}
                </View>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                    Clone & update local folder plugins
                  </Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>
                    Clones local directory plugins onto targets (excluding node_modules & .git).
                    Paseo marketplace plugins are always installed from Paseo Plugins, never cloned
                    locally.
                  </Text>
                </View>
              </Pressable>
            </View>
          ) : null}

          {/* Scope & unsupported harness login note */}
          <View
            style={{
              padding: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              gap: 4,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>
              Sessions are never copied — only host settings, plugins, MCPs, skills, and auth
              credentials. Target listen/relay addresses, identity keys, and project paths stay
              intact (config.json is backed up automatically before pasting).
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>
              Supported harness logins: Claude, Codex, OpenCode, Pi, Antigravity, and Gem CLI.
              Manual login is still required for any other / unsupported harnesses.
            </Text>
          </View>
        </View>

        {/* Live progress */}
        {progressText ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              padding: 10,
              borderRadius: 8,
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={{ color: colors.foreground, fontSize: fontSm, flex: 1 }}>
              {progressText}
            </Text>
          </View>
        ) : null}

        {/* Per-host dry-run preview or final paste results */}
        {runOutput ? (
          <View
            style={{
              borderRadius: 10,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              padding: 12,
              gap: 8,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
              {runOutput.dryRun
                ? `Preview from ${runOutput.sourceHostname}`
                : `Paste complete from ${runOutput.sourceHostname}`}
            </Text>
            {runOutput.results.map((res) => (
              <View
                key={res.targetServerId}
                style={{
                  paddingTop: 6,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                  gap: 3,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                  {res.targetHostname} · {res.ok ? "OK" : "Completed with errors"}
                </Text>
                {res.pluginsInstalled.length > 0 ||
                res.pluginsUpdated.length > 0 ||
                res.pluginsUninstalled.length > 0 ? (() => {
                  const sourceKindById = new Map(
                    runOutput.sourcePlugins.map((p) => [p.id, p.sourceKind]),
                  );
                  const tagPlugin = (id: string) => {
                    const kind = sourceKindById.get(id);
                    if (kind === "registry") return `${id} (marketplace)`;
                    if (kind === "directory") return `${id} (local)`;
                    return id;
                  };
                  return (
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>
                      Plugins:{" "}
                      {[
                        res.pluginsInstalled.length > 0
                          ? `+${res.pluginsInstalled.length} install (${res.pluginsInstalled.map(tagPlugin).join(", ")})`
                          : null,
                        res.pluginsUpdated.length > 0
                          ? `~${res.pluginsUpdated.length} update (${res.pluginsUpdated.map(tagPlugin).join(", ")})`
                          : null,
                        res.pluginsUninstalled.length > 0
                          ? `-${res.pluginsUninstalled.length} uninstall (${res.pluginsUninstalled.join(", ")})`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Text>
                  );
                })() : null}
                {res.loginsApplied.length > 0 ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSm }}>
                    Logins {res.dryRun ? "to copy" : "copied"}: {res.loginsApplied.join(", ")}
                  </Text>
                ) : null}
                {res.missingClis.length > 0 ? (
                  <Text style={{ color: colors.statusWarning, fontSize: fontSm }}>
                    Missing CLIs on target: {res.missingClis.join(", ")}
                  </Text>
                ) : null}
                {res.pluginsFailed.map((f) => (
                  <Text key={f.id} style={{ color: colors.statusDanger, fontSize: fontSm }}>
                    Failed plugin {f.id}: {f.error}
                  </Text>
                ))}
                {res.warnings.map((w, i) => (
                  <Text key={i} style={{ color: colors.statusWarning, fontSize: fontSm }}>
                    Note: {w}
                  </Text>
                ))}
              </View>
            ))}
            {runOutput.errors.map((e) => (
              <Text key={e.serverId} style={{ color: colors.statusDanger, fontSize: fontSm }}>
                {e.hostname}: {e.error}
              </Text>
            ))}
          </View>
        ) : null}

        {error ? (
          <Text style={{ color: colors.statusDanger, fontSize: fontSm }}>{error}</Text>
        ) : null}

        {/* Footer actions */}
        <View
          style={{
            flexDirection: "row",
            justifyContent: "flex-end",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 10,
            paddingTop: 4,
          }}
        >
          <Pressable
            accessibilityRole="button"
            disabled={running}
            onPress={() => onOpenChange(false)}
            style={({ pressed }) => ({
              paddingHorizontal: 14,
              paddingVertical: 9,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              opacity: running ? 0.5 : pressed ? 0.75 : 1,
            })}
          >
            <Text style={{ color: colors.foreground, fontSize: fontBase, fontWeight: "500" }}>
              {runOutput && !runOutput.dryRun ? "Done" : "Cancel"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={!canSubmit}
            onPress={() => void executeCopy(true)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 12,
              paddingVertical: 9,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              opacity: !canSubmit ? 0.45 : pressed ? 0.8 : 1,
            })}
          >
            <Icon name="Eye" size={14} color={colors.foreground} />
            <Text style={{ color: colors.foreground, fontSize: fontBase, fontWeight: "500" }}>
              Preview
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={!canSubmit}
            onPress={() => void executeCopy(false)}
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
            {running ? (
              <ActivityIndicator size="small" color={colors.accentForeground} />
            ) : (
              <Icon name="Copy" size={14} color={colors.accentForeground} />
            )}
            <Text style={{ color: colors.accentForeground, fontSize: fontBase, fontWeight: "600" }}>
              {running
                ? "Copying…"
                : validSelectedTargets.length === 0
                  ? "Copy to hosts"
                  : `Copy to ${validSelectedTargets.length} host${validSelectedTargets.length === 1 ? "" : "s"}`}
            </Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
