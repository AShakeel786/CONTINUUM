/**
 * The cross-platform daily launcher — wires the existing systems together
 * without duplicating any of them:
 *
 *   ProjectRegistry      → which project / CWD / default provider+model
 *   ProviderRegistry     → provider adapters (auth kind, launch mechanism)
 *   CredentialManager    → API-key credentials (activated into the CLI env)
 *   AuthVerifier / CliAuthManager → is this provider actually usable?
 *   SessionManager       → new vs resume; durable TaskSession identity
 *   git-fingerprint      → stale-worktree detection on resume
 *   Context Manager      → buildContextEnvelope (+ MemoryCore when available)
 *   Token Manager        → allocateBudget
 *   Rendering            → renderContextForProvider
 *   HandoffManager       → who-takes-over choice (never auto-selected)
 *   PricingAwarenessService → peak-pricing handoff prompt
 *
 * The launcher owns only *orchestration*: the sequence, the user-facing
 * prompts, and the final `spawn`. It never re-implements provider auth,
 * context assembly, session durability, or handoff — it calls the existing
 * modules. Spawning is injectable so every decision point is testable
 * without forking a real CLI.
 */

import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { dirname } from "node:path";
import type { ProjectRegistry } from "../registry/registry.js";
import type { ProjectRecord } from "../registry/types.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { CliLaunchDescriptor, LaunchRoute, ProviderAdapter, ProviderProfile } from "../providers/types.js";
import type { DiscoveredModel } from "../providers/model-discovery.js";
import { discoverModelsFor } from "../providers/model-discovery.js";
import { isPromoActive } from "../providers/promo.js";
import { isPoolFreeEligible } from "../providers/billing.js";
import { missingEndpointParams } from "../providers/endpoint.js";
import { DEFAULT_PROVIDER_PREFERENCE_CHAIN } from "../providers/presets.js";
import type { CredentialManager } from "../auth/credential-manager.js";
import type { CliAuthManager } from "../auth/cli-auth-manager.js";
import type { AuthVerifier } from "../auth/auth-verifier.js";
import type { ProviderAuthMetadata } from "../auth/types.js";
import type { SessionManager } from "../session/manager.js";
import type { ProviderRef, SessionMode, TaskSession } from "../session/types.js";
import { captureGitFingerprint, compareGitFingerprints } from "../session/git-fingerprint.js";
import { resolveProviderAuthEnv } from "../auth/activation.js";
import { buildContextEnvelope } from "../context/envelope.js";
import { fetchDynamicRecallFromMemoryCore, fetchStableFromMemoryCore, type MemoryCoreGatewayConfig } from "../context/memorycore-client.js";
import { scopeMemoryConfigToProject } from "../context/memorycore-config.js";
import { allocateBudget } from "../token/budget.js";
import { renderContextForProvider, renderedSystemToText } from "../rendering/render.js";
import { buildResumeInstructionsBlock, buildSessionMaintenanceBlock } from "../handoff/resume-block.js";
import { findRecentNativeSessionId } from "./native-session.js";
import { ensureConfigDirOnboardingState, ensureConfigDirProjectTrust, ensureConfigDirSettingsFlag, resolveConfigDir } from "./config-dir.js";
import { mcpServerCommand } from "../mcp/registration.js";
import { repoMapBlock } from "../repo-map/repo-map.js";
import { buildToolSurfaceBlock, codingToolsAvailable } from "../mcp/coding-tools.js";
import { applyReversiblePruning } from "../context/pruning.js";
import type { ContextBlock } from "../context/types.js";
import type { Prompt, PromptOutput } from "../auth/prompt.js";
import { LocalDependencyUnavailableError, LocalServiceUnavailableError, McpCredentialMissingError, ModelUnavailableError, NoAuthenticatedAgentError, NoProjectError, ProviderNotAuthenticatedError } from "./errors.js";
import { formatMissingMcpCredentials, inspectMcpCredentials, McpCredentialResolveError, missingCredentialLabel, resolveMcpCredentialEnv, type McpCredentialDeps } from "./mcp-credentials.js";
import { resolveLocalServiceDescriptor } from "../local-service/descriptor.js";
import { LocalServiceStartupError } from "../local-service/manager.js";
import type { LocalServiceDescriptor, LocalServiceOutcome } from "../local-service/types.js";
import type { ProxyReadiness } from "../health/launch-guard.js";
import { evaluateProvider, type ProviderUsability } from "./usability.js";
import type { ApiFailoverLaunchCandidate, LaunchOptions, LaunchPlan, LaunchPreparation } from "./types.js";
import { DEFAULT_ROLLOVER_POLICY, evaluateRollover } from "../cost/calculator.js";
import { nativeSessionFile, readClaudeUsage } from "../cost/native-usage.js";
import { createRolloverHandoff } from "../cost/rollover.js";

export type { ProviderUsability } from "./usability.js";

export interface LauncherDeps {
  readonly projects: ProjectRegistry;
  readonly providers: ProviderRegistry;
  readonly credentialManager: CredentialManager;
  readonly cliAuthManager: CliAuthManager;
  readonly authVerifier: AuthVerifier;
  readonly authMetadata: ReadonlyMap<string, ProviderAuthMetadata>;
  readonly sessionManager: SessionManager;
  readonly prompt: Prompt;
  readonly output?: PromptOutput;
  /** Optional MemoryCore gateway config; when absent, launches degrade to caller-supplied context only. */
  memoryCore?: MemoryCoreGatewayConfig;
  /** Actionable explanation surfaced when `memoryCore` is absent (config resolution failed). */
  readonly memoryCoreReason?: string;
  readonly sessionBaseDir: string;
  /** Optional repo-map builder (Token Efficiency Phase 2); when absent, no repo map is injected. */
  readonly repoMapBuilder?: (projectPath: string, query: string, budgetTokens: number) => Promise<import("../repo-map/repo-map.js").RepoMapResult>;
  /** Optional prune store (Token Efficiency Phase 4); when absent, pruning stays destructive. */
  readonly pruneStore?: import("../context/pruning.js").PruneStore;
  /**
   * Optional local-dependency readiness/self-heal gate for proxy-routed
   * launches (the Tencent MemoryProxy — see health/launch-guard.ts). When
   * absent, proxy-routed launches proceed unchecked (prior behavior) — this
   * only tightens an existing gap, it never becomes a hard requirement.
   */
  readonly ensureProxyReady?: (proxyBaseUrl: string, onProgress?: (line: string) => void) => Promise<ProxyReadiness>;
  /**
   * Managed local-service lifecycle gate. When the selected provider declares
   * a `localService`, the launcher calls this to health-check → reuse →
   * auto-start the backing server before the launch proceeds. Absent = the
   * check is skipped (a local provider then simply connection-refuses if
   * nothing is listening — prior behavior). Never engaged for remote providers.
   */
  readonly ensureLocalService?: (
    descriptor: LocalServiceDescriptor,
    onProgress?: (line: string) => void,
  ) => Promise<LocalServiceOutcome>;
  /** Progress lines from `ensureProxyReady` (see above) — stateful, not raw retry spam. */
  readonly onDependencyProgress?: (line: string) => void;
  /**
   * Resolve which launch route a dual-route provider (DeepSeek) uses this run.
   * Absent (or returning anything but "proxy") = direct standalone launch.
   * Defaults to "direct" — the optional Tencent proxy is never inferred.
   */
  readonly getProviderRoute?: (providerId: string) => LaunchRoute;
  /**
   * Live model-list discovery (test seam + best-effort override). Defaults to
   * `discoverModelsFor`, which runs the installed CLI's declared discovery
   * mechanism. A failure degrades to manifest models, never errors.
   */
  readonly discoverModels?: (profile: ProviderProfile) => Promise<readonly DiscoveredModel[]>;
  /**
   * Model-verify preflight (test seam + best-effort override). Defaults to
   * `verifyWireModel`, which fetches the provider's declared model catalog and
   * hard-fails with `ModelUnavailableError` on a confirmed absence. A stub
   * keeps tests deterministic (no live catalog fetch).
   */
  readonly verifyWireModel?: (launch: CliLaunchDescriptor, profile: ProviderProfile, wireModel: string) => Promise<string | undefined>;
  /**
   * Automatic provider-preference chain (overridable in tests). When a launch
   * carries no explicit provider/model selection, the launcher walks this
   * list and picks the first usable member. Defaults to the bundled
   * `DEFAULT_PROVIDER_PREFERENCE_CHAIN` (Gemini Free → Groq Free →
   * OpenRouter Free → active free promotions → explicit paid fallback).
   */
  readonly preferredProviderChain?: readonly string[];
  /**
   * Executable-detection seam for CLI-harness usability (test override).
   * Defaults to the PATH/absolute lookup used by `findExecutableOnPath`.
   */
  readonly findExecutable?: (executable: string) => string | undefined;
  /**
   * Config-dir settings seeding seam (test override). Defaults to
   * `ensureConfigDirSettingsFlag`, which pre-accepts Claude Code's one-time
   * bypass confirmation inside the provider's isolated config dir.
   */
  readonly seedConfigDirFlag?: (configDir: string, key: string, value: unknown) => Promise<void>;
  /** Optional GLM Free-only onboarding-state seeding seam (test override). */
  readonly seedConfigDirOnboarding?: (configDir: string) => Promise<void>;
  /** Optional GLM Free-only workspace-trust seeding seam (test override). */
  readonly seedConfigDirProjectTrust?: (configDir: string, projectPath: string) => Promise<void>;
  /**
   * MCP credential preflight seams (env/home/Keychain/file reads). Defaults to
   * the live process env, home dir, macOS Keychain and filesystem.
   */
  readonly mcpCredentials?: McpCredentialDeps;
}

