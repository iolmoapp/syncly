import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import {
  exportHostPluginArchiveRpc,
  hostPluginDescriptorSchema,
  importHostBundleRpc,
  uploadHostPluginArchiveRpc,
} from "../shared/contracts.ts";
import { HOST_SETTINGS_SECTION_IDS, isSafeId } from "../shared/host-settings.ts";
import {
  type ExecRunner,
  type HostTransferEnv,
  exportHostBundle,
  exportLocalPluginArchive,
  getHostSummary,
  importHostBundle,
  stageUploadedPluginArchive,
} from "./host-transfer.ts";

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function makeFakePaseoExec(
  pluginsByHome: Map<string, Array<Record<string, unknown>>>,
  keychainStore: Map<string, string>,
  recordedCommands: Array<{ file: string; args: string[] }>,
): ExecRunner {
  return async (file, args) => {
    recordedCommands.push({ file: path.basename(file), args });
    const base = path.basename(file);

    if (base === "security") {
      if (args[0] === "find-generic-password") {
        const sIdx = args.indexOf("-s");
        const service = sIdx >= 0 ? args[sIdx + 1] ?? "" : "";
        const val = keychainStore.get(service);
        if (!val) return { stdout: "", stderr: "could not be found", exitCode: 44 };
        return { stdout: args.includes("-w") ? val : `svce="${service}"`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "add-generic-password") {
        const sIdx = args.indexOf("-s");
        const wIdx = args.indexOf("-w");
        if (sIdx >= 0 && wIdx >= 0) {
          keychainStore.set(args[sIdx + 1]!, args[wIdx + 1]!);
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }
    }

    if (base === "paseo") {
      const homeIdx = args.indexOf("--home");
      const home = homeIdx >= 0 ? args[homeIdx + 1]! : "";
      const list = pluginsByHome.get(home) ?? [];

      if (args[0] === "plugin" && args[1] === "ls") {
        return { stdout: JSON.stringify(list), stderr: "", exitCode: 0 };
      }
      if (args[0] === "plugin" && args[1] === "install") {
        const source = args[2]!;
        const idIdx = args.indexOf("--id");
        const id = idIdx >= 0 ? args[idIdx + 1]! : path.basename(source);
        const filtered = list.filter((p) => p.id !== id);
        filtered.push({
          id,
          path: source,
          enabled: true,
          required: false,
          installation: {
            identity: source.includes("/") && !source.startsWith("/")
              ? { kind: "git", registry: { id: source } }
              : { kind: "directory", path: source },
          },
        });
        pluginsByHome.set(home, filtered);
        return { stdout: JSON.stringify({ id }), stderr: "", exitCode: 0 };
      }
      if (args[0] === "plugin" && args[1] === "remove") {
        const id = args[2]!;
        pluginsByHome.set(
          home,
          list.filter((p) => p.id !== id),
        );
        return { stdout: "{}", stderr: "", exitCode: 0 };
      }
      if (args[0] === "plugin" && (args[1] === "disable" || args[1] === "enable")) {
        const id = args[2]!;
        for (const p of list) {
          if (p.id === id) p.enabled = args[1] === "enable";
        }
        return { stdout: "{}", stderr: "", exitCode: 0 };
      }
      if (args[0] === "plugin" && (args[1] === "require" || args[1] === "unrequire")) {
        const id = args[2]!;
        for (const p of list) {
          if (p.id === id) p.required = args[1] === "require";
        }
        return { stdout: "{}", stderr: "", exitCode: 0 };
      }
      if (args[0] === "plugin" && args[1] === "reload") {
        return { stdout: "{}", stderr: "", exitCode: 0 };
      }
      if (args[0] === "reload") {
        return { stdout: JSON.stringify({ ok: true }), stderr: "", exitCode: 0 };
      }
    }

    if (base === "npm") {
      return { stdout: "added 1 package", stderr: "", exitCode: 0 };
    }

    return { stdout: "", stderr: `unsupported ${base}`, exitCode: 1 };
  };
}

test("host-transfer: macOS source -> Linux target copies all 6 logins, MCPs, skills, profiles, mirrors plugins (with uninstall), excludes sessions, preserves target identity", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syncly-host-transfer-"));
  try {
    const srcHome = path.join(root, "Users", "alice");
    const srcPaseo = path.join(srcHome, ".paseo");
    const dstHome = path.join(root, "home", "bob");
    const dstPaseo = path.join(dstHome, ".paseo");
    const srcLocalPluginDir = path.join(srcHome, "paseo-plugins", "attachly");

    // Source local plugin (with node_modules & .git that MUST be excluded from archive)
    writeFile(
      path.join(srcLocalPluginDir, "paseo-plugin.json"),
      JSON.stringify({ id: "attachly", requirements: { paseo: ">=0.22.0" } }),
    );
    writeFile(path.join(srcLocalPluginDir, "index.client.tsx"), "export default () => () => {};");
    writeFile(path.join(srcLocalPluginDir, "node_modules", "big", "index.js"), "skip-me");
    writeFile(path.join(srcLocalPluginDir, ".git", "HEAD"), "ref: refs/heads/main");

    // Source Paseo config.json
    writeFile(
      path.join(srcPaseo, "config.json"),
      JSON.stringify(
        {
          version: 1,
          daemon: {
            listen: "127.0.0.1:6767",
            relay: { enabled: true, endpoint: "wss://src-relay" },
            cors: { allowedOrigins: ["http://src"] },
            appendSystemPrompt: `Use scripts in ${srcHome}/scripts`,
            terminalProfiles: [
              { id: "p1", name: "Claude", command: `${srcHome}/.local/bin/claude`, args: ["{{{prompt}}}"] },
            ],
            mcp: { injectIntoAgents: true },
            browserTools: { enabled: true },
          },
          agents: {
            providers: { claude: { enabled: true }, codex: { enabled: true } },
            skills: { selection: { mode: "all" } },
          },
          features: { voiceMode: { enabled: true } },
          pluginsEnabled: true,
        },
        null,
        2,
      ),
    );

    // Source plugin settings & plugin-data (including sessions that MUST be stripped)
    writeFile(
      path.join(srcPaseo, "plugin-settings", "vividly", "display.json"),
      JSON.stringify({ version: 1, values: { compact: true } }),
    );
    writeFile(
      path.join(srcPaseo, "plugin-data", "mcpsly", "state.json"),
      JSON.stringify({
        version: 1,
        defaults: { mymcp: { command: `${srcHome}/bin/mymcp` } },
        sessions: { secret_session_1: { enabled: true } },
      }),
    );
    writeFile(
      path.join(srcPaseo, "plugin-data", "skillsly", "state.json"),
      JSON.stringify({
        version: 1,
        defaults: { "my-skill": true },
        sessions: { secret_session_2: { "my-skill": false } },
      }),
    );
    writeFile(path.join(srcHome, ".agents", "skills", "my-skill", "SKILL.md"), "# My Skill\n");

    // All 6 supported harness logins (+ sessions/DBs that MUST NOT copy!)
    // 1. Claude (macOS Keychain + ~/.claude.json with projects that MUST NOT copy)
    const keychain = new Map<string, string>([
      ["Claude Code-credentials", JSON.stringify({ claudeAiOauth: { accessToken: "tok_claude" } })],
    ]);
    writeFile(
      path.join(srcHome, ".claude.json"),
      JSON.stringify({
        oauthAccount: { emailAddress: "alice@example.com" },
        hasCompletedOnboarding: true,
        mcpServers: { localTool: { command: `${srcHome}/bin/tool` } },
        projects: { "/Users/alice/secret-proj": { history: ["private"] } },
      }),
    );
    // 2. Codex
    writeFile(path.join(srcHome, ".codex", "auth.json"), JSON.stringify({ tokens: { access: "tok_codex" } }));
    writeFile(path.join(srcHome, ".codex", ".env"), `CODEX_HOME=${srcHome}/.codex\n`);
    writeFile(
      path.join(srcHome, ".codex", "antigravitly-models.json"),
      JSON.stringify({ models: [{ slug: "gemini-2.5-pro" }] }),
    );
    writeFile(
      path.join(srcHome, ".codex", "config.toml"),
      `model = "gpt-5"\nmodel_catalog_json = "${srcHome}/.codex/antigravitly-models.json"\n\n# mcpsly:start\n[mcp_servers.demo]\ncommand = "${srcHome}/bin/demo"\n# mcpsly:end\n`,
    );
    // 3. OpenCode (+ opencode.db that MUST NOT copy)
    writeFile(path.join(srcHome, ".local", "share", "opencode", "auth.json"), JSON.stringify({ k: "tok_oc" }));
    writeFile(path.join(srcHome, ".local", "share", "opencode", "opencode.db"), "HUGE_SQLITE_SESSIONS");
    writeFile(
      path.join(srcHome, ".config", "opencode", "opencode.json"),
      JSON.stringify({ mcp: { srv: { command: [`${srcHome}/bin/oc-mcp`] } } }),
    );
    // 4. Pi
    writeFile(path.join(srcHome, ".pi", "agent", "auth.json"), JSON.stringify({ xai: { key: "tok_pi" } }));
    writeFile(path.join(srcHome, ".pi", "agent", "models.json"), JSON.stringify({ models: [] }));
    // 5. Antigravity + 6. Gem CLI (via antigravitly, with brain/conversations/gateway.log that MUST NOT copy)
    writeFile(path.join(srcHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "tok_agy_sys");
    writeFile(
      path.join(srcHome, "Library", "Application Support", "antigravity", "credential-user-scope"),
      "scope_data",
    );
    writeFile(
      path.join(srcPaseo, "plugin-data", "antigravitly", "settings.json"),
      JSON.stringify({ gemBinaryPath: `${srcHome}/.local/bin/gem`, defaultAccountId: "acc1" }),
    );
    writeFile(
      path.join(srcPaseo, "plugin-data", "antigravitly", "accounts", "acc1", "account.json"),
      JSON.stringify({ id: "acc1", sessionDir: `${srcPaseo}/plugin-data/antigravitly/accounts/acc1/session-abc` }),
    );
    writeFile(
      path.join(
        srcPaseo,
        "plugin-data",
        "antigravitly",
        "accounts",
        "acc1",
        "agy-home",
        ".gemini",
        "antigravity-cli",
        "antigravity-oauth-token",
      ),
      "tok_agy_acc1",
    );
    writeFile(
      path.join(
        srcPaseo,
        "plugin-data",
        "antigravitly",
        "accounts",
        "acc1",
        "agy-home",
        ".gemini",
        "antigravity-cli",
        "conversations",
        "chat1.pb",
      ),
      "MUST_NOT_COPY",
    );
    writeFile(
      path.join(srcPaseo, "plugin-data", "antigravitly", "accounts", "acc1", "session-abc", "cookie.txt"),
      "__Secure-1PSID=fake_gem_cookie",
    );
    writeFile(
      path.join(srcPaseo, "plugin-data", "antigravitly", "gateway", "api-key"),
      "gem_gw_key",
    );
    writeFile(
      path.join(srcPaseo, "plugin-data", "antigravitly", "gateway", "gateway.log"),
      "MUST_NOT_COPY_LOG",
    );

    // Target existing config.json + extra plugin to be uninstalled
    writeFile(
      path.join(dstPaseo, "config.json"),
      JSON.stringify(
        {
          version: 1,
          daemon: {
            listen: "0.0.0.0:7777",
            relay: { enabled: true, endpoint: "wss://target-relay-keep-me" },
            cors: { allowedOrigins: ["http://target-keep"] },
          },
          projects: [{ id: "proj_target", path: "/home/bob/work" }],
        },
        null,
        2,
      ),
    );
    writeFile(path.join(dstHome, ".codex", "config.toml"), `model = "local-model"\n`);

    const pluginsByHome = new Map<string, Array<Record<string, unknown>>>([
      [
        srcPaseo,
        [
          {
            id: "cleanly",
            enabled: true,
            required: false,
            installation: { identity: { kind: "git", registry: { id: "iolmoapp/cleanly" } } },
          },
          {
            id: "attachly",
            enabled: true,
            required: false,
            path: srcLocalPluginDir,
            installation: { identity: { kind: "directory", path: srcLocalPluginDir } },
          },
          {
            id: "host-monitor",
            enabled: false,
            required: false,
            installation: { identity: { kind: "git", registry: { id: "a31521424/host-monitor" } } },
          },
          {
            id: "syncly",
            enabled: true,
            required: false,
            path: "/Users/alice/paseo-plugins/syncly",
            installation: { identity: { kind: "directory", path: "/Users/alice/paseo-plugins/syncly" } },
          },
        ],
      ],
      [
        dstPaseo,
        [
          {
            id: "stale-plugin",
            enabled: true,
            required: false,
            installation: { identity: { kind: "git", registry: { id: "someone/stale-plugin" } } },
          },
          {
            id: "syncly",
            enabled: true,
            required: false,
            path: "/home/bob/paseo-plugins/syncly",
            installation: { identity: { kind: "directory", path: "/home/bob/paseo-plugins/syncly" } },
          },
        ],
      ],
    ]);

    const recorded: Array<{ file: string; args: string[] }> = [];
    const exec = makeFakePaseoExec(pluginsByHome, keychain, recorded);

    const srcEnv: HostTransferEnv = {
      serverId: "srv_src",
      hostname: "MacBook-Alice",
      platform: "darwin",
      arch: "arm64",
      homeDir: srcHome,
      paseoHome: srcPaseo,
      exec,
    };
    const dstEnv: HostTransferEnv = {
      serverId: "srv_dst",
      hostname: "linux-vps-bob",
      platform: "linux",
      arch: "x64",
      homeDir: dstHome,
      paseoHome: dstPaseo,
      exec,
    };

    // 1. Summary detects all 6 logins and plugin/skill/MCP counts
    const summary = await getHostSummary(srcEnv);
    assert.deepEqual(summary.detectedLogins, [
      "Claude",
      "Codex",
      "OpenCode",
      "Pi",
      "Antigravity",
      "Gem CLI",
    ]);
    assert.equal(summary.pluginCount, 4);
    assert.equal(summary.localPluginCount, 1);
    assert.equal(summary.terminalProfileCount, 1);
    assert.equal(summary.skillCount, 1);

    // 2. Export bundle + local plugin archive
    const exported = await exportHostBundle(srcEnv, {
      sections: [...HOST_SETTINGS_SECTION_IDS],
      includeLocalPluginArchives: true,
    });
    assert.deepEqual(exported.localPluginIdsToTransfer, ["attachly"]);
    assert.deepEqual(exported.bundle.detectedLogins, [
      "Claude",
      "Codex",
      "OpenCode",
      "Pi",
      "Antigravity",
      "Gem CLI",
    ]);

    // 3. Dry run modifies zero target files and predicts exact installs & uninstalls
    const dryRes = await importHostBundle(dstEnv, {
      transferId: "dry1",
      bundle: exported.bundle,
      uninstallExtraPlugins: true,
      overwriteLocalPlugins: true,
      dryRun: true,
    });
    assert.equal(dryRes.dryRun, true);
    assert.deepEqual(dryRes.pluginsInstalled.sort(), ["attachly", "cleanly", "host-monitor"]);
    assert.deepEqual(dryRes.pluginsUninstalled, ["stale-plugin"]);
    assert.equal(fs.existsSync(path.join(dstHome, ".claude", ".credentials.json")), false);

    // 4. Transfer local plugin archive -> stage on target -> real import
    const arch = await exportLocalPluginArchive(srcEnv, "attachly");
    assert.equal(arch.found, true);
    assert.ok(arch.gzipBase64);
    const staged = stageUploadedPluginArchive(dstEnv, {
      transferId: "real1",
      pluginId: "attachly",
      gzipBase64: arch.gzipBase64!,
    });
    assert.equal(staged.ok, true);
    // node_modules and .git must NOT be in the archive
    assert.equal(fs.existsSync(path.join(staged.stagedDir, "node_modules")), false);
    assert.equal(fs.existsSync(path.join(staged.stagedDir, ".git")), false);

    const res = await importHostBundle(dstEnv, {
      transferId: "real1",
      bundle: exported.bundle,
      uninstallExtraPlugins: true,
      overwriteLocalPlugins: true,
      dryRun: false,
    });

    assert.equal(res.ok, true);
    assert.ok(res.backupPath && fs.existsSync(res.backupPath));
    assert.deepEqual(res.pluginsInstalled.sort(), ["attachly", "cleanly", "host-monitor"]);
    assert.deepEqual(res.pluginsUninstalled, ["stale-plugin"]);
    assert.deepEqual(res.loginsApplied, [
      "Claude",
      "Codex",
      "OpenCode",
      "Pi",
      "Antigravity",
      "Gem CLI",
    ]);

    // Verify target plugin list mirrored source AND kept syncly!
    const dstPlugins = pluginsByHome.get(dstPaseo) ?? [];
    assert.deepEqual(
      dstPlugins.map((p) => p.id).sort(),
      ["attachly", "cleanly", "host-monitor", "syncly"],
    );
    assert.equal(dstPlugins.find((p) => p.id === "host-monitor")?.enabled, false);

    // Verify target host-identity keys preserved & paths remapped to /home/bob
    const dstCfg = JSON.parse(fs.readFileSync(path.join(dstPaseo, "config.json"), "utf8"));
    assert.equal(dstCfg.daemon.listen, "0.0.0.0:7777");
    assert.equal(dstCfg.daemon.relay.endpoint, "wss://target-relay-keep-me");
    assert.deepEqual(dstCfg.projects, [{ id: "proj_target", path: "/home/bob/work" }]);
    assert.equal(dstCfg.daemon.appendSystemPrompt, `Use scripts in ${dstHome}/scripts`);
    assert.equal(dstCfg.daemon.terminalProfiles[0].command, `${dstHome}/.local/bin/claude`);

    // Verify Claude Keychain -> Linux .credentials.json + NO projects leaked into ~/.claude.json
    assert.ok(
      fs.readFileSync(path.join(dstHome, ".claude", ".credentials.json"), "utf8").includes("tok_claude"),
    );
    // Verify Codex antigravitly-models.json copied alongside config.toml
    assert.ok(
      fs
        .readFileSync(path.join(dstHome, ".codex", "antigravitly-models.json"), "utf8")
        .includes("gemini-2.5-pro"),
    );
    assert.ok(
      fs
        .readFileSync(path.join(dstHome, ".codex", "config.toml"), "utf8")
        .includes(`${dstHome}/.codex/antigravitly-models.json`),
    );
    const dstClaudeJson = JSON.parse(fs.readFileSync(path.join(dstHome, ".claude.json"), "utf8"));
    assert.equal(dstClaudeJson.oauthAccount.emailAddress, "alice@example.com");
    assert.equal(dstClaudeJson.mcpServers.localTool.command, `${dstHome}/bin/tool`);
    assert.equal(dstClaudeJson.projects, undefined);

    // Verify mcpsly & skillsly had sessions stripped and paths remapped
    const dstMcpsly = JSON.parse(
      fs.readFileSync(path.join(dstPaseo, "plugin-data", "mcpsly", "state.json"), "utf8"),
    );
    assert.equal(dstMcpsly.defaults.mymcp.command, `${dstHome}/bin/mymcp`);
    assert.deepEqual(dstMcpsly.sessions, {});
    const dstSkillsly = JSON.parse(
      fs.readFileSync(path.join(dstPaseo, "plugin-data", "skillsly", "state.json"), "utf8"),
    );
    assert.deepEqual(dstSkillsly.sessions, {});
    assert.ok(fs.existsSync(path.join(dstHome, ".agents", "skills", "my-skill", "SKILL.md")));

    // Verify OpenCode auth copied WITHOUT opencode.db
    assert.ok(fs.existsSync(path.join(dstHome, ".local", "share", "opencode", "auth.json")));
    assert.equal(fs.existsSync(path.join(dstHome, ".local", "share", "opencode", "opencode.db")), false);

    // Verify Antigravity cross-OS credential-user-scope + Gem CLI cookies copied WITHOUT conversations or gateway.log
    assert.equal(
      fs.readFileSync(path.join(dstHome, ".config", "antigravity", "credential-user-scope"), "utf8"),
      "scope_data",
    );
    assert.equal(
      fs.readFileSync(
        path.join(dstPaseo, "plugin-data", "antigravitly", "accounts", "acc1", "session-abc", "cookie.txt"),
        "utf8",
      ),
      "__Secure-1PSID=fake_gem_cookie",
    );
    assert.equal(
      fs.existsSync(
        path.join(
          dstPaseo,
          "plugin-data",
          "antigravitly",
          "accounts",
          "acc1",
          "agy-home",
          ".gemini",
          "antigravity-cli",
          "conversations",
        ),
      ),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(dstPaseo, "plugin-data", "antigravitly", "gateway", "gateway.log")),
      false,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("host-transfer: rejects dot segments and traversal IDs across RPC schemas, staging, import, and cleanup", async () => {
  const maliciousIds = [".", "..", "...", ".hidden", "foo.", "a..b", "../escape", "a/b", "a\\b", ""];

  for (const badId of maliciousIds) {
    assert.equal(isSafeId(badId), false, `isSafeId should reject ${JSON.stringify(badId)}`);
    assert.equal(exportHostPluginArchiveRpc.input.safeParse({ pluginId: badId }).success, false);
    assert.equal(
      uploadHostPluginArchiveRpc.input.safeParse({
        transferId: badId,
        pluginId: "valid-plugin",
        gzipBase64: "e30=",
      }).success,
      false,
    );
    assert.equal(
      uploadHostPluginArchiveRpc.input.safeParse({
        transferId: "valid_transfer",
        pluginId: badId,
        gzipBase64: "e30=",
      }).success,
      false,
    );
    assert.equal(
      hostPluginDescriptorSchema.safeParse({
        id: badId,
        enabled: true,
        required: false,
        sourceKind: "directory",
        installSpec: "/tmp/p",
      }).success,
      false,
    );
    assert.equal(
      importHostBundleRpc.input.safeParse({
        transferId: badId,
        bundle: {
          schemaVersion: 1,
          exportedAt: Date.now(),
          sourceServerId: "srv",
          sourceHostname: "host",
          sourcePlatform: "darwin",
          sections: ["plugins"],
          detectedLogins: [],
          warnings: [],
        },
      }).success,
      false,
    );
  }

  for (const goodId of ["hostcopy_m1_abc", "attachly", "my-plugin_1.0", "a"]) {
    assert.equal(isSafeId(goodId), true, `isSafeId should accept ${JSON.stringify(goodId)}`);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syncly-host-transfer-sec-"));
  const homeDir = path.join(root, "home");
  const paseoHome = path.join(homeDir, ".paseo");
  const synclyDataDir = path.join(paseoHome, "plugin-data", "syncly");
  const stagingBase = path.join(synclyDataDir, "staging");
  const syncedPluginsBase = path.join(synclyDataDir, "synced-plugins");
  const synclySentinel = path.join(synclyDataDir, "state.json");
  const stagingSentinel = path.join(stagingBase, "other-transfer", "keep.txt");
  const syncedSentinel = path.join(syncedPluginsBase, "keep-plugin", "index.js");

  writeFile(synclySentinel, '{"keep":true}');
  writeFile(stagingSentinel, "do-not-delete");
  writeFile(syncedSentinel, "export default 1;");

  const env: HostTransferEnv = {
    serverId: "srv_sec",
    hostname: "sec-host",
    platform: "linux",
    arch: "x64",
    homeDir,
    paseoHome,
    exec: async () => ({ stdout: "[]", stderr: "", exitCode: 0 }),
  };

  const validGz = zlib
    .gzipSync(Buffer.from(JSON.stringify({ pluginId: "ok", files: [] }), "utf8"))
    .toString("base64");

  try {
    for (const badId of [".", "..", "a..b", "../x"]) {
      assert.throws(() =>
        stageUploadedPluginArchive(env, {
          transferId: badId,
          pluginId: "ok",
          gzipBase64: validGz,
        }),
      );
      assert.throws(() =>
        stageUploadedPluginArchive(env, {
          transferId: "ok_transfer",
          pluginId: badId,
          gzipBase64: validGz,
        }),
      );
      await assert.rejects(() =>
        importHostBundle(env, {
          transferId: badId,
          bundle: {
            schemaVersion: 1,
            exportedAt: Date.now(),
            sourceServerId: "srv",
            sourceHostname: "host",
            sourcePlatform: "darwin",
            sections: ["plugins"],
            plugins: [],
            detectedLogins: [],
            warnings: [],
          },
          uninstallExtraPlugins: false,
          overwriteLocalPlugins: true,
          dryRun: false,
        }),
      );

      const exp = await exportLocalPluginArchive(env, badId);
      assert.equal(exp.found, false);
    }

    // Even if a caller bypasses Zod and passes a malformed plugin ID inside bundle.plugins,
    // importHostBundle must reject it and leave staging/synced-plugins untouched.
    const badPluginRes = await importHostBundle(env, {
      transferId: "safe_transfer_1",
      bundle: {
        schemaVersion: 1,
        exportedAt: Date.now(),
        sourceServerId: "srv",
        sourceHostname: "host",
        sourcePlatform: "darwin",
        sections: ["plugins"],
        plugins: [
          {
            id: "..",
            enabled: true,
            required: false,
            sourceKind: "directory",
            installSpec: "/tmp/evil",
            hasLocalArchive: true,
          },
        ],
        detectedLogins: [],
        warnings: [],
      },
      uninstallExtraPlugins: false,
      overwriteLocalPlugins: true,
      dryRun: false,
    });
    assert.equal(badPluginRes.ok, false);
    assert.equal(badPluginRes.pluginsFailed.some((p) => p.id === ".."), true);

    // Every sentinel file outside the targeted child directory must survive intact.
    assert.equal(fs.readFileSync(synclySentinel, "utf8"), '{"keep":true}');
    assert.equal(fs.readFileSync(stagingSentinel, "utf8"), "do-not-delete");
    assert.equal(fs.readFileSync(syncedSentinel, "utf8"), "export default 1;");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("host-transfer: marketplace plugins (git & npm, incl. sources.json fallback) install from Paseo Plugins and never clone locally, while local plugins clone locally", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syncly-host-transfer-mkt-"));
  const srcHome = path.join(root, "src-home");
  const srcPaseo = path.join(srcHome, ".paseo");
  const dstHome = path.join(root, "dst-home");
  const dstPaseo = path.join(dstHome, ".paseo");

  const localDevPluginDir = path.join(srcHome, "paseo-plugins", "my-local-tool");
  const gitManagedCheckout = path.join(srcPaseo, "plugins", "cleanly", "uuid1", "checkout");
  const npmManagedPkg = path.join(srcPaseo, "plugins", "mermaid", "uuid2", "package");
  const customRegCheckout = path.join(srcPaseo, "plugins", "corp-tool", "uuid3", "checkout");
  const orphanManagedCheckout = path.join(srcPaseo, "plugins", "orphan-git", "uuid4", "checkout");

  try {
    // Source plugin files
    writeFile(path.join(localDevPluginDir, "paseo-plugin.json"), JSON.stringify({ id: "my-local-tool" }));
    writeFile(path.join(localDevPluginDir, "index.server.ts"), "export default () => () => {};");
    writeFile(path.join(gitManagedCheckout, "paseo-plugin.json"), JSON.stringify({ id: "cleanly" }));
    writeFile(path.join(npmManagedPkg, "paseo-plugin.json"), JSON.stringify({ id: "mermaid" }));
    writeFile(path.join(customRegCheckout, "paseo-plugin.json"), JSON.stringify({ id: "corp-tool" }));
    writeFile(path.join(orphanManagedCheckout, "paseo-plugin.json"), JSON.stringify({ id: "orphan-git" }));
    writeFile(
      path.join(orphanManagedCheckout, ".git", "config"),
      '[remote "origin"]\n\turl = https://github.com/example/orphan-git.git\n',
    );

    // Source config.json stores every plugin (even marketplace ones!) as directory paths;
    // Paseo stores the true marketplace/git/npm origins in plugins/sources.json.
    writeFile(
      path.join(srcPaseo, "config.json"),
      JSON.stringify({
        pluginsEnabled: true,
        plugins: {
          "my-local-tool": { source: "directory", path: localDevPluginDir, enabled: true },
          cleanly: { source: "directory", path: gitManagedCheckout, enabled: true },
          mermaid: { source: "directory", path: npmManagedPkg, enabled: true },
          "corp-tool": { source: "directory", path: customRegCheckout, enabled: true },
          "orphan-git": { source: "directory", path: orphanManagedCheckout, enabled: true },
          syncly: {
            source: "directory",
            path: path.join(srcPaseo, "plugins", "syncly", "uuid0", "checkout"),
            enabled: true,
          },
        },
      }),
    );
    writeFile(
      path.join(srcPaseo, "plugins", "sources.json"),
      JSON.stringify({
        cleanly: {
          kind: "git",
          remote: "https://github.com/iolmoapp/cleanly.git",
          registry: { url: "https://plugins.paseo.sh", id: "iolmoapp/cleanly" },
        },
        mermaid: {
          kind: "npm",
          registry: { url: "https://plugins.paseo.sh", id: "dutchakdev/mermaid" },
        },
        "corp-tool": {
          kind: "npm",
          package: "@corp/paseo-tool",
          registry: { url: "https://plugins.corp.example", id: "corp/tool" },
        },
        syncly: {
          kind: "git",
          remote: "https://github.com/iolmoapp/syncly.git",
          registry: { url: "https://plugins.paseo.sh", id: "iolmoapp/syncly" },
        },
      }),
    );

    // 1. Test fallback path: `paseo plugin ls` fails on source (e.g. non-zero exit)
    const failingLsEnv: HostTransferEnv = {
      serverId: "srv_src_fallback",
      hostname: "Source-Fallback",
      platform: "linux",
      arch: "x64",
      homeDir: srcHome,
      paseoHome: srcPaseo,
      exec: async () => ({ stdout: "", stderr: "paseo ls unavailable", exitCode: 1 }),
    };

    const fallbackSummary = await getHostSummary(failingLsEnv);
    assert.equal(fallbackSummary.localPluginCount, 1);
    assert.equal(fallbackSummary.marketplacePluginCount, 4); // cleanly, mermaid, corp-tool, syncly

    const fallbackExport = await exportHostBundle(failingLsEnv, {
      sections: ["plugins"],
      includeLocalPluginArchives: true,
    });
    assert.deepEqual(fallbackExport.localPluginIdsToTransfer, ["my-local-tool"]);

    const byId = new Map((fallbackExport.bundle.plugins ?? []).map((p) => [p.id, p]));
    assert.equal(byId.get("cleanly")?.sourceKind, "registry");
    assert.equal(byId.get("cleanly")?.installSpec, "iolmoapp/cleanly");
    assert.equal(byId.get("cleanly")?.hasLocalArchive, false);

    assert.equal(byId.get("mermaid")?.sourceKind, "registry");
    assert.equal(byId.get("mermaid")?.installSpec, "dutchakdev/mermaid");
    assert.equal(byId.get("mermaid")?.hasLocalArchive, false);

    assert.equal(byId.get("corp-tool")?.sourceKind, "registry");
    assert.equal(byId.get("corp-tool")?.installSpec, "plugins.corp.example/corp/tool");
    assert.equal(byId.get("corp-tool")?.hasLocalArchive, false);

    assert.equal(byId.get("orphan-git")?.sourceKind, "git");
    assert.equal(byId.get("orphan-git")?.installSpec, "https://github.com/example/orphan-git.git");
    assert.equal(byId.get("orphan-git")?.hasLocalArchive, false);

    assert.equal(byId.get("my-local-tool")?.sourceKind, "directory");
    assert.equal(byId.get("my-local-tool")?.hasLocalArchive, true);

    // Marketplace & managed plugins must NEVER be archived locally even if requested directly.
    assert.equal((await exportLocalPluginArchive(failingLsEnv, "cleanly")).found, false);
    assert.equal((await exportLocalPluginArchive(failingLsEnv, "mermaid")).found, false);
    assert.equal((await exportLocalPluginArchive(failingLsEnv, "orphan-git")).found, false);

    // True local plugin archives cleanly.
    const localArc = await exportLocalPluginArchive(failingLsEnv, "my-local-tool");
    assert.equal(localArc.found, true);
    assert.ok(localArc.gzipBase64);

    // 2. Test live `paseo plugin ls --json` path with npm marketplace plugin + target switchover
    // Target currently has stale local clone of `cleanly` in synced-plugins/cleanly AND marketplace `my-local-tool`.
    writeFile(path.join(dstHome, ".local", "bin", "paseo"), "#!/bin/sh\n");
    fs.chmodSync(path.join(dstHome, ".local", "bin", "paseo"), 0o755);
    writeFile(path.join(dstPaseo, "config.json"), JSON.stringify({ pluginsEnabled: true }));

    const staleLocalCleanlyDir = path.join(dstPaseo, "plugin-data", "syncly", "synced-plugins", "cleanly");
    writeFile(path.join(staleLocalCleanlyDir, "stale.txt"), "old-local-clone");

    const installedCalls: Array<{ spec: string; id: string }> = [];
    const targetPlugins: Array<Record<string, unknown>> = [
      {
        id: "syncly",
        enabled: true,
        required: false,
        path: path.join(dstPaseo, "plugins", "syncly", "u", "checkout"),
        installation: {
          identity: {
            kind: "git",
            registry: { url: "https://plugins.paseo.sh", id: "iolmoapp/syncly" },
          },
        },
      },
      {
        id: "cleanly",
        enabled: true,
        required: false,
        path: staleLocalCleanlyDir,
        installation: { identity: { kind: "directory", path: staleLocalCleanlyDir } },
      },
      {
        id: "my-local-tool",
        enabled: true,
        required: false,
        path: path.join(dstPaseo, "plugins", "my-local-tool", "u", "checkout"),
        installation: {
          identity: {
            kind: "git",
            registry: { url: "https://plugins.paseo.sh", id: "someone/my-local-tool" },
          },
        },
      },
    ];

    const dstEnv: HostTransferEnv = {
      serverId: "srv_dst_mkt",
      hostname: "Target-Host",
      platform: "linux",
      arch: "x64",
      homeDir: dstHome,
      paseoHome: dstPaseo,
      exec: async (_file, args) => {
        if (args[0] === "plugin" && args[1] === "ls") {
          return { stdout: JSON.stringify(targetPlugins), stderr: "", exitCode: 0 };
        }
        if (args[0] === "plugin" && args[1] === "install") {
          const spec = args[2]!;
          const idIdx = args.indexOf("--id");
          const id = idIdx >= 0 ? args[idIdx + 1]! : path.basename(spec);
          installedCalls.push({ spec, id });
          return { stdout: JSON.stringify({ ok: true }), stderr: "", exitCode: 0 };
        }
        return { stdout: "{}", stderr: "", exitCode: 0 };
      },
    };

    stageUploadedPluginArchive(dstEnv, {
      transferId: "mkt_transfer_1",
      pluginId: "my-local-tool",
      gzipBase64: localArc.gzipBase64!,
    });

    const impRes = await importHostBundle(dstEnv, {
      transferId: "mkt_transfer_1",
      bundle: fallbackExport.bundle,
      uninstallExtraPlugins: false,
      overwriteLocalPlugins: true,
      dryRun: false,
    });

    assert.equal(impRes.ok, true);

    const installMap = new Map(installedCalls.map((c) => [c.id, c.spec]));
    // Marketplace plugins installed directly from Paseo Plugins (NOT local paths!)
    assert.equal(installMap.get("cleanly"), "iolmoapp/cleanly");
    assert.equal(installMap.get("mermaid"), "dutchakdev/mermaid");
    assert.equal(installMap.get("corp-tool"), "plugins.corp.example/corp/tool");
    assert.equal(installMap.get("orphan-git"), "https://github.com/example/orphan-git.git");

    // Stale local clone of `cleanly` was cleaned up and never recreated.
    assert.equal(fs.existsSync(staleLocalCleanlyDir), false);
    assert.equal(
      fs.existsSync(path.join(dstPaseo, "plugin-data", "syncly", "synced-plugins", "mermaid")),
      false,
    );

    // Local plugin was cloned locally into synced-plugins/my-local-tool and installed from that folder!
    const expectedLocalCloneDir = path.join(
      dstPaseo,
      "plugin-data",
      "syncly",
      "synced-plugins",
      "my-local-tool",
    );
    assert.equal(installMap.get("my-local-tool"), expectedLocalCloneDir);
    assert.equal(fs.existsSync(path.join(expectedLocalCloneDir, "index.server.ts")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("host-transfer: macOS ~/.paseo -> Android Paseolly separate paseo-home remaps Antigravitly sessionDir, mirrors active agy token to system home, and reloads antigravitly", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syncly-paseolly-transfer-"));
  try {
    const srcHome = path.join(root, "Users", "olmo");
    const srcPaseo = path.join(srcHome, ".paseo");
    const dstHome = path.join(root, "data", "user", "0", "com.paseolly.app", "files", "paseo-user-home");
    const dstPaseo = path.join(root, "data", "user", "0", "com.paseolly.app", "files", "paseo-home");

    writeFile(path.join(srcPaseo, "config.json"), JSON.stringify({ version: 1, pluginsEnabled: true }));
    writeFile(
      path.join(srcPaseo, "plugin-data", "antigravitly", "settings.json"),
      JSON.stringify({
        gemBinaryPath: `${srcHome}/.local/bin/gem`,
        defaultAccountId: "acc_main",
        activeAgyAccountId: "acc_main",
      }),
    );
    writeFile(
      path.join(srcPaseo, "plugin-data", "antigravitly", "accounts", "acc_main", "account.json"),
      JSON.stringify({
        id: "acc_main",
        email: "user@example.com",
        sessionDir: `${srcPaseo}/plugin-data/antigravitly/accounts/acc_main/session-1234`,
      }),
    );
    writeFile(
      path.join(
        srcPaseo,
        "plugin-data",
        "antigravitly",
        "accounts",
        "acc_main",
        "session-1234",
        "cookie.txt",
      ),
      "__Secure-1PSID=abc",
    );
    // Simulate macOS where system agy token lives in Keychain (no file in srcHome/.gemini/antigravity-cli),
    // while isolated Antigravitly account has file token.
    writeFile(
      path.join(
        srcPaseo,
        "plugin-data",
        "antigravitly",
        "accounts",
        "acc_main",
        "agy-home",
        ".gemini",
        "antigravity-cli",
        "antigravity-oauth-token",
      ),
      "oauth_tok_main",
    );
    writeFile(
      path.join(
        srcPaseo,
        "plugin-data",
        "antigravitly",
        "accounts",
        "acc_main",
        "agy-home",
        ".antigravitly-agy-email.json",
      ),
      JSON.stringify({ email: "user@example.com" }),
    );

    const reloadedPlugins: string[] = [];
    const srcEnv: HostTransferEnv = {
      serverId: "srv_mac",
      hostname: "MacBook",
      platform: "darwin",
      arch: "arm64",
      homeDir: srcHome,
      paseoHome: srcPaseo,
      exec: async () => ({ stdout: "[]", stderr: "", exitCode: 0 }),
    };
    const dstEnv: HostTransferEnv = {
      serverId: "srv_poco",
      hostname: "POCO F7",
      platform: "android",
      arch: "arm64",
      homeDir: dstHome,
      paseoHome: dstPaseo,
      exec: async (_file, args) => {
        if (args[0] === "plugin" && args[1] === "ls") {
          return {
            stdout: JSON.stringify([
              { id: "antigravitly", path: path.join(dstPaseo, "antigravitly"), enabled: true, required: false },
            ]),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "plugin" && args[1] === "reload") {
          reloadedPlugins.push(args[2]!);
        }
        return { stdout: "{}", stderr: "", exitCode: 0 };
      },
    };

    const exported = await exportHostBundle(srcEnv, {
      sections: ["harnessLogins"],
      includeLocalPluginArchives: false,
    });
    const imp = await importHostBundle(dstEnv, {
      transferId: "paseolly_auth_1",
      bundle: exported.bundle,
      uninstallExtraPlugins: false,
      overwriteLocalPlugins: false,
      dryRun: false,
    });

    assert.equal(imp.ok, true);
    const dstAcc = JSON.parse(
      fs.readFileSync(
        path.join(dstPaseo, "plugin-data", "antigravitly", "accounts", "acc_main", "account.json"),
        "utf8",
      ),
    ) as { sessionDir: string };
    assert.equal(
      dstAcc.sessionDir,
      `${dstPaseo}/plugin-data/antigravitly/accounts/acc_main/session-1234`,
    );

    const dstSettings = JSON.parse(
      fs.readFileSync(path.join(dstPaseo, "plugin-data", "antigravitly", "settings.json"), "utf8"),
    ) as { gemBinaryPath: string };
    assert.equal(dstSettings.gemBinaryPath, "");

    assert.equal(
      fs.readFileSync(path.join(dstHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8"),
      "oauth_tok_main",
    );
    assert.equal(
      fs.readFileSync(
        path.join(dstHome, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"),
        "utf8",
      ),
      "oauth_tok_main",
    );
    assert.equal(
      fs.readFileSync(
        path.join(
          dstPaseo,
          "plugin-data",
          "antigravitly",
          "accounts",
          "acc_main",
          "agy-home",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token-unified",
        ),
        "utf8",
      ),
      "oauth_tok_main",
    );
    assert.ok(reloadedPlugins.includes("antigravitly"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
