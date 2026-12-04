/**
 * MCP credential preflight for CLIs that read MCP servers from their OWN
 * config files (Codex: `~/.codex/config.toml` + trusted project-local
 * `.codex/config.toml`).
 *
 * A server such as
 *
 *   [mcp_servers.supabase]
 *   url = "https://mcp.supabase.com/mcp?project_ref=…"
 *   bearer_token_env_var = "SUPABASE_ACCESS_TOKEN"
 *   required = true
 *
 * makes the CLI abort at startup when that env var is absent from its
 * environment. CONTINUUM used to launch Codex with no knowledge of this, so
 * the agent chooser said "Ready" and the session died immediately.
 *
 * This module:
 *   1. Scans the declared config files (secret-free: only env var NAMES are
 *      read from them) for enabled servers' `bearer_token_env_var`.
 *   2. Locates each credential through EXISTING mechanisms only — no new
 *      credential store is created:
 *        a. already in CONTINUUM's own environment (inherited by the child);
 *        b. the project's own gitignored `.env.tooling.local` (`NAME=value`);
 *        c. a Keychain *reference* in that same file
 *           (`NAME_KEYCHAIN=<service>/<account>`) pointing at an existing
 *           macOS Keychain item — the secret stays in Keychain.
 *      `inspect…` checks presence only (never reads a secret value, never
 *      triggers a Keychain access prompt); `resolve…` reads values just for
 *      the launch, for the requirements that need injecting.
 *   3. Produces actionable diagnostics that name the server, the env var,
 *      the config file, and the concrete fixes — never a secret value.
 *
 * Values are only ever handed to the one child process plan; they are never
 * written to disk, logged, or placed in CONTINUUM's own `process.env`.
 */

import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { McpConfigFiles } from "../providers/types.js";

const execFileAsync = promisify(execFile);

export const TOOLING_ENV_FILE = ".env.tooling.local";
export const KEYCHAIN_REF_SUFFIX = "_KEYCHAIN";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface McpCredentialRequirement {
  /** MCP server name as declared (`[mcp_servers.<server>]`). */
  readonly server: string;
  /**
   * `bearer-env`: the CLI reads a bearer token from `envVar`.
   * `oauth`: a URL server with no bearer env var — the CLI uses its OWN
   * stored OAuth login (`codex mcp login <server>`); nothing is injected.
   */
  readonly kind: "bearer-env" | "oauth";
  /** The env var the CLI reads the bearer token from (`bearer-env` only; for `oauth` this is a display label). */
  readonly envVar: string;
  /** `required = true`: the CLI refuses to start without this server. */
  readonly required: boolean;
  /** The config file that declared it (for diagnostics). */
  readonly configFile: string;
}

export type McpCredentialSource =
  | { readonly kind: "environment" }
  | { readonly kind: "cli-oauth" }
  | { readonly kind: "tooling-env"; readonly file: string }
  | { readonly kind: "keychain"; readonly service: string; readonly account: string; readonly file: string };

export interface McpCredentialStatus {
  readonly requirement: McpCredentialRequirement;
  /** Where the credential will come from; undefined = not found anywhere. */
  readonly source?: McpCredentialSource;
  /** Present when a declared source exists but is unusable (e.g. Keychain item missing). */
  readonly problem?: string;
}

export interface McpCredentialReport {
  readonly statuses: readonly McpCredentialStatus[];
  readonly missingRequired: readonly McpCredentialStatus[];
  readonly missingOptional: readonly McpCredentialStatus[];
  /** Project-local config present but ignored because the CLI does not trust the project. */
  readonly untrustedProjectConfig?: string;
}

/** Keychain seam (tests stub it; production uses the macOS `security` CLI). */
export interface KeychainAccess {
  /** Presence only — attribute lookup, no secret decrypt, no access prompt. */
  exists(service: string, account: string): Promise<boolean>;
  /** Secret read (may show the Keychain's own access prompt for protected items). */
  read(service: string, account: string): Promise<string | undefined>;
}

