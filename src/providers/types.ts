/**
 * Provider contract — the shared shape every provider (Claude, DeepSeek,
 * and later Gemini/Codex/local models) implements. Nothing in CONTINUUM's
 * runtime should need to know which concrete provider it's talking to;
 * it should only need this contract plus a ProviderRegistry lookup.
 *
 * Design note: this is deliberately data-first. `ProviderProfile` is plain,
 * serializable, secret-free data (safe to log/inspect as-is). Behavior
 * (auth header construction, CLI launch planning) lives in a separate
 * `ProviderAdapter` that *holds* a profile rather than a profile that
 * *is* an adapter — so profiles can be diffed/tested/displayed without
 * dragging code along, matching the brief's request for "a clean provider
 * contract/config rather than hardcoded switch statements."
 */

import type { SecretRef } from "./secrets.js";

// ── Wire protocol ──────────────────────────────────────────────────────
//
// The protocol CONTINUUM's own adapter speaks when making a direct API call
// to this provider (used by e.g. a native LLMRunner). This is distinct from
// how a coding-agent CLI is *launched* against the provider (see
// CliLaunchAdapter below) — DeepSeek's CLI-launch path routes through the
// Tencent proxy pretending to be Anthropic's wire shape (the existing,
// intentional "impersonation trick"), while DeepSeek's own native API,
// which is what a direct LLMRunner call would use, is OpenAI-compatible.
// Those are two different concerns and must not be collapsed into one field.
export type Protocol = "anthropic-messages" | "openai-compatible";

/**
 * Billing class used for automatic API routing and provider status. `free`
 * must mean a hard-stop free allocation (exhaustion stops the account from
 * spending); `trial` is limited credits or promotional usage that may convert
 * to paid; `paid` is metered spend.
 */
export type ProviderBillingClass = "free" | "trial" | "paid";

// ── Auth ────────────────────────────────────────────────────────────────

/** Sent as `x-api-key` (Anthropic-style) using a resolved SecretRef. */
export interface ApiKeyAuth {
  readonly kind: "api-key";
  readonly secret: SecretRef;
}

/** Sent as `Authorization: Bearer <token>` using a resolved SecretRef. */
export interface BearerTokenAuth {
  readonly kind: "bearer-token";
  readonly secret: SecretRef;
}

/**
 * No secret is held by CONTINUUM at all — the provider is reached through
 * an already-authenticated CLI session (e.g. `claude` after its own
 * interactive login). Matches the existing native-Claude launcher path,
 * which deliberately clears every Tencent/proxy env var rather than
 * injecting a key.
 */
export interface CliSessionAuth {
  readonly kind: "cli-session";
  readonly note?: string;
}

/**
 * Reached through the Tencent MemoryProxy rather than directly. The secret
 * resolved here is the proxy-local admin/user key (`x-tdai-user-key`
 * equivalent), NOT the upstream provider's own API key — the proxy holds
 * that separately server-side (see MemoryProxy R-8: `${PROXY_UPSTREAM_API_KEY}`).
 */
export interface ProxyRoutedAuth {
  readonly kind: "proxy-routed";
  readonly secret: SecretRef;
  /** The proxy base URL this provider is reached through, e.g. `http://127.0.0.1:8096`. */
  readonly proxyBaseUrl: string;
}

/**
 * No credential at all — the provider needs none (a CONTINUUM-managed local
 * inference server on loopback). Unlike `cli-session`, a direct API call is
 * fully supported: it simply carries no auth header.
 */
export interface NoAuth {
  readonly kind: "none";
  readonly note?: string;
}

export type AuthStrategy = ApiKeyAuth | BearerTokenAuth | CliSessionAuth | ProxyRoutedAuth | NoAuth;

// ── Model mapping ─────────────────────────────────────────────────────

/**
 * Logical alias -> real provider model id. `default` is required; other
 * aliases are provider-specific (e.g. "fast", "reasoning"). Mirrors the
 * shape already proven in MemoryProxy's `upstream.agents[<name>]` config
 * table, generalized to a first-class type instead of ad hoc YAML.
 */
export interface ModelMapping {
  readonly default: string;
  readonly aliases?: Readonly<Record<string, string>>;
}

// ── Promotional availability ────────────────────────────────────────────