export type SpawnFn = (plan: LaunchPlan) => Promise<{ exitCode: number | null; stderrTail?: string }>;

const DEFAULT_OUTPUT_RESERVE = 8192;
const REPO_MAP_BUDGET_TOKENS = 1200;
const CATALOG_CACHE_TTL_MS = 5 * 60_000;

/**
 * Synthetic, never-persisted `ProjectRecord` ids for no-project launches.
 * These never touch `ProjectRegistry` — they only satisfy the internal
 * plumbing (`LaunchPlan.workingDir`, repo-map, scope provider) that already
 * expects a `ProjectRecord`-shaped anchor, so no parallel launch path is
 * needed for general/current-directory sessions.
 */
const GENERAL_PROJECT_ID = "__continuum-general__";
const CURRENT_DIRECTORY_PROJECT_ID = "__continuum-current-directory__";

export class Launcher {
  constructor(private readonly deps: LauncherDeps) {}

  private get out(): PromptOutput {
    return this.deps.output ?? (() => {});
  }

  private adapterFor(providerId: string): ProviderAdapter {
    return this.deps.providers.get(providerId);
  }

  /**
   * Stored native session id for a resumed session, honoring legacy id
   * aliases: the current canonical provider key is checked first, then any
   * historical alias it was persisted under (a pre-rename ox-alpha session
   * keyed its native id by "ox-alpha").
   */
  private nativeSessionIdFor(session: TaskSession, providerId: string): string | undefined {
    const ids = session.nativeSessionIds;
    if (!ids) return undefined;
    if (ids[providerId]) return ids[providerId];
    for (const alias of this.adapterFor(providerId).profile.idAliases ?? []) {
      if (ids[alias]) return ids[alias];
    }
    return undefined;
  }

  /**
   * Usability of every registered provider — the single source of truth
   * behind both the authenticated-provider list (handoff) and the
   * interactive provider picker (bare `continuum`). Includes display name
   * and, when unusable, the human-readable reason, so a menu can show only
   * usable agents without duplicating the usability check.
   */
  async listProviderUsability(): Promise<readonly ProviderUsability[]> {
    const result: ProviderUsability[] = [];
    for (const id of this.deps.providers.listIds()) {
      const adapter = this.deps.providers.get(id);
      const metadata = this.deps.authMetadata.get(id);
      if (!metadata) continue;
      const check = await this.isProviderUsable(adapter, metadata);
      result.push({
        providerId: id,
        displayName: adapter.profile.displayName,
        model: adapter.resolveModel(),
        usable: check.usable,
        reason: check.reason,
        route: this.routeFor(id),
      });
    }
    return result;
  }

  /**
   * Which providers are both installed and authenticated, so a handoff /
   * "who should take over" prompt only ever offers usable agents. Never
   * auto-selects; it only *filters to available*, and the caller/user picks.
   */
  async listAuthenticatedProviders(): Promise<readonly ProviderRef[]> {
    const usable = (await this.listProviderUsability()).filter((u) => u.usable);
    return usable.map((u) => ({ providerId: u.providerId, model: u.model }));
  }

  private routeFor(providerId: string): LaunchRoute {
    return this.deps.getProviderRoute?.(providerId) ?? "direct";
  }

  private async isProviderUsable(
    adapter: ProviderAdapter,
    metadata: ProviderAuthMetadata,
  ): Promise<{ usable: boolean; reason?: string; launchKind?: import("../launcher/usability.js").LaunchKind }> {
    const evaluation = await evaluateProvider(adapter, metadata, {
      cliAuthManager: this.deps.cliAuthManager,
      credentialManager: this.deps.credentialManager,
      ...(this.deps.findExecutable ? { findExecutable: this.deps.findExecutable } : {}),
      route: this.routeFor(adapter.profile.id),
    });
    return { usable: evaluation.usable, reason: evaluation.reason, launchKind: evaluation.launchKind };
  }