export const macosKeychain: KeychainAccess = {
  async exists(service, account) {
    if (process.platform !== "darwin") return false;
    try {
      await execFileAsync("security", ["find-generic-password", "-s", service, "-a", account]);
      return true;
    } catch {
      return false;
    }
  },
  async read(service, account) {
    if (process.platform !== "darwin") return undefined;
    try {
      const { stdout } = await execFileAsync("security", ["find-generic-password", "-s", service, "-a", account, "-w"]);
      const v = stdout.replace(/\r?\n$/, "");
      return v.length > 0 ? v : undefined;
    } catch {
      return undefined;
    }
  },
};

/** Secret-free per-server OAuth status from the CLI (`server name → auth_status`), or undefined when unavailable. */
export type McpOAuthStatusProbe = (cmd: { executable: string; args: readonly string[] }, cwd: string) => Promise<ReadonlyMap<string, string> | undefined>;

export const cliOAuthStatusProbe: McpOAuthStatusProbe = async (cmd, cwd) => {
  try {
    const { stdout } = await execFileAsync(cmd.executable, [...cmd.args], { cwd, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return undefined;
    const out = new Map<string, string>();
    for (const e of parsed) {
      if (e && typeof e === "object" && typeof (e as { name?: unknown }).name === "string" && typeof (e as { auth_status?: unknown }).auth_status === "string") {
        out.set((e as { name: string }).name, (e as { auth_status: string }).auth_status);
      }
    }
    return out;
  } catch {
    return undefined;
  }
};

/** CLI auth_status values meaning "no usable OAuth login". */
const OAUTH_MISSING = new Set(["not_logged_in", "notloggedin", "not-logged-in"]);

export interface McpCredentialDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly keychain?: KeychainAccess;
  readonly readText?: (path: string) => Promise<string | undefined>;
  readonly canonicalPath?: (path: string) => Promise<string>;
  readonly platform?: NodeJS.Platform;
  readonly oauthStatus?: McpOAuthStatusProbe;
}

// ── Minimal, secret-free TOML scan ──────────────────────────────────────────
// Only what Codex MCP declarations need: table headers, string/bool scalars,
// and the `[mcp_servers]` inline-table form. Anything else is ignored.

function splitDottedKey(header: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: string | undefined;
  for (const ch of header.trim()) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ".") {
      parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur.trim());
  return parts;
}

function stripComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function scalar(raw: string): string | boolean | undefined {
  const v = raw.trim();
  if (v === "true") return true;
  if (v === "false") return false;
  const m = /^"((?:[^"\\]|\\.)*)"$/.exec(v) ?? /^'([^']*)'$/.exec(v);
  return m ? m[1] : undefined;
}

interface ServerDecl {
  url?: string;
  bearerEnv?: string;
  enabled?: boolean;
  required?: boolean;
}

export interface ParsedCodexConfig {
  readonly servers: ReadonlyMap<string, ServerDecl>;
  /** `[projects."<path>"] trust_level` values. */
  readonly trust: ReadonlyMap<string, string>;
}

export function parseCodexConfig(text: string): ParsedCodexConfig {
  const servers = new Map<string, ServerDecl>();
  const trust = new Map<string, string>();
  let table: string[] = [];
  const decl = (name: string): ServerDecl => {
    let d = servers.get(name);
    if (!d) servers.set(name, (d = {}));
    return d;
  };
  const apply = (d: ServerDecl, key: string, value: string | boolean | undefined): void => {
    if (key === "bearer_token_env_var" && typeof value === "string") d.bearerEnv = value;
    else if (key === "url" && typeof value === "string") d.url = value;
    else if (key === "enabled" && typeof value === "boolean") d.enabled = value;
    else if (key === "required" && typeof value === "boolean") d.required = value;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[[")) {
      table = ["<array>"];
      continue;
    }
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      table = splitDottedKey(header[1]!);
      if (table[0] === "mcp_servers" && table.length === 2) decl(table[1]!);
      continue;
    }
    const kv = /^("[^"]*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!.replace(/^["']|["']$/g, "");
    const rawValue = kv[2]!.trim();
    if (table[0] === "mcp_servers" && table.length === 2) {
      apply(decl(table[1]!), key, scalar(rawValue));
    } else if (table[0] === "mcp_servers" && table.length === 1 && rawValue.startsWith("{")) {
      const d = decl(key);
      for (const m of rawValue.matchAll(/([A-Za-z_]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|true|false)/g)) apply(d, m[1]!, scalar(m[2]!));
    } else if (table[0] === "projects" && table.length === 2 && key === "trust_level") {
      const v = scalar(rawValue);
      if (typeof v === "string") trust.set(table[1]!, v);
    }
  }
  return { servers, trust };
}

/** Parse `NAME=value` lines (no secret ever leaves this function except by explicit key lookup). */
export function parseEnvFile(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2]!.trim();
    if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) v = v.slice(1, -1);
    out.set(m[1]!, v);
  }
  return out;
}