/**
 * A temporary/limited-time promotional state (e.g. "free preview").
 * `until` is OPTIONAL and only ever carries an authoritative end timestamp
 * from the upstream source — when the exact end date is unknown it is
 * omitted rather than guessed, and the promo reads as "limited time".
 * Automatic preference routing never depends on a guessed date: it follows
 * current provider usability (plus `until`, only when one was authoritatively
 * declared). An expired promo is no longer advertised or auto-preferred, but
 * the provider remains explicitly selectable (it may simply become paid).
 */
export interface PromoInfo {
  /** Authoritative end timestamp (ISO) — optional; omit when the exact end date is not known. */
  readonly until?: string;
  readonly note: string;
}

// ── Capabilities ─────────────────────────────────────────────────────

export type ThinkingSupport = "none" | "supported" | "extended";
export type PromptCacheMode = "none" | "anthropic-explicit" | "openai-automatic";

/**
 * What a provider can actually do, stated explicitly rather than assumed.
 * Consumed by later phases (Prompt Cache Intelligence, Token Manager) —
 * kept flat and honest here; unsupported capabilities are never faked.
 */
export interface ProviderCapabilities {
  readonly protocol: Protocol;
  readonly thinking: ThinkingSupport;
  readonly tools: boolean;
  readonly promptCache: PromptCacheMode;
  /** Whether a CLI binary integration exists in CONTINUUM today (not just in principle). */
  readonly cliAvailable: boolean;
  /** Advertised context window, when known. Omitted rather than guessed. */
  readonly contextWindowTokens?: number;
  readonly notes?: string;
}

// ── Environment ownership ──────────────────────────────────────────────

/**
 * Which environment variables this provider's CLI-launch path sets. Lets a
 * launcher clear exactly what a provider declares instead of the current
 * Tencent launcher's one big shared pattern-list (see
 * CONTINUUM_ARCHITECTURE.md, CLI/Launcher section).
 */
export interface EnvironmentOwnership {
  readonly owns: readonly string[];
}

// ── Native context delivery (data, not behavior) ─────────────────────────
//
// How a native coding-agent CLI receives the assembled CONTINUUM context
// (task objective + session-maintenance + handoff/resume state + repo map +
// recalled memory). Declared on the profile so the adapter renders the
// context into the CLI's own injection surface without switching on provider
// id. This is the missing half the dogfood audit found: `prepareLaunch` built
// the rendered context but discarded it for every native CLI launch.

/**
 * Claude Code family (native Claude + DeepSeek-proxy-routed): the task goal is
 * the positional prompt, and the compact instructions/context are appended
 * via a real, verified system-prompt flag (`claude --append-system-prompt`).
 */
export interface AppendSystemPromptDelivery {
  readonly kind: "append-system-prompt";
  /** The verified CLI flag that appends a system prompt (e.g. `--append-system-prompt`). */
  readonly systemFlag: string;
}

/**
 * Codex: the CLI has no `--system-prompt` flag. Everything — compact
 * instructions/context followed by the task goal — is folded into the single
 * positional `[PROMPT]`. On resume the prompt is appended after
 * `resume <session_id>`.
 */
export interface PromptOnlyDelivery {
  readonly kind: "prompt-only";
}

/**
 * Antigravity (agy): the CLI rejects positional prompts outright
 * (`Error: unexpected argument`) and has no system-prompt flag, but it accepts
 * an initial prompt via `-i/--prompt-interactive` ("Execute the provided
 * prompt and continue in interactive mode"). Everything — compact context
 * followed by the task goal — is folded into that single flag value, and stdin
 * stays inherited so the TUI continues the session after the seed prompt.
 */
export interface InteractiveFlagDelivery {
  readonly kind: "interactive-flag";
  /** Verified CLI flag that seeds an interactive session with a prompt value (e.g. `--prompt-interactive`). */
  readonly flag: string;
}

export type ContextDelivery = AppendSystemPromptDelivery | PromptOnlyDelivery | InteractiveFlagDelivery;

// ── CLI launch descriptor (data, not behavior) ──────────────────────────
//
// How THIS deployment routes a coding-agent CLI to reach the provider for
// an interactive session — distinct from `protocol`/`baseUrl`/`auth` above,
// which describe a direct API call (e.g. from a native LLMRunner). A
// provider can legitimately use both paths at once: DeepSeek is reached
// directly (openai-compatible) for MemoryCore's own memory-processing
// calls, and via the Tencent proxy's Anthropic-impersonation trick for
// Claude Code CLI sessions. Modeled as data so `createProviderAdapter`
// (adapter.ts) can build a launch plan generically, by switching on *launch
// mechanism kind* (of which there are few and provider-agnostic), never on
// provider identity.

