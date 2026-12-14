/**
 * Regression suite for the native-Claude sign-in loop
 * (docs/CLAUDE_AUTH_LOOP_AUDIT.md): `claude auth login` ran against the
 * ambient env while `claude auth status` ran against the isolated
 * `~/.claude-anthropic` config dir, so a successful login landed in a
 * credential store the readiness check never read.
 *
 * A fake `claude` executable on a temp PATH stands in for the real CLI. It
 * models Claude Code's per-`CLAUDE_CONFIG_DIR` credential store with a marker
 * file (unset → a separate "default" store, exactly like the unsuffixed macOS
 * Keychain item) and records the env each subcommand saw — names and
 * config-dir paths only. HOME points at a temp dir, so no real config dir or
 * Keychain item is ever read or written.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCliAuthEnv, cliAuthConfigDir, createCliAuthAdapter } from "../cli-auth-adapter.js";
import { CliAuthManager } from "../cli-auth-manager.js";
import { AuthVerifier } from "../auth-verifier.js";
import { CredentialManager } from "../credential-manager.js";
import { createScriptedPrompt } from "../prompt.js";
import { claudeAuthMetadata, createClaudeCliAuthAdapter } from "../provider-auth/claude.js";
import { codexAuthMetadata } from "../provider-auth/codex.js";
import { antigravityAuthMetadata } from "../provider-auth/antigravity.js";
import { AgentManager, AgentValidationError } from "../../agents/index.js";
import { ConfigStore } from "../../config/store.js";
import { claudeManifest, deepseekManifest, codexManifest, antigravityManifest, glm52FreeManifest, bundledManifests } from "../../providers/presets.js";
import { manifestToAuthMetadata, manifestToProfile } from "../../providers/manifest.js";
import { createProviderAdapter } from "../../providers/adapter.js";
import { resolveConfigDir } from "../../launcher/config-dir.js";
import { runInteractiveMenu } from "../../cli/commands/interactive.js";
import { ProjectRegistry } from "../../registry/registry.js";
import { ProjectRegistryStore } from "../../registry/store.js";
import type { CliAuthAdapter, CliAuthCapability, CredentialBackend } from "../types.js";

// ── fake `claude` CLI ────────────────────────────────────────────────────

const FAKE_CLAUDE = `#!/bin/sh
store="\${CLAUDE_CONFIG_DIR:-$HOME/.fake-unsuffixed-default}"
rec() {
  b=unset; [ -n "$ANTHROPIC_BASE_URL" ] && b=set
  t=unset; [ -n "$ANTHROPIC_AUTH_TOKEN" ] && t=set
  s=unset; [ -n "$CLAUDE_CODE_SIMPLE" ] && s=set
  echo "$1|\${CLAUDE_CONFIG_DIR:-<unset>}|base=$b|token=$t|simple=$s" >> "$FAKE_CLAUDE_LOG"
}
case "$1 $2" in
  "--version ") rec version; echo "9.9.9 (Claude Code)"; exit 0 ;;
  "auth status")
    rec status
    if [ -n "$FAKE_STATUS_GARBAGE" ]; then echo "not json"; exit 0; fi
    if [ -f "$store/.fake-credential" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
    echo '{"loggedIn":false,"authMethod":"none"}'; exit 1 ;;
  "auth login")
    rec login
    if [ -n "$FAKE_LOGIN_EXIT" ]; then exit "$FAKE_LOGIN_EXIT"; fi
    if [ -z "$FAKE_LOGIN_NOWRITE" ]; then mkdir -p "$store"; : > "$store/.fake-credential"; fi
    echo "Login successful"; exit 0 ;;
  "auth logout") rec logout; rm -f "$store/.fake-credential"; exit 0 ;;
esac
exit 2
`;

interface LogLine { op: string; configDir: string; base: string; token: string; simple: string }

const SAVED_KEYS = ["HOME", "PATH", "FAKE_CLAUDE_LOG", "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_SIMPLE", "FAKE_LOGIN_EXIT", "FAKE_LOGIN_NOWRITE", "FAKE_STATUS_GARBAGE"] as const;
let saved: Record<string, string | undefined> = {};
let home = "";
let logFile = "";

function readLog(): LogLine[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => {
    const [op, configDir, base, token, simple] = l.split("|");
    return { op: op!, configDir: configDir!, base: base!.slice(5), token: token!.slice(6), simple: simple!.slice(7) };
  });
}

/** The isolated dir native Claude must use for every operation. */
function isolatedDir(): string {
  return join(home, ".claude-anthropic");
}