function parseKeychainRef(ref: string): { service: string; account: string } | undefined {
  const i = ref.indexOf("/");
  if (i <= 0 || i === ref.length - 1) return undefined;
  return { service: ref.slice(0, i), account: ref.slice(i + 1) };
}

async function defaultReadText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

async function defaultCanonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

function expandHome(p: string, home: string): string {
  return p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p;
}

async function isProjectTrusted(trust: ReadonlyMap<string, string>, projectPath: string, deps: Required<Pick<McpCredentialDeps, "canonicalPath" | "platform">>): Promise<boolean> {
  const fold = (s: string): string => (deps.platform === "darwin" || deps.platform === "win32" ? s.toLowerCase() : s).replace(/[\\/]+$/, "");
  const want = new Set([fold(projectPath), fold(await deps.canonicalPath(projectPath))]);
  for (const [path, level] of trust) {
    if (level !== "trusted") continue;
    if (want.has(fold(path)) || want.has(fold(await deps.canonicalPath(path)))) return true;
  }
  return false;
}

/**
 * Presence-only preflight. Reads config files and the project's
 * `.env.tooling.local` KEY NAMES; checks Keychain item existence without
 * decrypting. Never returns or logs a secret value.
 */
export async function inspectMcpCredentials(
  files: McpConfigFiles,
  projectPath: string,
  deps: McpCredentialDeps = {},
): Promise<McpCredentialReport> {
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  const readText = deps.readText ?? defaultReadText;
  const keychain = deps.keychain ?? macosKeychain;
  const canonicalPath = deps.canonicalPath ?? defaultCanonical;
  const platform = deps.platform ?? process.platform;

  const homeOverride = files.globalHomeEnvVar ? env[files.globalHomeEnvVar] : undefined;
  const globalFile = homeOverride && isAbsolute(homeOverride) ? join(homeOverride, "config.toml") : expandHome(files.global, home);
  const projectFile = join(projectPath, files.project);

  const globalText = await readText(globalFile);
  const projectText = await readText(projectFile);
  const globalCfg = globalText !== undefined ? parseCodexConfig(globalText) : undefined;

  // Layered like the CLI: project-local overrides global per server, and is
  // only honored for a trusted project.
  const merged = new Map<string, ServerDecl & { file: string }>();
  for (const [name, d] of globalCfg?.servers ?? []) merged.set(name, { ...d, file: globalFile });
  let untrustedProjectConfig: string | undefined;
  if (projectText !== undefined && projectFile !== globalFile) {
    if (await isProjectTrusted(globalCfg?.trust ?? new Map(), projectPath, { canonicalPath, platform })) {
      for (const [name, d] of parseCodexConfig(projectText).servers) {
        const prev = merged.get(name);
        const next: ServerDecl & { file: string } = { ...(prev ?? {}), file: projectFile };
        if (d.bearerEnv !== undefined) next.bearerEnv = d.bearerEnv;
        if (d.url !== undefined) next.url = d.url;
        if (d.enabled !== undefined) next.enabled = d.enabled;
        if (d.required !== undefined) next.required = d.required;
        merged.set(name, next);
      }
    } else if (parseCodexConfig(projectText).servers.size > 0) {
      untrustedProjectConfig = projectFile;
    }
  }

  const toolingFile = join(projectPath, TOOLING_ENV_FILE);
  const toolingText = await readText(toolingFile);
  const tooling = toolingText !== undefined ? parseEnvFile(toolingText) : new Map<string, string>();

  const statuses: McpCredentialStatus[] = [];
  const sorted = [...merged].sort(([a], [b]) => a.localeCompare(b));

  // OAuth servers (URL, no bearer env var): ask the CLI itself, secret-free,
  // whether it holds a login. Only REQUIRED ones can abort startup, so only
  // they are probed. An unavailable probe never blocks (advisory).
  const oauthServers = sorted.filter(([, d]) => d.enabled !== false && d.url && !d.bearerEnv && d.required === true);
  if (oauthServers.length > 0 && files.oauthStatusCommand) {
    const probe = deps.oauthStatus ?? cliOAuthStatusProbe;
    const auth = await probe(files.oauthStatusCommand, projectPath);
    for (const [server, d] of oauthServers) {
      const requirement: McpCredentialRequirement = { server, kind: "oauth", envVar: `${server} OAuth login`, required: true, configFile: d.file };
      const st = auth?.get(server);
      if (st !== undefined && OAUTH_MISSING.has(st.toLowerCase())) {
        statuses.push({ requirement, problem: `not logged in — run \`${files.oauthStatusCommand.executable} mcp login ${server}\` once in ${projectPath}` });
      } else {
        statuses.push({ requirement, source: { kind: "cli-oauth" } });
      }
    }
  }

  for (const [server, d] of sorted) {
    if (d.enabled === false || !d.bearerEnv || !ENV_NAME.test(d.bearerEnv)) continue;
    const requirement: McpCredentialRequirement = { server, kind: "bearer-env", envVar: d.bearerEnv, required: d.required === true, configFile: d.file };
    if ((env[d.bearerEnv] ?? "").length > 0) {
      statuses.push({ requirement, source: { kind: "environment" } });
      continue;
    }
    if ((tooling.get(d.bearerEnv) ?? "").length > 0) {
      statuses.push({ requirement, source: { kind: "tooling-env", file: toolingFile } });
      continue;
    }
    const refRaw = tooling.get(`${d.bearerEnv}${KEYCHAIN_REF_SUFFIX}`);
    if (refRaw !== undefined) {
      const ref = parseKeychainRef(refRaw);
      if (!ref) {
        statuses.push({ requirement, problem: `${d.bearerEnv}${KEYCHAIN_REF_SUFFIX} in ${toolingFile} must be "<keychain-service>/<account>"` });
      } else if (await keychain.exists(ref.service, ref.account)) {
        statuses.push({ requirement, source: { kind: "keychain", service: ref.service, account: ref.account, file: toolingFile } });
      } else {
        statuses.push({ requirement, problem: `Keychain item "${ref.service}" / "${ref.account}" (referenced by ${d.bearerEnv}${KEYCHAIN_REF_SUFFIX} in ${toolingFile}) was not found` });
      }
      continue;
    }
    statuses.push({ requirement });
  }

  return {
    statuses,
    missingRequired: statuses.filter((s) => !s.source && s.requirement.required),
    missingOptional: statuses.filter((s) => !s.source && !s.requirement.required),
    ...(untrustedProjectConfig ? { untrustedProjectConfig } : {}),
  };
}

