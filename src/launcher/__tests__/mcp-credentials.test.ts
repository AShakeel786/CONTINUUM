import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Launcher } from "../launcher.js";
import type { LauncherDeps } from "../launcher.js";
import { McpCredentialMissingError } from "../errors.js";
import {
  formatMissingMcpCredentials,
  inspectMcpCredentials,
  missingCredentialLabel,
  parseCodexConfig,
  resolveMcpCredentialEnv,
  type KeychainAccess,
  type McpCredentialDeps,
} from "../mcp-credentials.js";
import { ProjectRegistry } from "../../registry/registry.js";
import { ProjectRegistryStore } from "../../registry/store.js";
import { ProviderRegistry } from "../../providers/registry.js";
import { createProviderAdapter } from "../../providers/adapter.js";
import { claudeProfile } from "../../providers/profiles/claude.js";
import { codexProfile } from "../../providers/profiles/codex.js";
import { CredentialManager } from "../../auth/credential-manager.js";
import { CliAuthManager } from "../../auth/cli-auth-manager.js";
import { AuthVerifier } from "../../auth/auth-verifier.js";
import { SessionManager } from "../../session/manager.js";
import { FileSessionStore } from "../../session/store.js";
import { createDefaultProviderAuthMetadata } from "../../auth/provider-auth/index.js";
import { createScriptedPrompt } from "../../auth/prompt.js";
import type { CliAuthAdapter, CredentialBackend } from "../../auth/types.js";
import type { McpConfigFiles } from "../../providers/types.js";

const FILES: McpConfigFiles = { global: "~/.codex/config.toml", globalHomeEnvVar: "CODEX_HOME", project: ".codex/config.toml" };
const SECRET = "sbp_test_secret_value_never_printed";
const SUPABASE_REQUIRED = `[mcp_servers.supabase]\nurl = "https://mcp.example/mcp?project_ref=abc"\nbearer_token_env_var = "SUPABASE_ACCESS_TOKEN"\nrequired = true\nenabled = true\n`;

interface Fixture {
  home: string;
  project: string;
  other: string;
}

function fixture(opts: { trusted?: boolean; projectConfig?: string; tooling?: string; globalExtra?: string } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "continuum-mcpcred-"));
  const home = join(root, "home");
  const project = join(root, "passcars");
  const other = join(root, "other");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(project, ".codex"), { recursive: true });
  mkdirSync(other, { recursive: true });
  const trust = opts.trusted === false ? "" : `\n[projects."${project}"]\ntrust_level = "trusted"\n`;
  writeFileSync(join(home, ".codex", "config.toml"), `model = "x"\n[mcp_servers.continuum]\ncommand = "node"\n${opts.globalExtra ?? ""}${trust}`);
  writeFileSync(join(project, ".codex", "config.toml"), opts.projectConfig ?? SUPABASE_REQUIRED);
  if (opts.tooling !== undefined) writeFileSync(join(project, ".env.tooling.local"), opts.tooling);
  return { home, project, other };
}

function fakeKeychain(items: Record<string, string>, reads: string[] = []): KeychainAccess {
  return {
    async exists(s, a) { return `${s}/${a}` in items; },
    async read(s, a) { reads.push(`${s}/${a}`); return items[`${s}/${a}`]; },
  };
}

function credDeps(f: Fixture, extra: Partial<McpCredentialDeps> = {}): McpCredentialDeps {
  return { env: {}, home: f.home, keychain: fakeKeychain({}), platform: "linux", ...extra };
}

describe("parseCodexConfig", () => {
  it("reads table, quoted-name and inline-table MCP declarations plus project trust", () => {
    const cfg = parseCodexConfig(
      `# c\n[mcp_servers."my srv"]\nbearer_token_env_var = "A_TOKEN" # trailing\nrequired = true\n` +
        `[mcp_servers.x.env]\nbearer_token_env_var = "IGNORED"\n` +
        `[mcp_servers]\ninl = { url = "u", bearer_token_env_var = "B_TOKEN", enabled = false }\n` +
        `[projects."/a/b"]\ntrust_level = "trusted"\n`,
    );
    expect(cfg.servers.get("my srv")).toEqual({ bearerEnv: "A_TOKEN", required: true });
    expect(cfg.servers.get("x")).toBeUndefined(); // sub-table keys never count as a server declaration
    expect(cfg.servers.get("inl")).toEqual({ url: "u", bearerEnv: "B_TOKEN", enabled: false });
    expect(cfg.trust.get("/a/b")).toBe("trusted");
  });
});

