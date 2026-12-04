export class ProjectNotFoundError extends Error {
  readonly key: string;
  constructor(key: string) {
    super(`No project matches "${key}". Run "continuum project list" to see registered projects.`);
    this.name = "ProjectNotFoundError";
    this.key = key;
  }
}

export class ProjectAlreadyExistsError extends Error {
  readonly nameOrId: string;
  constructor(nameOrId: string, detail: string) {
    super(`Cannot add project: ${detail}`);
    this.name = "ProjectAlreadyExistsError";
    this.nameOrId = nameOrId;
  }
}

export class ProjectConflictError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "ProjectConflictError";
  }
}

/**
 * A project name that would be confused with menu navigation or a numeric
 * selection (empty, digits only — e.g. "0" typed as "Back" at the name
 * prompt). Rejected at the registry so every entry point is covered.
 */
export class InvalidProjectNameError extends ProjectAlreadyExistsError {
  constructor(name: string) {
    super(name, `invalid project name "${name}" — a name must contain at least one non-digit character (numbers are reserved for menu selection)`);
    this.name = "InvalidProjectNameError";
  }
}

/** True when `name` is unusable as a project name (empty or digits only). */
export function isInvalidProjectName(name: string): boolean {
  const n = name.trim();
  return n.length === 0 || /^\d+$/.test(n);
}