export class McpCredentialResolveError extends Error {
  constructor(readonly status: McpCredentialStatus, detail: string) {
    super(detail);
    this.name = "McpCredentialResolveError";
  }
}

/**
 * Read the values that must be injected into the child (sources other than
 * the inherited environment). Only the env vars the config actually declares
 * are returned — nothing else from `.env.tooling.local` is ever passed on.
 */
export async function resolveMcpCredentialEnv(
  report: McpCredentialReport,
  deps: McpCredentialDeps = {},
): Promise<Record<string, string>> {
  const readText = deps.readText ?? defaultReadText;
  const keychain = deps.keychain ?? macosKeychain;
  const out: Record<string, string> = {};
  const toolingCache = new Map<string, Map<string, string>>();
  const tooling = async (file: string): Promise<Map<string, string>> => {
    let m = toolingCache.get(file);
    if (!m) toolingCache.set(file, (m = parseEnvFile((await readText(file)) ?? "")));
    return m;
  };
  for (const s of report.statuses) {
    const src = s.source;
    if (!src || src.kind === "environment" || src.kind === "cli-oauth" || out[s.requirement.envVar] !== undefined) continue;
    let value: string | undefined;
    if (src.kind === "tooling-env") value = (await tooling(src.file)).get(s.requirement.envVar);
    else value = await keychain.read(src.service, src.account);
    if (!value) {
      if (!s.requirement.required) continue;
      const where = src.kind === "keychain" ? `Keychain item "${src.service}" / "${src.account}" (access denied or empty)` : `${src.file}`;
      throw new McpCredentialResolveError(s, `could not read ${s.requirement.envVar} from ${where}`);
    }
    out[s.requirement.envVar] = value;
  }
  return out;
}

