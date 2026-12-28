# Syncly

Real-time two-way sync for session inputs, attachments, and plugin settings across your [Paseo](https://paseo.sh) host and connected devices (Desktop, Web, Android, and iOS), plus one-click manual copy & paste for Paseo device preferences and full multi-host setups.

![Syncly Hero](assets/hero.png)

## Features

- **Live 2-way session inputs & attachments (including New Agent tabs & Attachly):** Type a prompt on desktop, attach a screenshot or photo on your phone, or add custom Attachly quotes and file chips — both devices stay identical in real time. Opening a brand-new New Agent draft tab on another device hydrates existing text and attachments immediately, hidden desktop tabs re-sync edits and clears on reveal, and sending a message on any device clears the composer everywhere automatically.
- **Three independent live-sync toggles & simple reconnect model:** Independently toggle **Session inputs (text & attachments)**, **Host-scoped plugin settings** (`~/.paseo/plugin-settings/`), and **Device-scoped plugin settings** (such as Sidebarly). Connected devices act as equal live peers; any remote device that reconnects after being offline aligns directly with the host daemon's current state without conflict-role setup.
- **Manual 1 → Many Device Settings Copy & Paste:** Pick one source device and one or more target devices to copy Paseo's **This device** settings (**General**, **Appearance**, **Sidebar**, **Chat & panes**, **Shortcuts**, **Notifications**, and optional **Hosts safe merge**). Online targets apply live immediately; offline targets apply automatically when they reconnect. Per-device layout sizes and localhost-only desktop host entries are preserved safely.
- **Manual 1 → Many Host Settings Copy & Paste & Exact Plugin Mirror:** Clone a host's complete non-session setup onto one or more connected hosts that also have Syncly installed — relayed directly through your Paseo app over LAN, Tailscale, SSH, or Paseo Relay with a dry-run preview and automatic `config.json` backup before applying:
  - **Paseo host settings & terminal profiles** with automatic home-directory tokenization (`__SYNCLY_HOME__`) and preservation of target identity, server ID, keypair, listen/relay config, and project paths.
  - **Exact plugin mirroring:** Installs missing registry, git, npm, and bundled local directory plugins, copies non-session plugin settings and enabled/required flags, and optionally uninstalls extra plugins absent on the source host (always keeping `syncly` protected).
  - **MCP servers & shared skills:** Copies MCPsly, SKILLsly, Paseo MCP/skill config, and per-harness MCP and skill directories.
  - **Harness logins (zero chat sessions copied):** Copies credentials for **Claude**, **Codex**, **OpenCode**, **Pi**, **Antigravity**, and **Gem CLI** (including macOS Keychain ↔ Linux `~/.claude/.credentials.json` conversion). Never copies sessions, and clearly notes that manual login is still required for unsupported harnesses.
- **Quick access everywhere:** Open Syncly directly from the **Sidebar**, **Settings > Plugins > Syncly**, or the **Command Center** (`Cmd+K` / `Ctrl+K`).

![Live Session Inputs & Attachments](assets/live-inputs.png)

![Three Independent Live Sync Toggles](assets/settings-toggles.png)

![Manual Device Settings Copy & Paste](assets/device-copy.png)

![One-Click Host Cloning & Exact Plugin Mirror](assets/host-copy.png)

## Supported Harness Logins (Host Copy & Paste)

Host copy and paste transfers configuration and logins only — **chat sessions are never copied**. Harnesses outside this list remain untouched and still require manual login on target hosts.

| Harness | Credentials Transferred | Cross-OS Notes |
| --- | --- | --- |
| **Claude** | macOS Keychain (`Claude Code-credentials`) / `~/.claude/.credentials.json` + auth fields from `~/.claude.json` | Automatically converts between macOS Keychain and Linux `.credentials.json` |
| **Codex** | `~/.codex/auth.json`, `~/.codex/.env`, `~/.codex/config.toml` | Home paths tokenized and remapped |
| **OpenCode** | `~/.local/share/opencode/auth.json`, `~/.config/opencode/opencode.json` | Home paths tokenized and remapped |
| **Pi** | `~/.pi/agent/auth.json`, `~/.pi/agent/models.json`, `~/.pi/agent/settings.json` | Home paths tokenized and remapped |
| **Antigravity** | `~/.gemini/antigravity-cli` OAuth tokens, credential scope, and `antigravitly` account tokens | Automatically maps macOS `Library/Application Support` ↔ Linux `.config` |
| **Gem CLI** (`antigravitly`) | `$PASEO_HOME/plugin-data/antigravitly` gateway and account session cookies | Home paths tokenized and remapped |

## Requirements

- Paseo `>=0.22.4` (daemon & app)
- No cloud servers or external accounts — all live sync and host transfers stay strictly between your own Paseo hosts and connected apps

## Installation

Install from the Paseo plugin marketplace:

```bash
paseo plugin add iolmoapp/syncly
```

Or directly from GitHub:

```bash
paseo plugin add git:iolmoapp/syncly
```

## License

MIT