/** Launch the CLI directly against the provider's own native login/session. */
export interface NativeCliLaunch {
  readonly kind: "native";
  readonly executable: string;
  /**
   * Optional Claude-specific config dir name. Only Claude-family CLIs read
   * `CLAUDE_CONFIG_DIR`; a provider whose CLI uses its own config home (e.g.
   * Codex's `~/.codex`) omits this and the launcher injects nothing.
   */
  readonly configDirName?: string;
  /**
   * Native flag that explicitly selects the model at launch (verified: Codex
   * `-m`, agy `--model`). Declared only where the CLI honors an explicit
   * model flag; the adapter emits `[modelFlag, <resolved model id>]` on BOTH
   * fresh and resume launches so an explicitly selected model always reaches
   * the CLI. Absent (Claude/DeepSeek) = the CLI uses its own default/identity,
   * preserving existing behavior.
   */
  readonly modelFlag?: string;
  /**
   * Native flag that launches with all tool permission approvals skipped
   * (verified: agy `--dangerously-skip-permissions`, Codex
   * `--dangerously-bypass-approvals-and-sandbox`). Emitted only when the
   * caller requests `permissionMode: "bypass"`; absent = full-access is
   * unsupported for this provider (the launcher then warns rather than
   * silently running safe). Never emulated via shell tricks or config edits.
   */
  readonly permissionBypassFlag?: string;
  /**
   * Env vars to clear before launch, in case a previous session (a
   * different provider, or a different agent system entirely) left them
   * set and would otherwise silently redirect this one. Mirrors the real
   * Tencent launcher's env-sanitization-before-launch pattern.
   */
  readonly clearEnvVars: readonly string[];
  /** Native-session resume capability (declared as data — see below). */
  readonly nativeResume?: NativeResumeDescriptor;
  /** MCP auto-connect capability (declared as data — see below). */
  readonly mcp?: McpRegistrationDescriptor;
  /** How the CLI receives task + assembled context (declared as data). */
  readonly contextDelivery?: ContextDelivery;
  /** How the CLI receives the CONTINUUM MCP server config at launch (declared as data). */
  readonly mcpLaunch?: McpLaunchSupply;
  /** Optional pre-launch wire-model verification (see `ModelVerifyDescriptor`). */
  readonly modelVerify?: ModelVerifyDescriptor;
}

/**
 * Launch the CLI redirected through the Tencent MemoryProxy, which forwards
 * requests unchanged to the real upstream (see MemoryProxy README: "changes
 * no protocol"). Preserves the existing, intentional
 * `sessionInit.headerAutoSelect.onMismatch: "bypass"` deployment behavior —
 * this descriptor doesn't touch that setting, it just targets the same
 * already-running proxy.
 */
export interface ProxyRoutedCliLaunch {
  readonly kind: "proxy-routed";
  readonly executable: string;
  readonly configDirName: string;
  readonly proxyBaseUrl: string;
  readonly proxyPathSuffix: string;
  readonly proxyUserKeySecret: SecretRef;
  readonly clearEnvVars: readonly string[];
  /**
   * Native flag that launches with all tool permission approvals skipped
   * (verified: Claude Code `--dangerously-skip-permissions`). Same semantics
   * as `NativeCliLaunch.permissionBypassFlag` — a proxy-routed launch still
   * spawns Claude Code (pointed at the proxy), so the same verified flag
   * applies. Emitted only when the caller requests `permissionMode: "bypass"`;
   * absent = full-access unsupported for this route.
   */
  readonly permissionBypassFlag?: string;
  /** Optional supported Claude Code statusline command. */
  readonly statusLineCommand?: string;
  /** Native-session resume capability (declared as data — see below). */
  readonly nativeResume?: NativeResumeDescriptor;
  /** MCP auto-connect capability (declared as data — see below). */
  readonly mcp?: McpRegistrationDescriptor;
  /** How the CLI receives task + assembled context (declared as data). */
  readonly contextDelivery?: ContextDelivery;
  /** How the CLI receives the CONTINUUM MCP server config at launch (declared as data). */
  readonly mcpLaunch?: McpLaunchSupply;
  /** Maps Claude Code's internal model tiers to this provider's own models (see `ModelTierMap` below). */
  readonly modelTierMap?: ModelTierMap;
  /** Optional pre-launch wire-model verification (see `ModelVerifyDescriptor`). */
  readonly modelVerify?: ModelVerifyDescriptor;
}