/** Pre-seed a credential in a config dir's fake store (no login run). */
function seedCredential(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".fake-credential"), "");
}

beforeEach(() => {
  saved = Object.fromEntries(SAVED_KEYS.map((k) => [k, process.env[k]]));
  home = mkdtempSync(join(tmpdir(), "cont-claude-iso-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  const exe = join(bin, "claude");
  writeFileSync(exe, FAKE_CLAUDE);
  chmodSync(exe, 0o755);
  logFile = join(home, "claude.log");
  process.env.HOME = home; // os.homedir() honors HOME → resolveConfigDir stays inside the temp dir
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  process.env.FAKE_CLAUDE_LOG = logFile;
  // Hostile ambient env: a DeepSeek-shaped redirected session.
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude-deepseek");
  process.env.ANTHROPIC_BASE_URL = "https://deepseek.invalid/anthropic";
  process.env.ANTHROPIC_AUTH_TOKEN = "fixture-not-a-real-token";
  process.env.CLAUDE_CODE_SIMPLE = "1";
  for (const k of ["FAKE_LOGIN_EXIT", "FAKE_LOGIN_NOWRITE", "FAKE_STATUS_GARBAGE"]) delete process.env[k];
});

afterEach(() => {
  for (const k of SAVED_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

class FakeBackend implements CredentialBackend {
  readonly id = "fake";
  readonly securityLevel = "os-native" as const;
  readonly description = "in-memory test backend";
  private readonly store = new Map<string, string>();
  async isAvailable(): Promise<boolean> { return true; }
  async set(key: string, value: string): Promise<void> { this.store.set(key, value); }
  async get(key: string): Promise<string | undefined> { return this.store.get(key); }
  async delete(key: string): Promise<void> { this.store.delete(key); }
  async list(): Promise<readonly string[]> { return [...this.store.keys()]; }
}

function readyFake(providerId: string, capability: CliAuthAdapter["capability"]): CliAuthAdapter {
  return {
    providerId,
    capability,
    async detectInstalled() { return "installed"; },
    async detectAuthenticated() { return "authenticated"; },
    async login() { return { completed: true, exitCode: 0 }; },
    async logout() { return { completed: true, exitCode: 0 }; },
  };
}

/** Real Claude adapter (spawning the fake CLI); other CLI agents stubbed ready. */
function makeAgentManager(): { manager: AgentManager; claude: CliAuthAdapter & { loginCalls: number } } {
  const real = createClaudeCliAuthAdapter();
  const claude = Object.assign(Object.create(null) as object, real, {
    loginCalls: 0,
    async login() {
      claude.loginCalls++;
      return real.login();
    },
  }) as CliAuthAdapter & { loginCalls: number };
  const cli = new CliAuthManager();
  cli.register(claude);
  cli.register(readyFake("codex", codexAuthMetadata.cli as never));
  cli.register(readyFake("antigravity", antigravityAuthMetadata.cli as never));
  const dataDir = mkdtempSync(join(tmpdir(), "cont-claude-iso-data-"));
  const manager = new AgentManager({
    dataDir,
    configStore: new ConfigStore(dataDir),
    credentialManager: new CredentialManager(new FakeBackend()),
    prompt: createScriptedPrompt({}),
    buildCliAuthManager: () => cli,
    findExecutable: () => undefined,
  });
  return { manager, claude };
}

const claudeCli = claudeAuthMetadata.cli as CliAuthCapability;

// ── 1. login/status env parity ───────────────────────────────────────────

describe("1. Claude auth operations share one isolated env", () => {
  it("version, status, login and logout all run against ~/.claude-anthropic with proxy vars cleared", async () => {
    const adapter = createClaudeCliAuthAdapter();
    await adapter.detectInstalled();
    await adapter.detectAuthenticated();
    await adapter.login();
    await adapter.logout();
    const log = readLog();
    expect(log.map((l) => l.op)).toEqual(["version", "status", "login", "logout"]);
    for (const line of log) {
      expect(line.configDir).toBe(isolatedDir());
      expect(line.base).toBe("unset");
      expect(line.token).toBe("unset");
      expect(line.simple).toBe("unset");
    }
  });

  it("buildCliAuthEnv is the single source: it resolves the same dir the launch plan spawns with", () => {
    const env = buildCliAuthEnv(claudeCli)!;
    expect(env.CLAUDE_CONFIG_DIR).toBe(isolatedDir());
    expect(cliAuthConfigDir(claudeCli)).toBe(isolatedDir());
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CODE_SIMPLE).toBeUndefined();
    // Never mutates the parent process env.
    expect(process.env.ANTHROPIC_BASE_URL).toBe("https://deepseek.invalid/anthropic");

    // Actual agent execution: the native launch plan targets the identical dir
    // and clears a subset of what the auth env clears (auth adds only
    // CLAUDE_CODE_SIMPLE, which a launch never receives from the plan).
    const plan = createProviderAdapter(manifestToProfile(claudeManifest)).buildCliLaunchPlan({
      workingDir: home,
      secrets: {},
      permissionMode: "bypass",
    });
    expect(resolveConfigDir(plan.configDir)).toBe(env.CLAUDE_CONFIG_DIR);
    for (const v of plan.clearEnvVars) expect(claudeCli.authEnv?.clearEnvVars).toContain(v);
  });
});

// ── 2. successful login → immediate readiness ────────────────────────────

describe("2. successful login is recognized immediately", () => {
  it("configure(claude, cli) logs in once and returns usable without a restart", async () => {
    const { manager, claude } = makeAgentManager();
    const before = (await manager.listDescriptors()).find((d) => d.providerId === "claude")!;
    expect(before.availability).toBe("needs-authentication");

    const updated = await manager.configure("claude", "cli");
    expect(updated?.usable).toBe(true);
    expect(claude.loginCalls).toBe(1);
    expect(existsSync(join(isolatedDir(), ".fake-credential"))).toBe(true);
    // The ambient (DeepSeek-shaped) store was never written.
    expect(existsSync(join(home, ".claude-deepseek", ".fake-credential"))).toBe(false);

    const after = (await manager.listDescriptors()).find((d) => d.providerId === "claude")!;
    expect(after.availability).toBe("ready");
  });

  it("an already-authenticated isolated session is ready with no login", async () => {
    seedCredential(isolatedDir());
    const { manager, claude } = makeAgentManager();
    const d = (await manager.listDescriptors()).find((x) => x.providerId === "claude")!;
    expect(d.availability).toBe("ready");
    expect(d.usable).toBe(true);
    expect(claude.loginCalls).toBe(0);
    expect(readLog().some((l) => l.op === "login")).toBe(false);
  });
});

// ── 3. provider isolation ────────────────────────────────────────────────

describe("3. provider credential isolation", () => {
  it("a DeepSeek-dir or unsuffixed-default credential does not make native Claude ready", async () => {
    seedCredential(join(home, ".claude-deepseek"));
    seedCredential(join(home, ".fake-unsuffixed-default"));
    expect(await createClaudeCliAuthAdapter().detectAuthenticated()).toBe("not-authenticated");
  });

  it("non-isolated CLIs (Codex/Antigravity/user agents) keep inheriting the ambient env for every operation", async () => {
    const plain: CliAuthCapability = {
      supported: true,
      executable: "claude", // reuse the fake binary purely as an env recorder
      versionArgs: ["--version"],
      statusArgs: ["auth", "status"],
      loginArgs: ["auth", "login"],
      logoutArgs: ["auth", "logout"],
    };
    expect(buildCliAuthEnv(plain)).toBeUndefined();
    expect(cliAuthConfigDir(plain)).toBeUndefined();
    const adapter = createCliAuthAdapter("plain", plain);
    await adapter.detectInstalled();
    await adapter.detectAuthenticated();
    await adapter.login();
    await adapter.logout();
    for (const line of readLog()) {
      expect(line.configDir).toBe(join(home, ".claude-deepseek"));
      expect(line.base).toBe("set");
      expect(line.token).toBe("set");
      expect(line.simple).toBe("set");
    }
  });
});

// ── 4. genuine failures stay failures ────────────────────────────────────

describe("4. genuine authentication failures", () => {
  it("login exits 0 but status still says logged out → actionable error naming the checked config dir", async () => {
    process.env.FAKE_LOGIN_NOWRITE = "1";
    const { manager } = makeAgentManager();
    const err = await manager.configure("claude", "cli").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentValidationError);
    const msg = (err as Error).message;
    expect(msg).toContain("sign-in completed, but claude is installed but not authenticated");
    expect(msg).toContain(`(checked config dir ${isolatedDir()})`);
    expect(msg).not.toContain("fixture-not-a-real-token");
  });

  it("login exits non-zero → did not complete", async () => {
    process.env.FAKE_LOGIN_EXIT = "3";
    const { manager } = makeAgentManager();
    await expect(manager.configure("claude", "cli")).rejects.toThrow(/did not complete \(exit 3\)/);
  });

  it("unparseable status is never reported as ok", async () => {
    seedCredential(isolatedDir());
    process.env.FAKE_STATUS_GARBAGE = "1";
    const verifier = new AuthVerifier({
      credentialManager: new CredentialManager(new FakeBackend()),
      cliAuthManager: (() => { const m = new CliAuthManager(); m.register(createClaudeCliAuthAdapter()); return m; })(),
    });
    const r = await verifier.verifyCli(claudeAuthMetadata);
    expect(r.outcome).toBe("invalid");
    expect(r.detail).toBe(`claude auth status could not be determined (checked config dir ${isolatedDir()})`);
  });
});

// ── 5. no infinite login loop ────────────────────────────────────────────

async function claudeSignInIndex(manager: AgentManager): Promise<string> {
  const fixable = (await manager.listDescriptors()).filter((d) => d.availability === "needs-authentication" || d.availability === "not-configured");
  const idx = fixable.findIndex((d) => d.providerId === "claude");
  expect(idx).toBeGreaterThanOrEqual(0);
  return String(idx + 1);
}

describe("5. sign-in menu never loops", () => {
  async function drive(manager: AgentManager): Promise<string> {
    const pick = await claudeSignInIndex(manager);
    let buf = "";
    const decision = await runInteractiveMenu(
      { projects: new ProjectRegistry(new ProjectRegistryStore(mkdtempSync(join(tmpdir(), "cont-claude-iso-reg-")))), sessions: [], agentManager: manager, cwd: home },
      // Manage AI agents → Sign in → Claude → Back → Exit.
      createScriptedPrompt({ answers: ["4", "4", pick, "0", "0"] }),
      (s) => { buf += s; },
    );
    expect(decision).toEqual({ kind: "exit" });
    return buf;
  }

  it("a working login makes Claude ready on the first attempt", async () => {
    const { manager, claude } = makeAgentManager();
    const text = await drive(manager);
    expect(text).toContain("✓ Claude is ready.");
    expect(claude.loginCalls).toBe(1);
  });

  it("a failing verification reports once, returns to the menu, and never auto-retries login", async () => {
    process.env.FAKE_LOGIN_NOWRITE = "1";
    const { manager, claude } = makeAgentManager();
    const text = await drive(manager);
    expect(text).toContain(`(checked config dir ${isolatedDir()})`);
    expect(text).toContain("Claude is still not ready.");
    expect(claude.loginCalls).toBe(1);
    expect(readLog().filter((l) => l.op === "login")).toHaveLength(1);
  });
});

// ── 6. manifest wiring ───────────────────────────────────────────────────

describe("6. manifest wiring guards which agents are isolated", () => {
  it("only native Claude-family manifests with a config dir get auth isolation", () => {
    const withAuthEnv = bundledManifests
      .filter((m) => { const cli = manifestToAuthMetadata(m).cli; return cli.supported && cli.authEnv !== undefined; })
      .map((m) => m.id);
    expect(withAuthEnv).toEqual(["claude"]);
    for (const m of [codexManifest, antigravityManifest, deepseekManifest, glm52FreeManifest]) {
      const cli = manifestToAuthMetadata(m).cli;
      if (cli.supported) expect(cli.authEnv).toBeUndefined();
    }
    expect(claudeCli.authEnv?.configDirName).toBe(".claude-anthropic");
  });
});