describe("inspectMcpCredentials / resolveMcpCredentialEnv", () => {
  it("required token missing everywhere → missingRequired with actionable, secret-free diagnostics", async () => {
    const f = fixture({ tooling: "GITHUB_TOKEN=ghp_x\n" });
    const report = await inspectMcpCredentials(FILES, f.project, credDeps(f));
    expect(report.missingRequired.map((s) => s.requirement.envVar)).toEqual(["SUPABASE_ACCESS_TOKEN"]);
    expect(missingCredentialLabel(report)).toBe("Needs credential · SUPABASE_ACCESS_TOKEN (MCP: supabase)");
    const msg = formatMissingMcpCredentials("Codex", f.project, report.missingRequired);
    expect(msg).toContain('MCP server "supabase"');
    expect(msg).toContain("SUPABASE_ACCESS_TOKEN_KEYCHAIN=<keychain-service>/<account>");
    expect(msg).not.toContain("ghp_x");
  });

  it("inherited environment satisfies it and nothing is injected", async () => {
    const f = fixture();
    const d = credDeps(f, { env: { SUPABASE_ACCESS_TOKEN: SECRET } });
    const report = await inspectMcpCredentials(FILES, f.project, d);
    expect(report.missingRequired).toEqual([]);
    expect(report.statuses[0]!.source).toEqual({ kind: "environment" });
    expect(await resolveMcpCredentialEnv(report, d)).toEqual({});
  });

  it(".env.tooling.local value is injected — and ONLY the declared key, never the rest of the file", async () => {
    const f = fixture({ tooling: `GITHUB_TOKEN=ghp_x\nSUPABASE_ACCESS_TOKEN="${SECRET}"\nVERCEL_TOKEN=v\n` });
    const d = credDeps(f);
    const report = await inspectMcpCredentials(FILES, f.project, d);
    expect(report.statuses[0]!.source?.kind).toBe("tooling-env");
    expect(await resolveMcpCredentialEnv(report, d)).toEqual({ SUPABASE_ACCESS_TOKEN: SECRET });
  });

  it("Keychain reference: inspect checks presence without reading; resolve reads the existing item", async () => {
    const reads: string[] = [];
    const f = fixture({ tooling: "SUPABASE_ACCESS_TOKEN_KEYCHAIN=passcars-supabase/access-token\n" });
    const d = credDeps(f, { keychain: fakeKeychain({ "passcars-supabase/access-token": SECRET }, reads) });
    const report = await inspectMcpCredentials(FILES, f.project, d);
    expect(reads).toEqual([]); // presence only — no secret read, no prompt
    expect(report.statuses[0]!.source).toMatchObject({ kind: "keychain", service: "passcars-supabase", account: "access-token" });
    expect(await resolveMcpCredentialEnv(report, d)).toEqual({ SUPABASE_ACCESS_TOKEN: SECRET });
    expect(reads).toEqual(["passcars-supabase/access-token"]);
  });

  it("Keychain reference to a missing item is reported as a problem, not silently ignored", async () => {
    const f = fixture({ tooling: "SUPABASE_ACCESS_TOKEN_KEYCHAIN=nope/none\n" });
    const report = await inspectMcpCredentials(FILES, f.project, credDeps(f));
    expect(report.missingRequired[0]!.problem).toContain('Keychain item "nope" / "none"');
  });

  it("denied/empty Keychain read for a required server throws (caller turns it into a launch error)", async () => {
    const f = fixture({ tooling: "SUPABASE_ACCESS_TOKEN_KEYCHAIN=svc/acct\n" });
    const kc: KeychainAccess = { exists: async () => true, read: async () => undefined };
    const d = credDeps(f, { keychain: kc });
    const report = await inspectMcpCredentials(FILES, f.project, d);
    await expect(resolveMcpCredentialEnv(report, d)).rejects.toThrow(/access denied or empty/);
  });

  it("untrusted project config is ignored (Codex ignores it too) and flagged", async () => {
    const f = fixture({ trusted: false });
    const report = await inspectMcpCredentials(FILES, f.project, credDeps(f));
    expect(report.statuses).toEqual([]);
    expect(report.untrustedProjectConfig).toBe(join(f.project, ".codex", "config.toml"));
  });

  it("trust match is case-insensitive on macOS (registry path casing may differ)", async () => {
    const f = fixture({ trusted: false, globalExtra: "" });
    const cfg = join(f.home, ".codex", "config.toml");
    writeFileSync(cfg, `[projects."${f.project.toUpperCase()}"]\ntrust_level = "trusted"\n`);
    const mac = await inspectMcpCredentials(FILES, f.project, credDeps(f, { platform: "darwin", canonicalPath: async (p) => p }));
    expect(mac.missingRequired.map((s) => s.requirement.envVar)).toEqual(["SUPABASE_ACCESS_TOKEN"]);
    const linux = await inspectMcpCredentials(FILES, f.project, credDeps(f, { platform: "linux", canonicalPath: async (p) => p }));
    expect(linux.statuses).toEqual([]);
  });

  it("disabled and optional servers: disabled skipped; optional reported but never blocking", async () => {
    const f = fixture({
      projectConfig: `[mcp_servers.off]\nbearer_token_env_var = "OFF_TOKEN"\nenabled = false\nrequired = true\n[mcp_servers.opt]\nbearer_token_env_var = "OPT_TOKEN"\n`,
    });
    const report = await inspectMcpCredentials(FILES, f.project, credDeps(f));
    expect(report.missingRequired).toEqual([]);
    expect(report.missingOptional.map((s) => s.requirement.envVar)).toEqual(["OPT_TOKEN"]);
  });

  it("project-local overrides a global server of the same name; CODEX_HOME relocates the global config", async () => {
    const f = fixture({ projectConfig: `[mcp_servers.g]\nrequired = false\n` });
    const codexHome = mkdtempSync(join(tmpdir(), "continuum-codexhome-"));
    writeFileSync(join(codexHome, "config.toml"), `[mcp_servers.g]\nbearer_token_env_var = "G_TOKEN"\nrequired = true\n[projects."${f.project}"]\ntrust_level = "trusted"\n`);
    const report = await inspectMcpCredentials(FILES, f.project, credDeps(f, { env: { CODEX_HOME: codexHome } }));
    expect(report.statuses.map((s) => [s.requirement.envVar, s.requirement.required])).toEqual([["G_TOKEN", false]]);
  });

  it("a project without any MCP bearer requirement has nothing to check", async () => {
    const f = fixture();
    const report = await inspectMcpCredentials(FILES, f.other, credDeps(f));
    expect(report.statuses).toEqual([]);
  });
});

