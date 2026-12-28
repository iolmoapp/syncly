Syncly provides real-time two-way sync for unsent session inputs (text and attachments), host-scoped plugin settings, and device-scoped plugin settings across your Paseo host and connected devices on Desktop, Web, Android, and iOS. It also adds one-to-many manual copy and paste for Paseo device preferences and for full host setups across multiple connected hosts that run Syncly.

Instead of manually retyping drafts between desktop and mobile or reconfiguring every new machine by hand, Syncly runs a local sync hub inside your Paseo host daemon and a cross-platform controller inside each connected Paseo app with zero third-party servers.

## Live session inputs and attachments

When enabled, Syncly keeps unsent composer drafts synchronized two-way in real time between your host and every connected device.

- Works on both existing agent tabs and brand-new New Agent draft tabs: opening a draft tab for the first time on another device hydrates existing text and attachments immediately, and edits flow back in both directions.
- Syncs plain text, uploaded images, workspace files and folders, quoted text attachments, and custom plugin attachments (including Attachly attachments) verbatim.
- Prevents stale overwrites with per-key optimistic concurrency checks and preserves drafts across mobile photo pickers and hidden desktop panels, automatically re-syncing edits and clears the moment a backgrounded tab becomes visible again.
- Automatically clears the unsent composer draft across all connected devices as soon as a message is sent on any device (using both client send detection and daemon `agent.turn.before` / `agent.create.after` hooks).

## Live plugin settings and reconnect model

Syncly exposes three independent host-scoped live-sync toggles in its settings screen:

- **Session inputs (text & attachments)**: live two-way sync for composer drafts and attachments.
- **Host-scoped plugin settings**: watches `$PASEO_HOME/plugin-settings/` on the host daemon and refreshes connected devices live whenever a host plugin setting changes.
- **Device-scoped plugin settings**: syncs `@paseo:plugin-device-settings:<plugin>/<id>` entries two-way in real time between the host client and connected remote devices.

Connected devices act as equal live peers while online. Because remote devices can only connect when the host daemon is online, any remote device that reconnects after being offline aligns directly with the host daemon's current state without requiring conflict-role configuration. Manual **Pull from host** and **Push to all devices** actions remain available at any time.

## Manual device settings copy and paste

Open **Copy & paste device settings** from Syncly's screen or Command Center to pick one source device and one or more target devices, then copy any combination of Paseo's "This device" preference groups:

- **General**, **Appearance**, **Sidebar**, **Chat & panes**, **Shortcuts**, **Notifications**, and **Hosts (safe merge)**.
- Online target devices apply changes immediately and refresh live; offline targets receive their queued copy automatically upon reconnecting.
- Safe Hosts merge preserves existing target relay connections and skips localhost-only desktop entries. Per-device layout measurements (such as sidebar widths and pane proportions) and desktop-only daemon flags remain local.

## Manual host settings copy and paste

Open **Copy & paste host settings** to clone one connected host's setup onto one or more other connected hosts that also have Syncly installed. Your Paseo app relays the bundle directly between connected hosts over your existing connections (LAN, Tailscale, SSH, or Paseo Relay) and shows a dry-run preview before applying changes.

Selectable sections:

- **Paseo host settings**: portable daemon settings, provider defaults, agent profiles, tools, prompts, voice, usage, and workspace defaults. Target host identity, server ID, keypair, listen/relay addresses, and project paths are preserved, and an automatic backup of `config.json` is written before editing.
- **Terminal profiles**: custom terminal commands and launch arguments with automatic home-directory tokenization and target remapping.
- **Installed plugins & settings**: mirrors registry, git, npm, and local directory plugins (bundling local source folders as gzipped archives with `node_modules` and `.git` excluded), mirrors enabled and required flags, copies non-session plugin settings, and optionally uninstalls extra plugins absent on the source host (while keeping `syncly` itself installed).
- **MCP servers**: copies MCPsly state and settings, Paseo MCP server configuration, and per-harness MCP entries (Claude, Codex, OpenCode, and Antigravitly) without session-level overrides.
- **Skills**: copies SKILLsly defaults, Paseo skill selections, and shared skill folders across `.agents`, `.claude`, `.codex`, `.config/opencode`, `.pi/agent`, and Antigravitly.
- **Harness logins**: copies local auth credentials for **Claude** (macOS Keychain `Claude Code-credentials` or `~/.claude/.credentials.json` plus auth fields from `~/.claude.json`), **Codex** (`~/.codex/auth.json`, `.env`, `config.toml`), **OpenCode** (`~/.local/share/opencode/auth.json`, `~/.config/opencode/opencode.json`), **Pi** (`~/.pi/agent/auth.json`, `models.json`, `settings.json`), **Antigravity** (`~/.gemini/antigravity-cli` OAuth tokens, credential scope, and multi-account `antigravitly` credentials), and **Gem CLI** (`antigravitly` gateway and account session cookies).

Host copy and paste never copies chat sessions, conversation histories, or workspace repositories. Manual login is still required on target hosts for any harness not listed above. After applying changes, Syncly invokes `paseo reload` so configuration updates take effect without restarting running daemons.

## Setup

No accounts, API tokens, or external cloud services are required. Requires Paseo 0.22.4 or later on the daemon and app.

- Access Syncly from the **Syncly** sidebar item, **Settings > Plugins > Syncly**, or the Command Center (`Syncly: Open settings`, `Syncly: Copy & paste device settings`, and `Syncly: Copy & paste host settings`).
- For host-to-host copy and paste, install Syncly on each source and target host and connect your Paseo app to those hosts.
- When copying harness logins across operating systems (such as macOS to Linux), Syncly converts Claude credentials between macOS Keychain and `~/.claude/.credentials.json` and remaps home-directory paths automatically.

## Capabilities, data, permissions, and limits

- **Permissions**: all Syncly RPCs and subscriptions require `daemon.manage` (Owner-only). Collaborator accounts cannot read or modify synced drafts, device preferences, or host bundles.
- **Local storage**: Syncly stores its sync state, device snapshots, queued device transfers, draft snapshots, and temporary image attachment blobs locally on the host daemon under `$PASEO_HOME/plugin-data/syncly/`. No data is sent to third-party servers.
- **Data read during live sync**: watches `$PASEO_HOME/plugin-settings/` on the host daemon; reads and updates browser `localStorage` or mobile `AsyncStorage` keys prefixed with `@paseo:plugin-device-settings:` (and Paseo device preference keys strictly during a manual device copy); observes composer input and attachment state via Paseo's shared `react/jsx-runtime` and TanStack Query cache.
- **Data read and written during manual host copy**: strictly when explicitly initiated by the owner, reads selected sections from `$PASEO_HOME/config.json`, `$PASEO_HOME/plugin-settings/`, non-session `$PASEO_HOME/plugin-data/` configs, local plugin source folders, MCP and skill directories, and credential files for the six supported harnesses (using macOS `security` CLI for Claude Keychain entries on macOS). Transfers run over your authenticated Paseo client-to-host connections. On target hosts, Syncly runs local `paseo plugin install`, `paseo plugin remove`, and `paseo reload` commands and writes backups before modifying `config.json`.
- **Limits**: composer input capture, live query cache invalidation, and multi-host relay dispatch rely on Paseo's internal `react/jsx-runtime` props and client store helpers. If a future Paseo release changes those internals, Syncly degrades gracefully without breaking Paseo's built-in composer or settings. Host copy and paste excludes session data and skips provider CLIs that are not installed on the target host (reporting missing CLIs in the transfer summary).