/**
 * Launch the CLI redirected to a REMOTE Anthropic-compatible endpoint by
 * setting `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` — the same mechanism
 * as proxy-routed, but pointing at a real upstream (e.g. DeepSeek's
 * `https://api.deepseek.com/anthropic`) with the provider's OWN API key rather
 * than a local proxy's user key. This is the direct DeepSeek path that needs
 * no Docker/Tencent/MemoryProxy: CONTINUUM reaches DeepSeek straight through
 * its own Anthropic-compatible endpoint.
 */
export interface RedirectedCliLaunch {
  readonly kind: "redirected";
  readonly executable: string;
  readonly configDirName: string;
  /** Full base URL the CLI is redirected to (includes any path suffix). */
  readonly baseUrl: string;
  /** Secret resolved as `ANTHROPIC_AUTH_TOKEN` (the upstream API key). */
  readonly authTokenSecret: SecretRef;
  readonly clearEnvVars: readonly string[];
  /** Optional supported Claude Code statusline command. */
  readonly statusLineCommand?: string;
  /**
   * Native flag that launches with all tool permission approvals skipped
   * (verified: Claude Code `--dangerously-skip-permissions`). Same semantics
   * as `NativeCliLaunch.permissionBypassFlag` — emitted only when the caller
   * requests `permissionMode: "bypass"`; absent = full-access unsupported.
   */
  readonly permissionBypassFlag?: string;
  /** Native-session resume capability (declared as data — see below). */
  readonly nativeResume?: NativeResumeDescriptor;
  /** MCP auto-connect capability (declared as data — see below). */
  readonly mcp?: McpRegistrationDescriptor;
  /** How the CLI receives task + assembled context (declared as data). */
  readonly contextDelivery?: ContextDelivery;
  /** How the CLI receives the CONTINUUM MCP server config at launch (declared as data). */
  readonly mcpLaunch?: McpLaunchSupply;
  /** Maps Claude Code's internal model tiers to this provider's own models (see `ModelTierMap` below). */
  readonly modelTierMap?: ModelTierMap;
  /**
   * Optional pre-launch check that the wire model still exists upstream
   * (see `ModelVerifyDescriptor`). Declared on the launch so the fail-loudly
   * preflight is data, exactly like every other launch behavior.
   */
  readonly modelVerify?: ModelVerifyDescriptor;
}

// ── Model tier identity (data, not behavior) ────────────────────────────
//
// Claude Code (the binary) has its own internal notion of "opus"/"sonnet"/
// "haiku" tiers plus a subagent default, used both for its visible
// current-model label and for internal calls (subagents, background
// classifiers) it makes on its own. When a `redirected`/`proxy-routed`
// launch points that same binary at a third-party endpoint, those internal
// references still default to Anthropic's own model names unless told
// otherwise — which is how a DeepSeek session can visibly show "Opus 5"
// while actually talking to DeepSeek. `modelTierMap` maps each Claude Code
// tier to one of THIS provider's own `models.default`/`models.aliases`
// entries (resolved through the same `resolveModel` every other model
// reference uses), so the mapping is data, never a hardcoded model string.

export interface ModelTierMap {
  /** Alias resolved for `ANTHROPIC_DEFAULT_OPUS_MODEL` ("default" or a `models.aliases` key). */
  readonly opus?: string;
  /** Alias resolved for `ANTHROPIC_DEFAULT_SONNET_MODEL`. */
  readonly sonnet?: string;
  /** Alias resolved for `ANTHROPIC_DEFAULT_HAIKU_MODEL`. */
  readonly haiku?: string;
  /** Alias resolved for `ANTHROPIC_DEFAULT_FABLE_MODEL` (Claude Code's newest tier, from v2.1.251). */
  readonly fable?: string;
  /** Alias resolved for `CLAUDE_CODE_SUBAGENT_MODEL`. */
  readonly subagent?: string;
}

/**
 * Pre-launch verification that a provider's wire model still exists upstream
 * (declared as data, not behavior). Catches a retired/renamed model — like a
 * free-preview endpoint whose catalog entry vanished — BEFORE a session opens
 * and every prompt fails with "There's an issue with the selected model".
 *
 * `catalogUrl` is fetched as JSON; the model is looked up under `listPath`
 * (a dotted path into the response) at `idField` (default "id"), and the
 * launch proceeds only if found. `bestEffort` controls failure semantics:
 * - `false` (default) — a confirmed absence HARD-fails the launch with
 *   `ModelUnavailableError`; transient failures (network, 429, bad parse)
 *   degrade to proceed, never block.
 * - `true` — even a confirmed absence only warns; used by providers whose
 *   catalog is known to be incomplete, where a hard failure would be worse.
 */