// ── Launcher integration ───────────────────────────────────────────────────

class FakeBackend implements CredentialBackend {
  readonly id = "fake";
  readonly securityLevel = "os-native" as const;
  readonly description = "test backend";
  private readonly store = new Map<string, string>();
  async isAvailable() { return true; }
  async set(key: string, value: string) { this.store.set(key, value); }
  async get(key: string) { return this.store.get(key); }
  async delete(key: string) { this.store.delete(key); }
  async list() { return [...this.store.keys()]; }
}

function fakeCli(providerId: string): CliAuthAdapter {
  return {
    providerId,
    capability: codexProfile.cliLaunch as never,
    async detectInstalled() { return "installed"; },
    async detectAuthenticated() { return "authenticated"; },
    async login() { return { completed: true, exitCode: 0 }; },
    async logout() { return { completed: true, exitCode: 0 }; },
  };
}

async function launcherFor(f: Fixture, mcp: Partial<McpCredentialDeps> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "continuum-mcpcred-data-"));
  const sessionDir = mkdtempSync(join(tmpdir(), "continuum-mcpcred-sess-"));
  const registry = new ProjectRegistry(new ProjectRegistryStore(dataDir));
  const providers = new ProviderRegistry();
  providers.register(createProviderAdapter(claudeProfile));
  providers.register(createProviderAdapter(codexProfile));
  const credentialManager = new CredentialManager(new FakeBackend());
  const cliAuthManager = new CliAuthManager();
  cliAuthManager.register(fakeCli("claude"));
  cliAuthManager.register(fakeCli("codex"));
  const sessionManager = new SessionManager(new FileSessionStore(sessionDir));
  const launcherDeps: LauncherDeps = {
    projects: registry,
    providers,
    credentialManager,
    cliAuthManager,
    authVerifier: new AuthVerifier({ credentialManager, cliAuthManager }),
    authMetadata: createDefaultProviderAuthMetadata(),
    sessionManager,
    prompt: createScriptedPrompt({}),
    sessionBaseDir: sessionDir,
    findExecutable: (e) => `/usr/bin/${e}`,
    verifyWireModel: async () => undefined,
    mcpCredentials: credDeps(f, mcp),
  };
  const passcars = await registry.add({ name: "passcars", path: f.project, defaultProvider: "codex" });
  const other = await registry.add({ name: "other", path: f.other, defaultProvider: "codex" });
  return { launcher: new Launcher(launcherDeps), sessionManager, passcars, other };
}