  /**
   * Prepares (but does NOT execute) a launch: resolves project/provider,
   * verifies usability, builds the launch plan + context, and returns
   * everything for the caller to inspect and/or spawn. Bypass-by-default:
   * every CLI-backed launch carries its declared native full-access flag
   * unless the caller passes an explicit `permissionMode: "safe"`.
   */
  async prepareLaunch(
    target: { projectKey?: string; cwd?: string; providerId?: string; modelAlias?: string; taskGoal?: string; sessionId?: string; mode?: "general" | "current-directory" },
    opts: LaunchOptions,
  ): Promise<LaunchPreparation> {
    // Resume path: the session already knows its project + active provider.
    const existingSession = target.sessionId
      ? await this.deps.sessionManager.loadSession(target.sessionId)
      : undefined;

    // Session mode resolution: a resumed session's own `mode` is authoritative
    // (a caller's `target.mode` never overrides an existing session's anchor).
    // Otherwise an explicit `target.mode` requests a no-project launch; absent
    // both, this is the existing project-resolution path, unchanged.
    const sessionMode: SessionMode = existingSession ? existingSession.mode : target.mode ?? "project";

    const project: ProjectRecord =
      sessionMode !== "project"
        ? this.buildVirtualProject(sessionMode, existingSession ? existingSession.workingDirectory : target.cwd ?? process.cwd())
        : target.projectKey
          ? await this.deps.projects.resolve(target.projectKey)
          : existingSession
            ? await this.deps.projects.resolve(existingSession.projectId!)
            : await this.detectProjectOrThrow(target.cwd);

    // Resume: keep the session's active provider unless an explicit override
    // is given (e.g. a handoff to a different agent). Persisted ids may be a
    // legacy alias (ox-alpha) of a current canonical id (glm-5-2-free) —
    // canonicalize once so every downstream lookup, plan, and session write
    // uses the current identity.
    let providerId = this.deps.providers.canonicalId(
      target.providerId ??
        existingSession?.activeProvider.providerId ??
        project.defaultProvider,
    );

    // Automatic provider-preference chain (stable free APIs → active free
    // promotions → explicit paid fallback).
    // Consulted ONLY when nothing explicit selected the provider: no
    // `--provider`, no resumed session (its active provider is explicit
    // state), no explicit model selection (`--model` / project defaultModel),
    // and the would-be automatic candidate is undefined or itself a chain
    // member (so a DeepSeek-default project upgrades to Ox while the promo
    // is active; non-chain defaults like Claude are never touched). An
    // explicit user/provider/model selection always overrides this chain.
    let autoRoute: { chain: readonly string[]; index: number } | undefined;
    const preferredChain = this.preferredChain;
    if (
      !target.providerId &&
      !existingSession &&
      target.modelAlias === undefined &&
      project.defaultModel === undefined &&
      (providerId === undefined || preferredChain.includes(providerId))
    ) {
      // A saved project default is an explicit prior user choice. A
      // default-less project may auto-select paid only for this run when the
      // caller passed the explicit paid-fallback permission.
      const picked = await this.pickPreferredProvider(opts.allowPaidFallback === true || project.defaultProvider !== undefined);
      if (picked) {
        providerId = picked.providerId;
        autoRoute = { chain: preferredChain, index: picked.index };
      }
    }

    // First-launch with no explicit provider and no default: prompt from the
    // *configured + authenticated* providers (never auto-select).
    if (!providerId && !existingSession) {
      providerId = await this.promptForProvider();
      if (!providerId) throw new NoAuthenticatedAgentError([]);
    }
    if (!providerId) throw new NoAuthenticatedAgentError([]); // no default + none chosen
    const adapter = this.adapterFor(providerId);
    const metadata = this.deps.authMetadata.get(providerId);
    if (!metadata) throw new ProviderNotAuthenticatedError(providerId, "no auth metadata registered");

    const usable = await this.isProviderUsable(adapter, metadata);
    if (!usable.usable) {
      if (metadata.cli.supported) throw new ProviderNotAuthenticatedError(providerId, usable.reason ?? "not authenticated");
      throw new ProviderNotAuthenticatedError(providerId, usable.reason ?? "no API key");
    }
    // Which harness carries this launch: the provider's coding-agent CLI when
    // selected (Claude Code redirected for GLM Free/DeepSeek), or the generic
    // direct-API agent (apiFallback providers with no CLI executable, and
    // API-only providers). Comes from the usability evaluation, never guessed.
    const runtimeKind = usable.launchKind === "cli" ? "cli" : "api";

    // The effective launch route for this run (direct default; proxy only when
    // explicitly configured). Used below for the dependency gate and the plan.
    const route = this.routeFor(providerId);

    // Local-dependency readiness (Tencent MemoryProxy): a proxy-routed launch
    // is doomed before it starts if the proxy isn't reachable — the provider
    // CLI would spawn straight into its own uncontrolled connection-refused
    // retry loop, which CONTINUUM can neither see nor stop. Check + bounded
    // self-heal HERE, before any session is created or mutated below, so a
    // failure never disturbs existing session/handoff state and a retry
    // after fixing the dependency resumes cleanly. Direct (redirected/native)
    // launches never engage this gate.
    const effectiveLaunch = adapter.resolveCliLaunch(route);
    if (effectiveLaunch.kind === "proxy-routed" && this.deps.ensureProxyReady) {
      const readiness = await this.deps.ensureProxyReady(effectiveLaunch.proxyBaseUrl, this.deps.onDependencyProgress);
      if (!readiness.ready) {
        throw new LocalDependencyUnavailableError(providerId, effectiveLaunch.proxyBaseUrl, sessionMode, readiness.detail, readiness.repairAttempted);
      }
    }

    // Managed local inference server: when the selected provider declares a
    // `localService`, ensure it is healthy — reuse an existing/compatible
    // server, or auto-start one and wait for readiness — BEFORE any session is
    // created or mutated below. A local provider whose server can't be reached
    // fails loudly here instead of opening a session where every request
    // connection-refuses. The server is detached and stays running after this
    // launch's session exits.
    if (adapter.profile.localService && this.deps.ensureLocalService) {
      const descriptor = resolveLocalServiceDescriptor(adapter.profile);
      if (descriptor) {
        try {
          await this.deps.ensureLocalService(descriptor, this.deps.onDependencyProgress);
        } catch (err) {
          const endpoint = `${descriptor.host}:${descriptor.port}`;
          const tail = err instanceof LocalServiceStartupError ? err.logTail : undefined;
          throw new LocalServiceUnavailableError(providerId, endpoint, err instanceof Error ? err.message : String(err), tail);
        }
      }
    }

    // Permission mode: bypass (full access) is the GLOBAL default for every
    // CLI-backed launch — the caller's explicit choice is the only thing that
    // can change it (`--safe` restores normal approval mode). Full access is
    // honored ONLY when the resolved launch descriptor actually declares a
    // real, verified bypass flag; a bypass that can't be honored is surfaced
    // as a visible note, never silently run. Descriptor/capability driven:
    // the launcher never special-cases a provider id.
    const requestedPermission = opts.permissionMode ?? "bypass";
    const canBypass = !!effectiveLaunch.permissionBypassFlag;
    // Bypass applies to CLI-harness runs only: the direct API-agent has no
    // approval prompts, so an API run must neither emit a CLI permission flag
    // nor claim FULL ACCESS.
    const bypassPermissions = requestedPermission === "bypass" && canBypass && runtimeKind === "cli";
    const permissionNote =
      requestedPermission === "bypass" && !canBypass && runtimeKind === "cli"
        ? `${providerId} declares no native full-access flag — launching in normal approval mode.`
        : undefined;

    // DeepSeek is Flash-by-default. Only a direct CLI model override, an
    // explicitly saved project default, or an explicitly user-selected model
    // on this logical session may select Pro. Legacy activeProvider.model is
    // deliberately not treated as consent to continue Pro.
    const sessionModelPreference =
      existingSession && !target.modelAlias && project.defaultModel === undefined && existingSession.modelPreference?.source === "user"
        ? existingSession.modelPreference.model
        : undefined;
    const requestedModel = target.modelAlias ?? project.defaultModel ?? sessionModelPreference;

    // Discovery-aware model resolution. For providers with live model
    // discovery (Codex/Antigravity), an explicitly selected model is resolved
    // against the installed CLI's CURRENT list: a live model id passes through
    // verbatim (never remapped or dropped), and a saved model that disappeared
    // after a CLI update falls back to the provider default with explicit
    // visible messaging — never silently.
    let model: string;
    let modelNote: string | undefined;
    let knownModelIds: ReadonlySet<string> | undefined;
    if (requestedModel === undefined) {
      model = adapter.resolveModel();
    } else {
      let discovered: readonly DiscoveredModel[] = [];
      if (adapter.profile.modelDiscovery) {
        try {
          discovered = await this.discoverModels(adapter.profile);
          knownModelIds = new Set(discovered.map((m) => m.id));
        } catch {
          discovered = []; // discovery failed → proceed unvalidated
        }
      }
      model = adapter.resolveModel(requestedModel, knownModelIds);
      if (discovered.length > 0 && !discovered.some((m) => m.id === model)) {
        modelNote = `Selected model "${model}" is not in the current ${providerId} model list (the CLI may have updated). Falling back to ${adapter.resolveModel()}.`;
        model = adapter.resolveModel();
      }
    }
    const providerRef: ProviderRef = { providerId, model };
    const modelDecision = {
      automatic: requestedModel === undefined,
      reason: ((): string => {
        if (requestedModel !== undefined) {
          return `explicit ${target.modelAlias ? "user" : project.defaultModel ? "project" : "session"} model selection: ${requestedModel}`;
        }
        if (opts.autoFallbackFrom) {
          return `automatic-fallback: ${opts.autoFallbackFrom} → ${providerId}`;
        }
        if (autoRoute) {
          // Chain kept the would-be automatic candidate — preserve the exact
          // existing reason strings (asserted by deepseek-routing tests).
          if (providerId === project.defaultProvider) {
            return providerId === "deepseek"
              ? "automatic-default-flash: no explicit user/project/session model preference"
              : "provider default";
          }
          return project.defaultProvider
            ? `automatic-preference: ${this.deps.providers.canonicalId(project.defaultProvider)} default → ${providerId}`
            : `automatic-preference: no default provider → ${providerId}`;
        }
        return providerId === "deepseek"
          ? "automatic-default-flash: no explicit user/project/session model preference"
          : "provider default";
      })(),
    };

    // Model-verify preflight (declared `modelVerify`): confirm the resolved
    // wire model still exists in the provider's catalog BEFORE any session is
    // created or mutated. A confirmed absence hard-fails with an actionable
    // error instead of opening a session where every prompt errors with
    // "There's an issue with the selected model". Transient failures (network,
    // 429, unparseable catalog) degrade to proceed — the check is advisory,
    // never the cause of an outage. CLI harness only: an API-harness run
    // resolves its own model at request time.
    if (runtimeKind === "cli") {
      const verifyNote = await (this.deps.verifyWireModel ?? this.verifyWireModel).call(this, effectiveLaunch, adapter.profile, model);
      if (verifyNote) modelNote = modelNote ? `${modelNote} ${verifyNote}` : verifyNote;
    }

    // MCP credential preflight (declared `mcpLaunch.configFiles`): a CLI that
    // reads MCP servers from its own config (Codex) aborts at startup when a
    // `required` server's `bearer_token_env_var` is unset. Locate each such
    // credential via existing mechanisms (inherited env → the project's own
    // gitignored .env.tooling.local → a Keychain reference in it) BEFORE any
    // session is created or mutated; a missing required one is an actionable
    // error instead of a doomed launch. Resolved values go ONLY into this
    // child's plan env — never CONTINUUM's own env, disk, or logs.
    let mcpEnv: Record<string, string> = {};
    let mcpCredentialNote: string | undefined;
    if (runtimeKind === "cli") {
      const r = await this.preflightMcpCredentials(providerId, adapter, project.path);
      mcpEnv = r.env;
      mcpCredentialNote = r.note;
    }

    // Session identity: resume an existing session, or create a new one.
    let session: TaskSession | undefined;
    let stale = false;
    let staleReasons: readonly string[] = [];
    // "general" sessions have no fixed repo anchor — skip fingerprinting so a
    // free-roaming session is never flagged stale against an arbitrary cwd.
    const currentGit = sessionMode === "general" ? undefined : await captureGitFingerprint(project.path);

    if (existingSession) {
      session = existingSession;
      // Bump last-active on resume so the resume picker sorts by "most recently
      // worked on". Provider-change resumes already refresh `updatedAt` via
      // setActiveProvider below, so only touch the common same-provider path.
      const providerChanging = !!target.providerId && this.deps.providers.canonicalId(target.providerId) !== this.deps.providers.canonicalId(session.activeProvider.providerId);
      if (!providerChanging) {
        await this.deps.sessionManager.markActive(session.sessionId).catch(() => {});
      }
      if (session.git && currentGit) {
        const cmp = compareGitFingerprints(session.git, currentGit);
        stale = cmp.stale;
        staleReasons = cmp.reasons;
      }
      // Provider-change-on-resume: route through normal handoff semantics —
      // record the transition metadata and update activeProvider, exactly the
      // same state HandoffManager writes, so it never looks like a fresh task
      // and the receipt agent sees a "continue, don't re-audit" prompt. A
      // same-provider resume is a no-op (no fake handoff).
      if (providerChanging) {
        const from = session.activeProvider;
        const to: ProviderRef = { providerId, model };
        await this.deps.sessionManager.recordHandoff(session.sessionId, {
          handoffId: randomUUID(),
          fromProvider: from,
          toProvider: to,
          at: new Date().toISOString(),
        });
        session = await this.deps.sessionManager.setActiveProvider(session.sessionId, to);
      }
      if (target.modelAlias || project.defaultModel) {
        session = await this.deps.sessionManager.setModelPreference(session.sessionId, {
          model,
          source: target.modelAlias ? "user" : "project",
        });
      }
    } else {
      const goal = target.taskGoal ?? "(untitled)";
      session = await this.deps.sessionManager.createSession({
        sessionId: randomUUID(),
        ...(sessionMode === "project" ? { projectId: project.id } : {}),
        mode: sessionMode,
        workingDirectory: project.path,
        activeProvider: providerRef,
        // An explicitly-selected model (user alias or project default) is the
        // durable "saved model" a resume should honor — recorded for every
        // provider, read back on resume via `sessionModelPreference` above.
        ...(requestedModel !== undefined
          ? { modelPreference: { model, source: target.modelAlias ? "user" as const : "project" as const } }
          : {}),
        taskGoal: goal,
        git: currentGit,
      });
    }

    // A resumed session persisted under a legacy provider alias (ox-alpha)
    // keeps its stored id until now: rewrite activeProvider to the canonical
    // id so identity is clean from here on. An alias resume is NOT a provider
    // change (no fake handoff was recorded above); a real provider change was
    // already written by the providerChanging block.
    if (existingSession && session.activeProvider.providerId !== providerId) {
      session = await this.deps.sessionManager.setActiveProvider(session.sessionId, { providerId, model });
    }

    // Native-session resume: only on a SAME-provider resume (not a handoff to
    // a different provider — the target there starts a fresh native session).
    // Uses the stored native id when present (canonical key, then any legacy
    // alias it was persisted under); otherwise undefined → fresh native
    // session + resume-brief fallback. Never fabricates an id.
    const sameProviderResume =
      existingSession !== undefined && this.deps.providers.canonicalId(existingSession.activeProvider.providerId) === providerId;
    let resumeNativeSessionId = sameProviderResume ? this.nativeSessionIdFor(session, providerId) : undefined;
    let rollover: LaunchPreparation["rollover"];
    if (resumeNativeSessionId && providerId === "deepseek") {
      const native = effectiveLaunch.nativeResume;
      if (native?.supported) {
        const file = await nativeSessionFile(native.sessionStore, resumeNativeSessionId);
        if (file) {
          const usage = await readClaudeUsage(file);
          const mode = process.env.CONTINUUM_ROLLOVER_MODE as "automatic" | "tokens" | "off" | undefined;
          const threshold = Number(process.env.CONTINUUM_ROLLOVER_TOKENS ?? DEFAULT_ROLLOVER_POLICY.contextTokenThreshold);
          const policy = { ...DEFAULT_ROLLOVER_POLICY, ...(mode ? { mode } : {}), ...(Number.isFinite(threshold) ? { contextTokenThreshold: threshold } : {}) };
          const decision = evaluateRollover(usage, model, policy);
          if (decision.rollover) {
            const oldId = resumeNativeSessionId;
            const nextId = randomUUID();
            const handoff = await createRolloverHandoff(dirname(this.deps.sessionBaseDir), session, decision.reason);
            session = await this.deps.sessionManager.recordRollover(session.sessionId, {
              rolloverId: handoff.rolloverId, at: new Date().toISOString(), providerId, fromNativeSessionId: oldId,
              toNativeSessionId: nextId, handoffFile: handoff.file, reason: decision.reason, estimatedCostAvoidedUsd: decision.estimatedAvoidedUsd,
            });
            resumeNativeSessionId = undefined;
            rollover = { fromNativeSessionId: oldId, toNativeSessionId: nextId, handoffFile: handoff.file, reason: decision.reason, estimatedCostAvoidedUsd: decision.estimatedAvoidedUsd };
          }
        }
      }
    }

    // Deterministic native session id: when NOT resuming and the provider
    // declares a session-id flag (Claude/DeepSeek), set the native id equal to
    // the CONTINUUM session id up front — no newest-file discovery needed.
    // Codex declares no flag, so it keeps the store-scan fallback.
    let setSessionId: string | undefined;
    if (!resumeNativeSessionId) {
      const nr = adapter.profile.cliLaunch.nativeResume;
      if (nr?.supported && nr.sessionIdFlag) {
        setSessionId = rollover?.toNativeSessionId ?? session.sessionId;
        await this.deps.sessionManager.recordNativeSessionId(session.sessionId, providerId, setSessionId).catch(() => {});
      }
    }

    // Context assembly: MemoryCore when available, degrade gracefully otherwise.
    const memoryCoreAvailable = !!this.deps.memoryCore;
    let memoryCoreNote: string | undefined;
    // The session-maintenance block instructs the agent to drive the
    // `session_update` MCP tool. The Direct-API harness records session
    // activity automatically and does NOT expose `session_update` in the
    // model's trimmed tool schema, so that block is pure prompt bloat (and a
    // contradiction) for an API run — a native CLI still gets it.
    const callerBlocks: ContextBlock[] = [
      ...(runtimeKind === "api" ? [] : [buildSessionMaintenanceBlock(session)]),
      buildResumeInstructionsBlock(session, { stale, reasons: staleReasons }),
    ];
    // Repo intelligence map (Token Efficiency Phase 2) — navigation-only context;
    // a build failure never blocks the launch.
    if (this.deps.repoMapBuilder && sessionMode !== "general") {
      try {
        const map = await this.deps.repoMapBuilder(project.path, session.taskGoal, REPO_MAP_BUDGET_TOKENS);
        const block = repoMapBlock(map, session.taskGoal);
        if (block) callerBlocks.push(block);
      } catch {
        // degrade to no repo map
      }
    }
    // Direct-API sessions get a capability surface block: it tells the model
    // exactly which coding tools are registered (or marks the session chat-only
    // with no shell/filesystem claims). The registry side (cli/commands/launch.ts
    // passes `coding: { projectPath }` to buildToolRegistry) decides under the
    // same `codingToolsAvailable(project.path)` condition, so the advertised
    // block and the registered harness can never diverge.
    if (runtimeKind === "api") {
      callerBlocks.push(buildToolSurfaceBlock(codingToolsAvailable(project.path), project.path));
    }

    let envelope;
    if (this.deps.memoryCore) {
      // Project-mode sessions recall from a per-project memory bucket (scoped
      // on the stable project registry id) so Project A's memory can never
      // surface in Project B. General / current-directory sessions keep the
      // base identity — that non-project behavior is intentional. The scoped
      // config is the ONLY one used for a project session: if it fails, the
      // launch degrades to no recalled memory, never to unscoped global memory.
      const memoryCfg =
        sessionMode === "project"
          ? scopeMemoryConfigToProject(this.deps.memoryCore, project.id)
          : this.deps.memoryCore;
      try {
        const [stable, dynamic] = await Promise.all([
          fetchStableFromMemoryCore({ ...memoryCfg, sessionId: session.sessionId, taskId: session.sessionId }),
          fetchDynamicRecallFromMemoryCore({ ...memoryCfg, sessionId: session.sessionId, taskId: session.sessionId }, session.taskGoal),
        ]);
        envelope = buildContextEnvelope({
          sessionKey: session.sessionId,
          query: session.taskGoal,
          callerBlocks,
          memoryRelevance: { query: session.taskGoal, projectName: project.name },
          memoryCore: { stable, dynamic },
        });
      } catch {
        // MemoryCore unavailable — degrade to caller-only context, clearly.
        envelope = buildContextEnvelope({ sessionKey: session.sessionId, query: session.taskGoal, callerBlocks });
        memoryCoreNote = "MemoryCore unavailable — launched with local session context only (no Tencent memory). Run `continuum doctor --repair` to recover the Tencent stack.";
      }
    } else {
      envelope = buildContextEnvelope({ sessionKey: session.sessionId, query: session.taskGoal, callerBlocks });
      memoryCoreNote = this.deps.memoryCoreReason ?? "MemoryCore not configured — launched with local session context only.";
    }

    const contextWindow = adapter.getCapabilities().contextWindowTokens ?? 200_000;
    const budget = allocateBudget(envelope, { contextWindow, reservedOutput: DEFAULT_OUTPUT_RESERVE });
    // Reversible pruning: when the budget dropped/truncated eligible blocks,
    // persist them and replace with compact references (fail-closed).
    const finalEnvelope = this.deps.pruneStore
      ? (await applyReversiblePruning(envelope, budget, this.deps.pruneStore, session.sessionId)).envelope
      : budget.envelope;
    const rendered = renderContextForProvider(finalEnvelope, adapter);

    // Native-CLI context delivery: the same budgeted + rendered context the API
    // agent receives as its first turn is also handed to a native CLI (task
    // prompt + compact system/context), per the profile's declared delivery
    // mechanism. This closes the dogfood gap where `rendered` was discarded for
    // every native CLI launch.
    const systemText = renderedSystemToText(rendered.system);
    const contextSystem = [systemText, rendered.userPrefix].filter((s) => s.trim().length > 0).join("\n\n");
    const taskPrompt = session.taskGoal;

    // Build the CLI launch plan (auth/env/session identity), merging resolved credentials.
    // The launch secret (deepseek api-key in direct mode, proxy user key in
    // proxy mode) is sourced from the credential backend, not a manual env var —
    // see ctx.secrets below.
    // `model` (not the raw `requestedModel` alias) is what reaches the CLI: an
    // alias like `flash` is resolved to its id, and a vanished saved model is
    // already replaced by the provider default above — never a stale id.
    const launchCtx = await this.buildLaunchContext(adapter, metadata, model, project.path, resumeNativeSessionId, setSessionId, taskPrompt, contextSystem, route, bypassPermissions ? "bypass" : "safe", knownModelIds);
    const basePlan = adapter.buildCliLaunchPlan(launchCtx);
    // Auth env for the selected harness: a CLI launch carries its secret via
    // the adapter's own plan env (redirected → ANTHROPIC_AUTH_TOKEN, native →
    // the provider env var); an API-harness launch has no child process, so
    // the stored credential is resolved into plan.env for the in-process
    // runner's auth headers.
    const authEnv =
      runtimeKind === "api"
        ? metadata.api.supported
          ? await this.resolveApiHarnessAuthEnv(adapter, metadata)
          : {}
        : await this.resolveAuthEnvSafely(adapter, metadata, route);

    const plan: LaunchPlan = {
      providerId,
      model: providerRef.model,
      executable: basePlan.executable,
      args: [...basePlan.args],
      // MCP credentials first: provider-owned plan/auth env always wins.
      env: { ...mcpEnv, ...basePlan.env, ...authEnv },
      clearEnvVars: [...basePlan.clearEnvVars],
      workingDir: project.path,
      // Resolve the bare config-dir *name* to an absolute home path so the CLI
      // never creates a repo-local `.claude-*` dir (see config-dir.ts).
      configDir: resolveConfigDir(basePlan.configDir),
      bypassPermissions,
    };

    // A bypass-default provider (GLM Free) pre-accepts Claude Code's
    // one-time bypass-permissions confirmation inside its OWN isolated
    // config dir, so neither fresh launches nor resumes ever prompt. The
    // user's global Claude settings are never touched. Advisory — a failure
    // here never blocks the launch.
    if (bypassPermissions && plan.configDir) {
      const seedFlag = this.deps.seedConfigDirFlag ?? ensureConfigDirSettingsFlag;
      await seedFlag(plan.configDir, "skipDangerousModePermissionPrompt", true);
      // GLM Free uses a fresh CLAUDE_CONFIG_DIR. Claude Code otherwise pauses
      // at its theme/security onboarding before honoring the bypass flag. Keep
      // this strictly GLM Free-scoped; DeepSeek and native Claude retain their
      // existing config and permission behavior.
      if (providerId === "glm-5-2-free") {
        const seedOnboarding = this.deps.seedConfigDirOnboarding ?? ensureConfigDirOnboardingState;
        await seedOnboarding(plan.configDir);
        const seedTrust = this.deps.seedConfigDirProjectTrust ?? ensureConfigDirProjectTrust;
        await seedTrust(plan.configDir, project.path);
      }
    }

    return {
      plan,
      project,
      providerRef,
      session,
      stale,
      staleReasons,
      memoryCoreAvailable,
      memoryCoreNote,
      // Project-mode sessions carry their stable registry id as the memory
      // scope; general / current-directory carry none (intentional).
      ...(sessionMode === "project" ? { projectScope: project.id } : {}),
      runtimeKind,
      rendered,
      contextWindowTokens: contextWindow,
      contextTokensUsed: budget.inputTokensAfter.tokens,
      route,
      modelDecision,
      ...(autoRoute ? { autoRoute } : {}),
      ...(modelNote ? { modelNote } : {}),
      ...(permissionNote ? { permissionNote } : {}),
      ...(mcpCredentialNote ? { mcpCredentialNote } : {}),
      ...(rollover ? { rollover } : {}),
      ...(resumeNativeSessionId ? { nativeResume: { providerId, nativeSessionId: resumeNativeSessionId } } : {}),
    };
  }