export interface ModelVerifyDescriptor {
  readonly catalogUrl: string;
  /** Dotted path into the catalog JSON to the model-id list (e.g. "data"). */
  readonly listPath: string;
  /** Field name holding the model id within each list entry (default "id"). */
  readonly idField?: string;
  readonly bestEffort?: boolean;
}

export type CliLaunchDescriptor = NativeCliLaunch | ProxyRoutedCliLaunch | RedirectedCliLaunch;

// ── Model discovery (data, not behavior) ────────────────────────────────
//
// How to discover the provider's CURRENT model list from the installed CLI,
// so CONTINUUM exposes exactly what the authenticated CLI supports instead of
// a hardcoded (and drifting) list. Two reliable, local mechanisms exist:
//   - cli-command — a real subcommand that prints the model list (agy `models`).
//   - json-cache  — a JSON cache file the CLI itself maintains (~/.codex/models_cache.json).
// Absent = no live discovery (manifest models only). Discovery is read-only
// and best-effort; any failure degrades to the manifest models, never errors.

export type ModelDiscovery =
  | { readonly kind: "cli-command"; readonly command: readonly string[] }
  | { readonly kind: "json-cache"; readonly path: string };

/** Which launch descriptor a dual-route provider (DeepSeek) uses this run. */
export type LaunchRoute = "direct" | "proxy";

// ── Native session resume (data, not behavior) ───────────────────────────
//
// A provider whose CLI keeps its own native session store can declare how to
// resume a session *by id* and where its session files live, so a generic
// bridge (launcher/runtime) can build resume args and (best-effort) discover
// the most-recent native session id without ever switching on provider id.

/** How a resume invocation is shaped. `flag` → `<flag> <id>`; `subcommand` → `<subcommand> <id>`. */
export type NativeResume =
  | { readonly kind: "flag"; readonly flag: string }
  | { readonly kind: "subcommand"; readonly subcommand: string };

/**
 * Where a provider's native CLI persists session files (read-only, for
 * recent-id discovery). Two storage kinds, discriminated by `kind`:
 *   - "files"  — a directory of session files (Claude `<uuid>.jsonl`, Codex
 *     `rollout-…-<uuid>.jsonl`), discovered by filename + mtime.
 *   - "sqlite" — a SQLite index table holding conversation ids + recency
 *     (Antigravity's `conversation_summaries.db`), discovered by a single
 *     ORDER BY query. No provider id is ever switched on here.
 */
export type NativeSessionStore = NativeFileSessionStore | NativeSqliteSessionStore;

/** File-based session store (Claude/DeepSeek/Codex). */
export interface NativeFileSessionStore {
  readonly kind: "files";
  /** Root directory to scan recursively for session files (may include `~`). */
  readonly rootDir: string;
  /** File extension marking a session file. */
  readonly extension: string;
  /**
   * How to derive the native session id:
   *   - "basename": filename minus extension (Claude's `<uuid>.jsonl`).
   *   - "last-uuid": trailing UUID in the filename (Codex's `rollout-…-<uuid>`).
   *   - "session-meta": read the canonical id from a JSONL record's payload
   *     (proven for Codex: `payload.session_id`), falling back to last-uuid.
   */
  readonly idFrom: "basename" | "last-uuid" | "session-meta";
  /** For idFrom "session-meta": the JSONL record `type` holding the canonical id. */
  readonly metaRecordType?: string;
  /** For idFrom "session-meta": the payload field holding the canonical id. */
  readonly metaPayloadField?: string;
}

/**
 * SQLite session store (Antigravity). The provider's own session index is a
 * SQLite table; the most-recent conversation id is the single row with the
 * greatest recency column. Read-only and best-effort: any read failure yields
 * `undefined` (the launcher then falls back to the resume brief).
 */
export interface NativeSqliteSessionStore {
  readonly kind: "sqlite";
  /** Path to the SQLite database file (may include `~`). */
  readonly dbPath: string;
  /** Table holding one row per conversation. */
  readonly table: string;
  /** Column holding the stable conversation id accepted by the resume flag. */
  readonly idColumn: string;
  /** Column used for recency ordering (lexicographically sortable datetime). */
  readonly mtimeColumn: string;
}

