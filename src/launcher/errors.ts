export class LaunchError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "LaunchError";
    this.code = code;
  }
}

export class MissingCliError extends LaunchError {
  constructor(providerId: string, executable: string) {
    super("missing-cli", `provider "${providerId}" requires the "${executable}" CLI, which is not installed or not on PATH.`);
    this.name = "MissingCliError";
  }
}

export class ProviderNotAuthenticatedError extends LaunchError {
  constructor(providerId: string, detail: string) {
    super("not-authenticated", `provider "${providerId}" is not authenticated: ${detail}. Run "continuum auth ${providerId}".`);
    this.name = "ProviderNotAuthenticatedError";
  }
}

export class NoAuthenticatedAgentError extends LaunchError {
  constructor(available: readonly string[]) {
    super(
      "no-authenticated-agent",
      available.length === 0
        ? "No authenticated agent is available to take over. Authenticate at least one provider first."
        : `No authenticated agent available among [${available.join(", ")}].`,
    );
    this.name = "NoAuthenticatedAgentError";
  }
}

export class StaleStateError extends LaunchError {
  readonly reasons: readonly string[];
  constructor(reasons: readonly string[]) {
    super("stale-state", `Session state is stale relative to the current worktree:\n- ${reasons.join("\n- ")}`);
    this.name = "StaleStateError";
    this.reasons = reasons;
  }
}

/**
 * The provider's declared wire model is no longer available upstream (the
 * `modelVerify` preflight confirmed its absence from the provider catalog).
 * Thrown BEFORE any session is created or mutated (see Launcher.prepareLaunch),
 * so the launch never opens a session where every prompt would fail with
 * "There's an issue with the selected model". `detail` is built from catalog
 * text only — never secrets.
 */
export class ModelUnavailableError extends LaunchError {
  readonly providerId: string;
  readonly model: string;
  constructor(providerId: string, model: string, detail: string) {
    super(
      "model-unavailable",
      `Provider "${providerId}" routes wire model "${model}", which is no longer available upstream: ${detail}\n` +
        `Check the provider's current model catalog (\`continuum doctor\`), then retry the launch.`,
    );
    this.name = "ModelUnavailableError";
    this.providerId = providerId;
    this.model = model;
  }
}

/**
 * A provider's CONTINUUM-managed local inference server could not be made
 * ready (health probe failed and an auto-start timed out / exited, or the
 * port is held by an incompatible foreign process). Thrown BEFORE any
 * session is created or mutated, so a retry after fixing the server resumes
 * cleanly. `detail` is built from the lifecycle engine's own messages plus a
 * bounded server-log tail — never a secret (a local server carries none).
 */
export class LocalServiceUnavailableError extends LaunchError {
  readonly providerId: string;
  readonly endpoint: string;
  constructor(providerId: string, endpoint: string, detail: string, logTail?: string) {
    super(
      "local-service-unavailable",
      `Provider "${providerId}" is backed by a local service at ${endpoint} that could not be started or reached: ${detail}\n` +
        (logTail ? `\n--- server log (tail) ---\n${logTail.trimEnd()}\n-------------------------\n` : "") +
        `Next step: check the model path and \`mlx_lm\` install, run \`continuum local status ${providerId}\`, then retry the launch.`,
    );
    this.name = "LocalServiceUnavailableError";
    this.providerId = providerId;
    this.endpoint = endpoint;
  }
}

export class NoProjectError extends LaunchError {
  constructor() {
    super(
      "no-project",
      "No project found for the current directory, and none was named. Register with \"continuum project add\" first.",
    );
    this.name = "NoProjectError";
  }
}

/**
 * A proxy-routed provider's local dependency (the Tencent MemoryProxy) is
 * unreachable even after CONTINUUM's own bounded self-heal attempt — thrown
 * BEFORE any session is created or mutated (see Launcher.prepareLaunch), so
 * a retry after fixing the dependency always resumes cleanly. `detail` is
 * built entirely from HealthCheckResult/RepairOutcome text, which is
 * documented as always safe to print (no secrets).
 */
export class LocalDependencyUnavailableError extends LaunchError {
  readonly providerId: string;
  readonly endpoint: string;
  readonly sessionMode: string;
  constructor(providerId: string, endpoint: string, sessionMode: string, detail: string, repairAttempted: boolean) {
    const host = (() => {
      try {
        const u = new URL(endpoint);
        return u.port ? `${u.hostname}:${u.port}` : u.hostname;
      } catch {
        return endpoint;
      }
    })();
    super(
      "local-dependency-unavailable",
      `Provider "${providerId}" (${sessionMode} session) requires a local service at ${host} (local, not external) that is still unavailable` +
        `${repairAttempted ? " after an automatic recovery attempt" : ""}: ${detail}\n` +
        `Next step: run \`continuum doctor --repair\` for a detailed report, or start the Tencent memory stack manually, then retry the launch.`,
    );
    this.name = "LocalDependencyUnavailableError";
    this.providerId = providerId;
    this.endpoint = endpoint;
    this.sessionMode = sessionMode;
  }
}

/**
 * A CLI's own MCP config declares a `required` server whose bearer-token env
 * var CONTINUUM cannot supply (see launcher/mcp-credentials.ts). Thrown BEFORE
 * any session is created or mutated, so a failed preflight never disturbs
 * session/handoff state and a retry after fixing the credential is clean.
 * The message names servers, env vars, files, and fixes — never a value.
 */
export class McpCredentialMissingError extends LaunchError {
  readonly providerId: string;
  readonly envVars: readonly string[];
  constructor(providerId: string, envVars: readonly string[], detail: string) {
    super(
      "mcp-credential-missing",
      `Cannot launch ${providerId}: its MCP configuration requires ${envVars.join(", ")}, which is not available.\n${detail}\n` +
        `No session was created. Fix the credential, then launch again.`,
    );
    this.name = "McpCredentialMissingError";
    this.providerId = providerId;
    this.envVars = envVars;
  }
}