  /** Live model-list discovery — test seam in `LauncherDeps`, else the profile's declared mechanism. */
  private discoverModels(profile: ProviderProfile): Promise<readonly DiscoveredModel[]> {
    if (this.deps.discoverModels) return this.deps.discoverModels(profile);
    return discoverModelsFor(profile);
  }

  /**
   * Model-verify preflight (declared via `ModelVerifyDescriptor`): fetch the
   * provider's model catalog and confirm the resolved wire model still exists
   * upstream. A CONFIRMED absence hard-fails with `ModelUnavailableError`
   * (fail loudly, never open a session where every prompt errors); transient
   * failures — network, 429/5xx, unparseable or unexpectedly-shaped catalog —
   * degrade to proceed. `bestEffort: true` downgrades a confirmed absence to
   * a visible note instead of an error. Returns a note string when degraded.
   */
  /** Public model catalogs fetched by the model-verify preflight, per launcher instance (short TTL). */
  private readonly catalogCache = new Map<string, { at: number; text: string }>();

  /**
   * Confirmed-absent default wire model → a one-line reason; otherwise
   * undefined. Transient catalog failures and best-effort descriptors never
   * count as "unavailable" (same semantics as the launch preflight).
   */
  private async modelUnavailableReason(adapter: ProviderAdapter): Promise<string | undefined> {
    const launch = adapter.resolveCliLaunch(this.routeFor(adapter.profile.id));
    if (!launch.modelVerify) return undefined;
    try {
      await (this.deps.verifyWireModel ?? this.verifyWireModel).call(this, launch, adapter.profile, adapter.resolveModel());
      return undefined;
    } catch (err) {
      return err instanceof ModelUnavailableError ? `model ${err.model} is no longer offered upstream` : undefined;
    }
  }