export interface NativeResumeCapability {
  readonly supported: true;
  readonly resume: NativeResume;
  readonly sessionStore: NativeSessionStore;
  /**
   * When the CLI supports setting a new session's id explicitly (e.g. Claude
   * Code `--session-id <uuid>`), the flag to use for a deterministic native
   * session id. Absent = the CLI generates its own id (Codex) → store-scan.
   */
  readonly sessionIdFlag?: string;
}
export interface NativeResumeUnsupported {
  readonly supported: false;
}
export type NativeResumeDescriptor = NativeResumeCapability | NativeResumeUnsupported;

// ── MCP auto-connect (data, not behavior) ─────────────────────────────────
//
// A provider whose CLI can register an external MCP server declares that the
// CONTINUUM `continuum-mcp` stdio server may be auto-registered for it. The
// registration command shape is identical across Claude and Codex
// (`<cli> mcp add <name> -- <command>...`), so this is just a capability flag
// + server name, never a provider-id switch.

export interface McpRegistrationCapability {
  readonly supported: true;
  /** MCP server name used in `<cli> mcp add <name> ...`. */
  readonly serverName: string;
}
export interface McpRegistrationUnsupported {
  readonly supported: false;
}
export type McpRegistrationDescriptor = McpRegistrationCapability | McpRegistrationUnsupported;

// ── MCP launch supply (data, not behavior) ────────────────────────────────
//
// How a native CLI receives the CONTINUUM `continuum-mcp` server config at
// launch time, so `session_update`/`session_state` are available in BOTH
// interactive and headless/SDK modes. Claude-family CLIs load project-scoped
// MCP only when trusted interactively — in SDK/headless mode they skip it —
// so they must be handed the server explicitly via a real, verified flag.
// Codex reads its own global `~/.codex/config.toml` (registered there), so it
// needs no launch flag.

/** Claude Code family: pass the server config explicitly via `--mcp-config <json>`. */
export interface McpLaunchFlagSupply {
  readonly kind: "mcp-config-flag";
  /** The verified CLI flag that loads MCP servers (e.g. `--mcp-config`). */
  readonly flag: string;
}

/**
 * Config files a `global-config` CLI reads MCP servers from. Used only for
 * the secret-free MCP credential preflight (see launcher/mcp-credentials.ts):
 * servers declaring `bearer_token_env_var` need that env var at startup.
 */
export interface McpConfigFiles {
  /** Global config path (`~` expanded), e.g. `~/.codex/config.toml`. */
  readonly global: string;
  /** Env var that relocates the global config dir (its `config.toml` is used), e.g. `CODEX_HOME`. */
  readonly globalHomeEnvVar?: string;
  /** Project-relative config path, honored only for projects the CLI trusts, e.g. `.codex/config.toml`. */
  readonly project: string;
  /**
   * Secret-free command that prints `[{ name, auth_status }]` JSON for the
   * configured MCP servers (Codex: `codex mcp list --json`). Used to detect a
   * required OAuth MCP server that is not logged in. Absent = not checked.
   */
  readonly oauthStatusCommand?: { readonly executable: string; readonly args: readonly string[] };
}

/** Codex: MCP is read from the CLI's own global config; no launch flag needed. */
export interface McpLaunchGlobalSupply {
  readonly kind: "global-config";
  /** When declared, the launcher preflights MCP bearer-token env vars these files require. */
  readonly configFiles?: McpConfigFiles;
}

export type McpLaunchSupply = McpLaunchFlagSupply | McpLaunchGlobalSupply;

// ── Provider profile (pure data) ────────────────────────────────────────