describe("Launcher — MCP credential preflight (Codex)", () => {
  it("missing required token: actionable error BEFORE any session is created; chooser is not 'Ready'", async () => {
    const f = fixture({ tooling: "GITHUB_TOKEN=ghp_x\n" });
    const { launcher, sessionManager, passcars } = await launcherFor(f);
    const err = await launcher.prepareLaunch({ projectKey: passcars.id, taskGoal: "t" }, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpCredentialMissingError);
    expect((err as Error).message).toContain("SUPABASE_ACCESS_TOKEN");
    expect((err as Error).message).toContain("No session was created");
    expect(await sessionManager.listSessionIds()).toEqual([]);
    const blocker = await launcher.mcpCredentialBlocker("codex", f.project);
    expect(blocker?.label).toContain("Needs credential · SUPABASE_ACCESS_TOKEN");
  });

  it("Keychain-referenced token reaches ONLY the Codex plan env; note names source, never the value", async () => {
    const f = fixture({ tooling: "SUPABASE_ACCESS_TOKEN_KEYCHAIN=passcars-supabase/access-token\nGITHUB_TOKEN=ghp_x\n" });
    const { launcher, passcars } = await launcherFor(f, { keychain: fakeKeychain({ "passcars-supabase/access-token": SECRET }) });
    const prep = await launcher.prepareLaunch({ projectKey: passcars.id, taskGoal: "t" }, {});
    expect(prep.plan.executable).toBe("codex");
    expect(prep.plan.env).toEqual({ SUPABASE_ACCESS_TOKEN: SECRET });
    expect(prep.mcpCredentialNote).toContain("SUPABASE_ACCESS_TOKEN (Keychain)");
    expect(prep.mcpCredentialNote).not.toContain(SECRET);
    expect(JSON.stringify(prep.session)).not.toContain(SECRET);
    expect(process.env.SUPABASE_ACCESS_TOKEN).toBeUndefined();
    expect(await launcher.mcpCredentialBlocker("codex", f.project)).toBeUndefined();
  });

  it("project isolation: another project launches Codex with no Supabase credential and no block", async () => {
    const f = fixture({ tooling: `SUPABASE_ACCESS_TOKEN=${SECRET}\n` });
    const { launcher, other } = await launcherFor(f);
    const prep = await launcher.prepareLaunch({ projectKey: other.id, taskGoal: "t" }, {});
    expect(prep.plan.executable).toBe("codex");
    expect(prep.plan.env).toEqual({});
    expect(prep.mcpCredentialNote).toBeUndefined();
  });

  it("other providers are untouched: Claude in the same project is neither blocked nor given the token", async () => {
    const f = fixture({ tooling: "" });
    const { launcher, passcars } = await launcherFor(f);
    const prep = await launcher.prepareLaunch({ projectKey: passcars.id, providerId: "claude", taskGoal: "t" }, {});
    expect(prep.providerRef.providerId).toBe("claude");
    expect(prep.plan.env.SUPABASE_ACCESS_TOKEN).toBeUndefined();
    expect(await launcher.mcpCredentialBlocker("claude", f.project)).toBeUndefined();
  });

  it("session handoff to Codex runs the same preflight and leaves the session untouched on failure", async () => {
    const f = fixture({ tooling: "" });
    const { launcher, sessionManager, passcars } = await launcherFor(f);
    const first = await launcher.prepareLaunch({ projectKey: passcars.id, providerId: "claude", taskGoal: "t" }, {});
    const before = await sessionManager.loadSession(first.session!.sessionId);
    await expect(launcher.prepareLaunch({ sessionId: first.session!.sessionId, providerId: "codex" }, {})).rejects.toBeInstanceOf(McpCredentialMissingError);
    const after = await sessionManager.loadSession(first.session!.sessionId);
    expect(after.activeProvider).toEqual(before.activeProvider);
    expect(after.lastHandoff).toEqual(before.lastHandoff);
    expect(after.updatedAt).toBe(before.updatedAt);
  });
});