/** Short, secret-free label for the agent chooser. */
export function missingCredentialLabel(report: McpCredentialReport): string | undefined {
  if (report.missingRequired.length === 0) return undefined;
  const oauth = [...new Set(report.missingRequired.filter((s) => s.requirement.kind === "oauth").map((s) => s.requirement.server))];
  const bearer = report.missingRequired.filter((s) => s.requirement.kind === "bearer-env");
  const vars = [...new Set(bearer.map((s) => s.requirement.envVar))];
  const parts: string[] = [];
  if (vars.length > 0) parts.push(`Needs credential · ${vars.join(", ")} (MCP: ${[...new Set(bearer.map((s) => s.requirement.server))].join(", ")})`);
  if (oauth.length > 0) parts.push(`Needs MCP sign-in · ${oauth.join(", ")}`);
  return parts.join(" · ");
}

/** Actionable, secret-free remediation text for missing MCP credentials. */
export function formatMissingMcpCredentials(cliName: string, projectPath: string, missing: readonly McpCredentialStatus[]): string {
  const lines: string[] = [];
  for (const s of missing) {
    const r = s.requirement;
    lines.push(`  • MCP server "${r.server}" (${r.required ? "required" : "optional"}, declared in ${r.configFile}) needs ${r.envVar}${s.problem ? ` — ${s.problem}` : " — not found"}.`);
  }
  const bearer = missing.filter((s) => s.requirement.kind === "bearer-env");
  const oauth = missing.filter((s) => s.requirement.kind === "oauth");
  if (oauth.length > 0) {
    lines.push(
      `  Fix: sign in once (browser OAuth; ${cliName} stores and refreshes the login itself — no token is copied or injected):`,
      ...oauth.map((s) => `    cd ${JSON.stringify(projectPath)} && codex mcp login ${s.requirement.server}`),
    );
  }
  if (bearer.length === 0) return lines.join("\n");
  const vars = [...new Set(bearer.map((s) => s.requirement.envVar))];
  const v = vars[0]!;
  const tooling = join(projectPath, TOOLING_ENV_FILE);
  lines.push(
    "  Fix with ONE of (existing mechanisms; nothing is copied into CONTINUUM):",
    `    1. Reference an existing macOS Keychain item — add to ${tooling} (gitignored):`,
    `         ${v}${KEYCHAIN_REF_SUFFIX}=<keychain-service>/<account>`,
    `       CONTINUUM reads it at launch and passes it only to ${cliName}.`,
    `    2. Put the value itself in ${tooling} as ${v}=… (keep that file gitignored).`,
    `    3. Export ${v} in the environment that starts CONTINUUM.`,
    `  Or disable the server for this project (enabled = false) if you don't need it.`,
  );
  return lines.join("\n");
}