export interface ProviderProfile {
  readonly id: string;
  /**
   * Historical ids this provider was previously registered under. Registry
   * lookups for an alias resolve to this profile (so old persisted provider /
   * session ids keep working after a rename), while `listIds()` reports
   * canonical ids only.
   */
  readonly idAliases?: readonly string[];
  readonly displayName: string;
  readonly protocol: Protocol;
  readonly baseUrl: string;
  readonly auth: AuthStrategy;
  readonly models: ModelMapping;
  readonly capabilities: ProviderCapabilities;
  readonly environment: EnvironmentOwnership;
  readonly cliLaunch: CliLaunchDescriptor;
  /** Live model-list discovery from the installed CLI (see `ModelDiscovery`). Absent = manifest models only. */
  readonly modelDiscovery?: ModelDiscovery;
  /**
   * Optional alternative proxy-routed launch descriptor for providers that
   * support BOTH a direct remote endpoint and an optional local proxy
   * (DeepSeek's optional Tencent MemoryProxy mode). Absent for providers
   * with a single launch path. Selected at runtime via `route: "proxy"`.
   */
  readonly proxyCliLaunch?: ProxyRoutedCliLaunch;
  /** Optional temporary/promotional state (e.g. limited-time free). See `PromoInfo`. */
  readonly promo?: PromoInfo;
  /**
   * Billing class used by automatic API failover. Unknown/omitted providers
   * are treated as paid, so adding a manifest can never silently enable
   * automatic spend. `free` = hard-stop free tier; `trial` = limited credits /
   * promotional free usage that may convert to paid; `paid` = metered spend.
   * A temporary free offer should still be declared `free`;
   * `promo.until` determines when it stops being eligible as free.
   */
  readonly billing?: ProviderBillingClass;
  /**
   * Whether this provider may join the automatic free-only pool. Defaults to
   * `true` when `billing` is `free`. A provider whose free tier cannot be
   * proven to hard-stop for the configured credential (e.g. an account that
   * might be on a billed plan, or a credit system that can convert to paid)
   * declares `false` so it is only reached under explicit paid-fallback
   * policy — never silently auto-picked as free.
   */
  readonly freeOnlyEligible?: boolean;
  /**
   * Secret-free static headers sent on every direct API request (e.g. a
   * version/contract header like `x-github-api-version`). Values are literal
   * manifest data, never credentials.
   */
  readonly staticHeaders?: Readonly<Record<string, string>>;
  /**
   * Non-secret endpoint path parameters: `{ paramName: envVarName }`. `baseUrl`
   * may reference `{paramName}` placeholders, resolved from the environment at
   * request time (never a stored secret). A missing required param makes the
   * provider unusable, surfaced as a config error, never a guessed value.
   */
  readonly endpointParams?: Readonly<Record<string, string>>;
  /**
   * True when the provider declares BOTH a coding-agent CLI harness and a
   * direct-API harness: the CLI harness is preferred, and the generic API
   * agent is selected instead when the CLI executable is unavailable. Never
   * fakes the CLI path — an unavailable executable selects the API harness
   * honestly via usability.
   */
  readonly apiFallback?: boolean;
  /**
   * Declares that this provider is backed by a local inference server
   * CONTINUUM manages (health-check → reuse → auto-start → stop). Provider-
   * agnostic: the lifecycle engine (`src/local-service/`) consumes only the
   * resolved descriptor, never a provider id. Absent = remote/CLI provider,
   * lifecycle untouched.
   */
  readonly localService?: LocalServiceProfile;
}

/**
 * Declarative managed-local-server spec (post-manifest form). `host`/`port`
 * default from the provider's own `baseUrl`; `${model}` / `${host}` / `${port}`
 * placeholders in `args`/`cwd` are substituted at resolution time. The server
 * is always spawned as `command` + `args` (never a shell string).
 */
export interface LocalServiceProfile {
  /** Executable to spawn — absolute path or a PATH-resolvable name. */
  readonly command: string;
  /** Arguments, passed verbatim (supports `${model}`/`${host}`/`${port}`). */
  readonly args: readonly string[];
  /** Bind/probe host. Default: the baseUrl host, else 127.0.0.1 (localhost). */
  readonly host?: string;
  /** Listen/probe port. Default: the baseUrl port, else 8080. */
  readonly port?: number;
  /** Readiness path. Default: `<baseUrl path>/models` (e.g. `/v1/models`). */
  readonly healthPath?: string;
  /** Seconds to wait for readiness after a fresh spawn. Default 120. */
  readonly startupTimeoutSec?: number;
  /** Working directory for the spawned server. */
  readonly cwd?: string;
  /** Extra non-secret environment for the spawned server. */
  readonly env?: Readonly<Record<string, string>>;
  /** Model id/path passed as `${model}`. Default: `models.default`. */
  readonly model?: string;
}

// ── CLI launch adapter ──────────────────────────────────────────────────