describe("MCP preflight — CLI-owned OAuth servers", () => {
  const OAUTH_FILES: McpConfigFiles = { ...FILES, oauthStatusCommand: { executable: "codex", args: ["mcp", "list", "--json"] } };
  const OAUTH_REQUIRED = `[mcp_servers.supabase]\nurl = "https://mcp.example/mcp?project_ref=abc&read_only=true"\nrequired = true\n`;

  it("required OAuth server not logged in → blocks with a one-time `codex mcp login` fix; probe runs in the project dir", async () => {
    const f = fixture({ projectConfig: OAUTH_REQUIRED });
    const seen: string[] = [];
    const report = await inspectMcpCredentials(OAUTH_FILES, f.project, credDeps(f, {
      oauthStatus: async (cmd, cwd) => { seen.push(`${cmd.executable} ${cmd.args.join(" ")} @ ${cwd}`); return new Map([["supabase", "not_logged_in"]]); },
    }));
    expect(seen).toEqual([`codex mcp list --json @ ${f.project}`]);
    expect(missingCredentialLabel(report)).toBe("Needs MCP sign-in · supabase");
    const msg = formatMissingMcpCredentials("Codex", f.project, report.missingRequired);
    expect(msg).toContain("codex mcp login supabase");
    expect(msg).not.toContain("_KEYCHAIN");
  });

  it("logged-in OAuth server is ready and nothing is injected", async () => {
    const f = fixture({ projectConfig: OAUTH_REQUIRED });
    const d = credDeps(f, { oauthStatus: async () => new Map([["supabase", "o_auth"]]) });
    const report = await inspectMcpCredentials(OAUTH_FILES, f.project, d);
    expect(report.missingRequired).toEqual([]);
    expect(report.statuses[0]!.source).toEqual({ kind: "cli-oauth" });
    expect(await resolveMcpCredentialEnv(report, d)).toEqual({});
  });

  it("an unavailable status probe never blocks; optional OAuth servers and projects without them are never probed", async () => {
    const f = fixture({ projectConfig: OAUTH_REQUIRED });
    expect((await inspectMcpCredentials(OAUTH_FILES, f.project, credDeps(f, { oauthStatus: async () => undefined }))).missingRequired).toEqual([]);
    let probes = 0;
    const counting = credDeps(f, { oauthStatus: async () => { probes++; return new Map(); } });
    await inspectMcpCredentials(OAUTH_FILES, f.other, counting);
    const g = fixture({ projectConfig: `[mcp_servers.opt]\nurl = "https://x"\n` });
    await inspectMcpCredentials(OAUTH_FILES, g.project, credDeps(g, { oauthStatus: async () => { probes++; return new Map(); } }));
    expect(probes).toBe(0);
  });

  it("launcher: not-logged-in OAuth server blocks Codex before any session; other project unaffected", async () => {
    const f = fixture({ projectConfig: OAUTH_REQUIRED });
    const { launcher, sessionManager, passcars, other } = await launcherFor(f, { oauthStatus: async (_c, cwd) => (cwd === f.project ? new Map([["supabase", "not_logged_in"]]) : new Map()) });
    // launcherFor uses the Codex preset's real descriptor, which declares the OAuth probe.
    await expect(launcher.prepareLaunch({ projectKey: passcars.id, taskGoal: "t" }, {})).rejects.toBeInstanceOf(McpCredentialMissingError);
    expect(await sessionManager.listSessionIds()).toEqual([]);
    const ok = await launcher.prepareLaunch({ projectKey: other.id, taskGoal: "t" }, {});
    expect(ok.plan.env).toEqual({});
  });
});