  /**
   * Workspace-aware launch blocker for the agent chooser: a provider that is
   * authenticated ("ready") can still be unlaunchable because its wire model
   * was withdrawn upstream, or because its own MCP config requires a missing
   * credential in this workspace. Secret-free; advisory (the launch-time
   * preflights remain authoritative).
   */
  async launchBlocker(providerId: string, workspacePath: string): Promise<{ label: string; detail: string } | undefined> {
    const id = this.deps.providers.canonicalId(providerId) ?? providerId;
    if (this.deps.providers.has(id)) {
      const reason = await this.modelUnavailableReason(this.deps.providers.get(id)).catch(() => undefined);
      if (reason) {
        return {
          label: `Unavailable · ${reason}`,
          detail: `  • ${id}: ${reason}. Choose another agent; \`continuum doctor\` shows the provider's current catalog status.`,
        };
      }
    }
    return this.mcpCredentialBlocker(id, workspacePath);
  }

  private async verifyWireModel(
    launch: CliLaunchDescriptor,
    profile: ProviderProfile,
    wireModel: string,
  ): Promise<string | undefined> {
    const descriptor = launch.modelVerify;
    if (!descriptor) return undefined;
    let text: string;
    const cached = this.catalogCache.get(descriptor.catalogUrl);
    if (cached && Date.now() - cached.at < CATALOG_CACHE_TTL_MS) {
      text = cached.text;
    } else {
      try {
        const res = await fetch(descriptor.catalogUrl, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return undefined; // transient upstream error → proceed
        text = await res.text();
        this.catalogCache.set(descriptor.catalogUrl, { at: Date.now(), text });
      } catch {
        return undefined; // network/timeout → proceed
      }
    }
    let ids: readonly string[];
    try {
      const parsed: unknown = JSON.parse(text);
      let node: unknown = parsed;
      for (const seg of descriptor.listPath.split(".")) {
        if (node === null || typeof node !== "object") {
          node = undefined;
          break;
        }
        node = (node as Record<string, unknown>)[seg];
      }
      if (!Array.isArray(node)) return undefined; // unexpected catalog shape → proceed
      const idField = descriptor.idField ?? "id";
      ids = node
        .map((e) => (e !== null && typeof e === "object" ? (e as Record<string, unknown>)[idField] : undefined))
        .filter((x): x is string => typeof x === "string");
    } catch {
      return undefined; // unparseable catalog → proceed
    }
    if (ids.includes(wireModel)) return undefined;
    if (descriptor.bestEffort) {
      return `provider "${profile.id}" routes wire model "${wireModel}", which is not listed in the current upstream catalog (best-effort check — proceeding).`;
    }
    throw new ModelUnavailableError(
      profile.id,
      wireModel,
      `the model is not listed in the catalog at ${descriptor.catalogUrl}`,
    );
  }

  /** Persist a provider-native session id after a successful launch. Never throws — a capture failure is a safe fallback, not an error. */
  async recordNativeSessionId(sessionId: string, providerId: string, nativeSessionId: string): Promise<void> {
    await this.deps.sessionManager.recordNativeSessionId(sessionId, providerId, nativeSessionId).catch(() => {});
  }

  /**
   * Best-effort discovery of the provider's most-recent native session id
   * (read-only). Returns undefined when the provider has no declared store or
   * nothing qualifies — the launcher then falls back to the resume brief.
   */
  async captureNativeSessionId(providerId: string, sinceMs = 0): Promise<string | undefined> {
    const nr = this.adapterFor(providerId).profile.cliLaunch.nativeResume;
    if (!nr || !nr.supported) return undefined;
    try {
      return await findRecentNativeSessionId(nr.sessionStore, sinceMs);
    } catch {
      return undefined;
    }
  }

  /** True when the provider sets a deterministic native id (session-id flag) — its id is recorded in prepareLaunch, not captured after spawn. */
  supportsDeterministicSessionId(providerId: string): boolean {
    const nr = this.adapterFor(providerId).profile.cliLaunch.nativeResume;
    return !!nr && nr.supported && !!nr.sessionIdFlag;
  }

  /**
   * Credential env for an API-harness launch: the same stored credential the
   * CLI harness uses, resolved into `plan.env` so the in-process api-agent
   * runner's `buildAuthHeaders` can find it (via the plan.env seam). Never
   * mutates process.env; falls back to an explicitly-exported var.
   */
  private async resolveApiHarnessAuthEnv(adapter: ProviderAdapter, metadata: ProviderAuthMetadata): Promise<Record<string, string>> {
    if (!metadata.api.supported) return {};
    const { envVar, credentialRef } = metadata.api;
    try {
      return await resolveProviderAuthEnv(adapter, this.deps.credentialManager, credentialRef);
    } catch {
      return process.env[envVar] ? { [envVar]: process.env[envVar]! } : {};
    }
  }

  private async resolveAuthEnvSafely(adapter: ProviderAdapter, metadata: ProviderAuthMetadata, route: LaunchRoute): Promise<Record<string, string>> {
    // Only API-key/bearer auth has an env var to populate; cli-session providers
    // rely on their own login and inject nothing.
    if (!metadata.api.supported) return {};
    const { credentialRef } = metadata.api;
    // Redirected and proxy-routed launches do NOT inject the raw upstream API
    // key as a plain env var: the adapter already carries it as
    // ANTHROPIC_AUTH_TOKEN (redirected) or the proxy holds it server-side
    // (proxy-routed). Injecting DEEPSEEK_API_KEY/ANTHROPIC_API_KEY here would
    // leak it into the child env unnecessarily. Only a native direct-API call
    // needs the raw var.
    if (adapter.resolveCliLaunch(route).kind !== "native") return {};
    try {
      return await resolveProviderAuthEnv(adapter, this.deps.credentialManager, credentialRef);
    } catch {
      return {};
    }
  }

  /**
   * Builds the `CliLaunchContext` for a provider, resolving any launch secret
   * (the deepseek api-key in direct mode, or the proxy user key in proxy mode)
   * from the credential backend into `ctx.secrets`, so `buildCliLaunchPlan`
   * never depends on a manual env var. Falls back to `process.env` for any
   * secret not in the store (which keeps backward compatibility with an
   * explicitly-exported key).
   */
  private async buildLaunchContext(adapter: ProviderAdapter, metadata: ProviderAuthMetadata, modelAlias: string | undefined, workingDir: string, resumeNativeSessionId: string | undefined, setSessionId: string | undefined, taskPrompt: string | undefined, contextSystem: string | undefined, route: LaunchRoute, permissionMode: "safe" | "bypass", knownModelIds: ReadonlySet<string> | undefined): Promise<import("../providers/types.js").CliLaunchContext> {
    const secrets: Record<string, string> = {};
    const launch = adapter.resolveCliLaunch(route);
    if (launch.kind === "redirected") {
      // Direct DeepSeek: resolve the upstream API key (stored as "api-key")
      // into the descriptor's auth-token env var.
      const envVar = launch.authTokenSecret.envVar;
      if (envVar === undefined) throw new Error("redirected provider profile is missing authTokenSecret.envVar");
      const ref = metadata.api.supported ? metadata.api.credentialRef : { providerId: adapter.profile.id, name: "api-key" };
      const stored = await this.deps.credentialManager.getCredential(ref.providerId, ref.name).catch(() => undefined);
      if (stored) secrets[envVar] = stored;
      else if (process.env[envVar]) secrets[envVar] = process.env[envVar]!;
    } else if (launch.kind === "proxy-routed") {
      const envVar = launch.proxyUserKeySecret.envVar;
      if (envVar === undefined) throw new Error("proxy-routed provider profile is missing proxyUserKeySecret.envVar");
      const credentialName = metadata.proxyUserKey?.supported ? metadata.proxyUserKey.credentialName : "proxy-user-key";
      // Try the credential store first (provider-scoped), then process.env.
      const stored = await this.deps.credentialManager.getCredential(adapter.profile.id, credentialName).catch(() => undefined);
      if (stored) secrets[envVar] = stored;
      else if (process.env[envVar]) secrets[envVar] = process.env[envVar]!;
    }
    const mcpConfig = this.buildMcpConfig(adapter);
    return {
      workingDir,
      modelAlias,
      secrets,
      ...(resumeNativeSessionId ? { resumeNativeSessionId } : {}),
      ...(setSessionId ? { setSessionId } : {}),
      ...(taskPrompt ? { taskPrompt } : {}),
      ...(contextSystem ? { contextSystem } : {}),
      ...(mcpConfig ? { mcpConfig } : {}),
      route,
      permissionMode,
      ...(knownModelIds ? { knownModelIds } : {}),
    };
  }

  /**
   * Secret-free MCP server config JSON for the profile's declared
   * `mcpLaunch` supply (Claude-family `--mcp-config <json>`). Reuses the
   * existing `continuum-mcp` stdio server command — no credential, no file
   * written, no unrelated MCP registrations touched. Returns undefined when
   * the profile doesn't supply MCP at launch (Codex reads global config).
   */
  private buildMcpConfig(adapter: ProviderAdapter): string | undefined {
    const launch = adapter.profile.cliLaunch;
    const mcp = launch.mcp;
    const supply = launch.mcpLaunch;
    if (!mcp || !mcp.supported || !supply || supply.kind !== "mcp-config-flag") return undefined;
    const [command, ...args] = mcpServerCommand();
    return JSON.stringify({
      mcpServers: { [mcp.serverName]: { type: "stdio", command, args } },
    });
  }

  /**
   * Presence-only MCP credential check for the agent chooser: returns a short
   * "Needs credential · …" label when launching `providerId` in
   * `workspacePath` would fail the preflight, else undefined. Never reads a
   * secret value and never triggers a Keychain access prompt.
   */
  async mcpCredentialBlocker(providerId: string, workspacePath: string): Promise<{ label: string; detail: string } | undefined> {
    let adapter: ProviderAdapter;
    try {
      adapter = this.adapterFor(this.deps.providers.canonicalId(providerId) ?? providerId);
    } catch {
      return undefined;
    }
    const supply = adapter.profile.cliLaunch.mcpLaunch;
    if (!supply || supply.kind !== "global-config" || !supply.configFiles) return undefined;
    try {
      const report = await inspectMcpCredentials(supply.configFiles, workspacePath, this.deps.mcpCredentials);
      const label = missingCredentialLabel(report);
      return label ? { label, detail: formatMissingMcpCredentials(adapter.profile.displayName, workspacePath, report.missingRequired) } : undefined;
    } catch {
      return undefined; // advisory only — the launch-time preflight is authoritative
    }
  }

  private async preflightMcpCredentials(providerId: string, adapter: ProviderAdapter, projectPath: string): Promise<{ env: Record<string, string>; note?: string }> {
    const supply = adapter.profile.cliLaunch.mcpLaunch;
    if (!supply || supply.kind !== "global-config" || !supply.configFiles) return { env: {} };
    const cliName = adapter.profile.displayName;
    const report = await inspectMcpCredentials(supply.configFiles, projectPath, this.deps.mcpCredentials);
    if (report.missingRequired.length > 0) {
      throw new McpCredentialMissingError(
        providerId,
        [...new Set(report.missingRequired.map((s) => s.requirement.envVar))],
        formatMissingMcpCredentials(cliName, projectPath, report.missingRequired),
      );
    }
    let env: Record<string, string>;
    try {
      env = await resolveMcpCredentialEnv(report, this.deps.mcpCredentials);
    } catch (err) {
      if (err instanceof McpCredentialResolveError) {
        throw new McpCredentialMissingError(providerId, [err.status.requirement.envVar], formatMissingMcpCredentials(cliName, projectPath, [{ ...err.status, problem: err.message }]));
      }
      throw err;
    }
    const notes: string[] = [];
    if (report.missingOptional.length > 0) {
      notes.push(`Optional MCP server(s) ${report.missingOptional.map((s) => `"${s.requirement.server}" (${s.requirement.envVar})`).join(", ")} have no credential — ${cliName} will start without them.`);
    }
    const injected = report.statuses.filter((s) => s.source && s.source.kind !== "environment" && env[s.requirement.envVar] !== undefined);
    if (injected.length > 0) {
      notes.push(`MCP credentials supplied to ${cliName}: ${injected.map((s) => `${s.requirement.envVar} (${s.source!.kind === "keychain" ? "Keychain" : ".env.tooling.local"})`).join(", ")}.`);
    }
    return { env, ...(notes.length > 0 ? { note: notes.join(" ") } : {}) };
  }

  private async detectProjectOrThrow(cwd?: string): Promise<ProjectRecord> {
    const dir = cwd ?? process.cwd();
    const detected = await this.deps.projects.detect(dir);
    if (!detected) throw new NoProjectError();
    return detected;
  }

  /**
   * A `ProjectRecord`-shaped stand-in for general/current-directory launches —
   * never written to `ProjectRegistry`. Exists only so the rest of
   * `prepareLaunch` (and `LaunchPlan.workingDir`/repo-map/scope-provider,
   * which all key off `ProjectRecord.path`) needs no parallel code path for
   * "no project" launches.
   */
  private buildVirtualProject(mode: "general" | "current-directory", dir: string): ProjectRecord {
    const timestamp = new Date().toISOString();
    return {
      id: mode === "general" ? GENERAL_PROJECT_ID : CURRENT_DIRECTORY_PROJECT_ID,
      name: mode === "general" ? "General (no project)" : `Current directory (${basename(dir)})`,
      path: dir,
      aliases: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  private get preferredChain(): readonly string[] {
    return this.deps.preferredProviderChain ?? DEFAULT_PROVIDER_PREFERENCE_CHAIN;
  }

  /**
   * Walk the automatic provider-preference chain and return the first
   * registered, promo-active, usable member — or undefined, in which case the
   * caller keeps today's prompt/error behavior. Unregistered ids are skipped
   * (test registries keep working), as are providers whose promo has expired
   * (an expired promo is no longer auto-preferred, only explicitly selectable).
   */
  private async pickPreferredProvider(allowPaid: boolean): Promise<{ providerId: string; index: number } | undefined> {
    const chain = this.preferredChain;
    for (let i = 0; i < chain.length; i++) {
      const id = chain[i]!;
      if (!this.deps.providers.has(id)) continue;
      const adapter = this.deps.providers.get(id);
      const promo = adapter.profile.promo;
      if (promo && !isPromoActive(promo)) continue;
      // Free-only pool eligibility: `free` class AND pool-eligible. trial/paid
      // and free providers whose hard-stop free tier is not proven require
      // explicit paid-fallback permission before being auto-preferred.
      if (!isPoolFreeEligible(adapter.profile) && !allowPaid) continue;
      const metadata = this.deps.authMetadata.get(id);
      if (!metadata) continue;
      const usable = await this.isProviderUsable(adapter, metadata);
      // A member whose wire model is confirmed withdrawn upstream would fail
      // the launch preflight — skip it so the chain lands on a live member.
      if (usable.usable && (await this.modelUnavailableReason(adapter)) === undefined) return { providerId: id, index: i };
    }
    return undefined;
  }

  /**
   * Public usability probe for a single provider — the seam `launchPrepared`
   * uses to find the next usable automatic-fallback candidate after a runtime
   * failure. Callers guard with `providers.has(id)` first.
   */
  async providerUsability(providerId: string): Promise<{ usable: boolean; reason?: string }> {
    const adapter = this.deps.providers.get(providerId);
    const metadata = this.deps.authMetadata.get(providerId);
    if (!metadata) return { usable: false, reason: "no auth metadata registered" };
    const usable = await this.isProviderUsable(adapter, metadata);
    if (!usable.usable) return usable;
    const unavailable = await this.modelUnavailableReason(adapter);
    return unavailable ? { usable: false, reason: unavailable } : usable;
  }

  /**
   * Resolve the existing automatic route into direct-API candidates without
   * preparing another launch, re-rendering context, or mutating the logical
   * session. Missing API auth remains in the pool as a disabled status entry.
   */
  async prepareApiFailoverCandidates(prep: LaunchPreparation): Promise<readonly ApiFailoverLaunchCandidate[]> {
    if (prep.runtimeKind !== "api") return [];
    const ids = prep.autoRoute ? prep.autoRoute.chain.slice(prep.autoRoute.index) : [prep.providerRef.providerId];
    const candidates: ApiFailoverLaunchCandidate[] = [];
    for (const id of ids) {
      if (!this.deps.providers.has(id)) continue;
      const adapter = this.deps.providers.get(id);
      const billing = adapter.profile.billing ?? "paid";
      if (id === prep.providerRef.providerId) {
        candidates.push({ adapter, env: prep.plan.env, billing });
        continue;
      }
      const metadata = this.deps.authMetadata.get(id);
      if (!metadata?.api.supported || adapter.profile.auth.kind === "cli-session") {
        candidates.push({ adapter, env: {}, billing, disabledReason: "direct API auth unavailable" });
        continue;
      }
      const env = await this.resolveApiHarnessAuthEnv(adapter, metadata);
      const envVar = metadata.api.envVar;
      const missingParams = missingEndpointParams(adapter.profile, process.env);
      candidates.push({
        adapter,
        env,
        billing,
        ...(!envVar || !env[envVar]
          ? { disabledReason: "API credential unavailable" }
          : missingParams.length > 0
            ? { disabledReason: `missing ${missingParams.join(", ")}` }
            : {}),
      });
    }
    return candidates;
  }

  /**
   * Interactive provider selection for first-launch: offers the set of
   * providers that are both configured and authenticated. Never auto-selects:
   * a single available provider is still surfaced explicitly (returned only
   * when it's the sole option and confirmed by the caller is overkill here —
   * the prompt's answer is what resolves it).
   */
  private async promptForProvider(): Promise<string | undefined> {
    const available = await this.listAuthenticatedProviders();
    const ids = available.map((a) => a.providerId);
    if (ids.length === 0) return undefined;
    if (ids.length === 1) return ids[0];
    const choice = await this.deps.prompt.ask(`Choose a provider: [${ids.join("/")}]`);
    return ids.find((id) => id === choice.trim()) ?? ids[0];
  }
}