export interface CliLaunchContext {
  /** Working directory the CLI will be launched in. */
  readonly workingDir: string;
  /** Logical model alias to resolve (defaults to "default"). */
  readonly modelAlias?: string;
  /** Optional project/task identity, when the provider's launch path uses it (e.g. proxy-routed). */
  readonly project?: {
    readonly teamId?: string;
    readonly agentId?: string;
    readonly taskId?: string;
  };
  /**
   * Inject an env-map for resolving launch secrets (e.g. a proxy user key
   * stored in a credential backend), instead of the process environment.
   * Falls back to `process.env` for any var not present here. This is what
   * lets the launcher source deepseek's proxy key from CredentialManager
   * rather than requiring a manual `export`.
   */
  readonly secrets?: Readonly<Record<string, string>>;
  /** When set, resume the provider's native session with this id (builds resume args). */
  readonly resumeNativeSessionId?: string;
  /** When set (and the provider declares a `sessionIdFlag`), set a deterministic native session id for a fresh launch. */
  readonly setSessionId?: string;
  /**
   * The task objective, delivered as the CLI's prompt argument (or folded into
   * it, per the profile's `contextDelivery`). Secret-free session goal text.
   */
  readonly taskPrompt?: string;
  /**
   * The compact, already-budgeted CONTINUUM context (session-maintenance +
   * handoff/resume + repo map + recalled memory), delivered per the profile's
   * `contextDelivery` mechanism. Secret-free by construction.
   */
  readonly contextSystem?: string;
  /**
   * Secret-free MCP server config (JSON) to hand the CLI via its declared
   * `mcpLaunch` flag, e.g. `{"mcpServers":{"continuum":{...}}}`. Generated by
   * the launcher from the existing `continuum-mcp` server command — never a
   * literal credential.
   */
  readonly mcpConfig?: string;
  /**
   * For dual-route providers (DeepSeek): which launch descriptor to use.
   * "proxy" selects the profile's `proxyCliLaunch` (optional Tencent mode);
   * anything else (or absent) uses the primary `cliLaunch` (direct mode).
   */
  readonly route?: LaunchRoute;
  /**
   * "bypass" emits the launch descriptor's declared native full-access flag;
   * "safe" keeps normal approval prompts (and a bare adapter call with no
   * `permissionMode` emits no bypass flag either). The launcher always passes
   * an explicit value — it resolves explicit caller choice > the global
   * bypass default before building the plan.
   */
  readonly permissionMode?: "safe" | "bypass";
  /**
   * Model ids the installed CLI currently supports (from the profile's
   * `modelDiscovery`), so a live model id (e.g. `gemini-3.6-flash-high`)
   * resolves through `resolveModel` without the manifest-alias check while
   * typos of *aliases* still fail loudly.
   */
  readonly knownModelIds?: ReadonlySet<string>;
}

/** A fully-resolved plan for launching a coding-agent CLI against this provider. */
export interface CliLaunchPlan {
  readonly executable: string;
  readonly args: readonly string[];
  /**
   * Env vars to SET for the launched process. Values here are resolved
   * secrets/config, exactly as the real launcher already sets
   * `$env:ANTHROPIC_AUTH_TOKEN` etc. — expected to hold real values for the
   * child process's own use. Callers must not log or print this object.
   */
  readonly env: Readonly<Record<string, string>>;
  /** Env vars to clear from the inherited shell before launch (leakage prevention). */
  readonly clearEnvVars: readonly string[];
  readonly configDir?: string;
}

// ── Provider adapter (behavior) ─────────────────────────────────────────

/**
 * The behavioral surface CONTINUUM's runtime actually calls. Holds a
 * profile rather than extending it, so profile data stays serializable and
 * adapter behavior stays testable in isolation.
 */
export interface ProviderAdapter {
  readonly profile: ProviderProfile;

  /**
   * Resolve a logical model alias ("default" if omitted) to a real model id.
   * `knownIds` (the installed CLI's live model ids, from `modelDiscovery`)
   * additionally accepts any exact id in that set, so a live-discovered model
   * passes through while unknown aliases still throw `UnknownModelAliasError`.
   */
  resolveModel(alias?: string, knownIds?: ReadonlySet<string>): string;

  /**
   * Resolve which launch descriptor this provider uses for a given route.
   * "proxy" returns `profile.proxyCliLaunch` when the provider declares one;
   * otherwise (or when absent) the primary `profile.cliLaunch` is returned.
   */
  resolveCliLaunch(route?: LaunchRoute): CliLaunchDescriptor;

  /**
   * Build auth headers for a DIRECT API call to this provider (used by a
   * native LLMRunner-style caller, not by CLI launching). Resolves secrets
   * internally — the returned headers are the only place a real credential
   * value should ever end up, and only in memory, never logged. `env`
   * overrides `process.env` as the secret-resolution source (the launcher
   * passes the launch plan's resolved env so a credential from the OS store
   * reaches the in-process API runner).
   */
  buildAuthHeaders(env?: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>>;

  /** Build a launch plan for routing a coding-agent CLI through this provider. */
  buildCliLaunchPlan(ctx: CliLaunchContext): CliLaunchPlan;

  getCapabilities(): ProviderCapabilities;
}
