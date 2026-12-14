# Claude Authentication Loop — Root-Cause Audit (read-only)

- Date: 2026-12-14 (evidence collected 15:4x–15:58 UTC)
- Branch / HEAD: `fix/codex-mcp-preflight-readiness` @ `6ee7975`
- Installed app: `/Users/home/Applications/CONTINUUM.app` (0.1.0-beta.1)
- Mode: read-only. No source, credentials, Keychain items, config, app bundle or branches modified. No logout, no OAuth initiated by the audit. Secrets redacted (Keychain inspected by attributes only, never `-g`/`-w`).

## 1. Symptom

`Sign in to agent → Claude` runs `claude auth login`, which prints `Login successful`, then CONTINUUM prints
`claude is installed but not authenticated` → `Claude is still not ready.` → main menu. Repeating does the same.

## 2. Confirmed root cause

**The login subprocess and the readiness subprocess run against different Claude config dirs, therefore different macOS Keychain items.**

| Subprocess | Code | Env | `CLAUDE_CONFIG_DIR` | Keychain service |
|---|---|---|---|---|
| Login `claude auth login` | `src/auth/cli-auth-adapter.ts:71-73` → `runInteractive` `:101-106` (`spawn(..., { stdio: "inherit" })`, **no `env`**) | inherits ambient `process.env` | ambient (unset when launched from the app's Terminal) → `~/.claude` default | `Claude Code-credentials` |
| Readiness `claude auth status` | `src/auth/cli-auth-adapter.ts:47-68` with `env: buildCheckEnv(capability)` `:91-98` | ambient minus `clearEnvVars` | forced `~/.claude-anthropic` (`presets.ts:120` via `manifest.ts:528-532`) | `Claude Code-credentials-c8ff9806` |
| Launched Claude session | launch plan (`providers/adapter.ts:135-156`, `launcher/spawn.ts`) | plan env | `~/.claude-anthropic` | `Claude Code-credentials-c8ff9806` |

Claude Code namespaces its Keychain item by `sha256(CLAUDE_CONFIG_DIR)[0:8]` whenever `CLAUDE_CONFIG_DIR` is set, and uses the bare `Claude Code-credentials` when unset. Login writes the bare item; status reads the suffixed one → `loggedIn:false` → rejection. Only the login path is out of line: readiness and actual launches already agree on `~/.claude-anthropic`.

### Exact rejection path

1. `cli/commands/interactive.ts:430-448` `signInAgentFlow` → `remediateAgent` `:233-249`
2. → `agents/agents.ts:225` `configure(id,"cli")` → `setupAndRecord` `:267-289`
3. → `auth/provider-setup.ts:108-118` `setupCli` → `cli-auth-manager.ts:39-41` → `cli-auth-adapter.ts:71-73` `login()` → `runInteractive` (**ambient env**) → exit 0 → `completed:true`
4. → `agents.ts:288` `verifier.verifyCli` → `auth-verifier.ts:94` `checkAuthenticated` → `cli-auth-adapter.ts:50` status with **isolated env** → `claude.ts:14-22` parses `{"loggedIn":false}` → `not-authenticated`
5. → `auth-verifier.ts:98-99` `"claude is installed but not authenticated"` → `agents.ts:289` throws `AgentValidationError` → `interactive.ts:244-246` prints it, returns `false` → menu.
6. Re-entering sign-in repeats steps 1-5 forever (login keeps succeeding into the wrong Keychain item).

## 3. Command evidence (redacted)

```
$ claude --version                      → 2.1.346 (Claude Code)   (/Users/home/.local/bin/claude)

$ claude auth status   (per CLAUDE_CONFIG_DIR, only non-secret keys shown)
<unset>                      exit=0 loggedIn=True  authMethod=claude.ai configDirectory=/Users/home/.claude
/Users/home/.claude          exit=1 loggedIn=False authMethod=none   ← same dir, but explicit env → different keychain key
/Users/home/.claude-anthropic exit=0 loggedIn=True  authMethod=claude.ai   (see §6: only after an out-of-band /login)
/Users/home/.claude-deepseek exit=1 loggedIn=False authMethod=none

sha256(config dir)[0:8]:
  ~/.claude          → ada5b946   (no keychain item)
  ~/.claude-anthropic→ c8ff9806
  ~/.claude-deepseek → f72e5b48
  ~/.claude-tencent  → cd58c4a8
  ~/.claude-oxalpha  → 40daa749

Keychain "Claude Code-credentials*" items (attributes only, mdat UTC):
  Claude Code-credentials           2026-12-14 15:51:23   ← CONTINUUM login (ambient env)
  Claude Code-credentials-c8ff9806  2026-12-14 15:54:48   ← /login in a CONTINUUM-launched Claude session (CLAUDE_CONFIG_DIR=~/.claude-anthropic)
  Claude Code-credentials-f72e5b48  2026-11-25
  Claude Code-credentials-40daa749  2026-08-25
  Claude Code-credentials-cd58c4a8  2026-08-17
```

The 15:51 write landed in the unsuffixed item, the one readiness never reads. This matches the observed loop exactly.

Status output schema: JSON on stdout. `loggedIn` boolean. Exit 0 when logged in and 1 when not. The parser (`claude.ts:14-22`) handles both exit paths correctly (`cli-auth-adapter.ts:54,60-63`). **The parser is not at fault.**

Timing: `claude auth status` takes about 0.05 s (8 s timeout). There is no readiness cache in `usability.ts` or `agents.ts` and every check re-spawns. **Timing and stale caches are not factors.**

## 4. Environment comparison (presence only)

| Var | Audit shell (Claude session launched by CONTINUUM) | Login child | Status child |
|---|---|---|---|
| `CLAUDE_CONFIG_DIR` | `/Users/home/.claude-anthropic` | ambient (Terminal: unset) | `/Users/home/.claude-anthropic` |
| `ANTHROPIC_BASE_URL` | unset | ambient (**not cleared**) | cleared |
| `ANTHROPIC_AUTH_TOKEN` | unset | ambient (**not cleared**) | cleared |
| `ANTHROPIC_API_KEY` | unset | ambient | ambient (not in Claude `clearEnvVars`) |
| `CLAUDE_CODE_SIMPLE` / model-identity vars | unset | ambient (**not cleared**) | cleared |
| `HOME` | `/Users/home` | same | same |
| `PATH` | app prepends `~/.local/bin:/usr/local/bin:/opt/homebrew/bin…` (`continuum-launch.sh`) | same | same |
| executable | `claude` → `/Users/home/.local/bin/claude` | same | same |

Shell profiles (`~/.zshrc`, `~/.zprofile`, `~/.zshenv`, `~/.bash_profile`) export none of `CLAUDE_CONFIG_DIR` / `ANTHROPIC_*`.

## 5. DeepSeek / provider leakage

- DeepSeek (`redirected`, `.claude-deepseek`), Tencent (`proxy-routed`) and GLM 5.2 Free (`redirected`, `.claude-oxalpha`) declare **no `cli` block** and get no `authEnv` (`manifest.ts:528-529`). Their redirect vars are set only in their own launch plans and are not exported to the CONTINUUM process. No leakage into Claude readiness was observed.
- **Latent risk (same bug class):** the login child does not clear anything. If CONTINUUM ever runs inside a shell or session that carries DeepSeek's `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `CLAUDE_CONFIG_DIR=~/.claude-deepseek`, `claude auth login` will target that config dir or endpoint. The status check strips those vars, so login and status disagree. The proposed fix closes this.
- `ANTHROPIC_API_KEY` is not in Claude's `clearEnvVars` (`presets.ts:121`). If it is set ambiently, `auth status` may report API-key auth instead of OAuth. This is pre-existing and out of scope, and is noted only.

## 6. Current state caveat

A `/login` run at 15:54:48 UTC inside a Claude session that CONTINUUM launched (env `CLAUDE_CONFIG_DIR=~/.claude-anthropic`) refreshed `Claude Code-credentials-c8ff9806`. **Claude readiness should now pass by accident.** The bug is still present: the next sign-in through the CONTINUUM menu will write to the wrong item again. Once the c8ff9806 token expires or is revoked, the loop comes back.

## 7. Build parity

- The app (`MacOS/launcher` → `Resources/continuum-launch.sh`) `exec`s `continuum` from PATH. `~/.local/bin/continuum` resolves to `/Users/home/Developer/Ai-tools/CONTINUUM/dist/cli/bin.js`, which is this repo.
- `dist/.continuum-build-ok` is dated 2026-12-04 11:10. `find src package.json tsconfig.json -newer marker` returns nothing, so the installed build equals source at HEAD `6ee7975`. The working tree is clean.
- `dist/auth/cli-auth-adapter.js:24,38,78` passes `buildCheckEnv` to the checks, and `:92` `spawn(executable,args,{stdio:"inherit"})` has no env. This is the same asymmetry as in source.

## 8. Regression attribution

- **Introduced by `5d38698` (2026-08-17) "fix: isolate native Claude auth detection".** That commit added `authEnv` and `buildCheckEnv` to `detectInstalled` and `detectAuthenticated` only. `login()` and `logout()` were left on ambient env.
- It stayed hidden while `Claude Code-credentials-c8ff9806` held a valid token, for example from an earlier `/login` inside a CONTINUUM-launched session. It surfaces once that token expires and the user signs in through the CONTINUUM menu.
- **HEAD `6ee7975` (provider-readiness / Codex MCP preflight) did not cause it.** It touched no file in `src/auth/`, and its `presets.ts` and `manifest.ts` changes are Codex `mcpLaunch` only. Its readiness changes (`launchBlocker`, `ModelUnavailableError`) apply only to agents already marked `ready`.

## 9. Agents affected by the same mechanism

The asymmetry applies wherever `toCliAuthCheckEnv` returns a value: a `native` `cliLaunch` with `configDirName` **and** a `cli` block.

| Agent | `authEnv`? | Affected |
|---|---|---|
| Claude (`claude`) | yes (`.claude-anthropic`) | **Yes** |
| Codex (`codex`) | no (native, no `configDirName`) | No: login and status both use ambient env |
| Antigravity (`agy`) | no | No |
| DeepSeek / Tencent / GLM 5.2 Free | no `cli` block | No CLI login |
| User-defined agents (`agents.ts:105-128`) | no `cliLaunch` | No |
| Any future native Claude-family manifest with `configDirName` + `cli` | yes | Yes, unless fixed generically |

Other readers of the same readiness check, which all show the "not authenticated" result consistently: `launcher/usability.ts:137`, `launcher/launcher.ts:338-340`, `cli/commands/providers.ts:70`, `auth/doctor.ts:74`.

## 10. Proposed fix (smallest, reuses existing infrastructure)

Make login and logout use the **same** env builder as the checks. That is one function, already provider-data-driven. Codex, Antigravity and user agents keep `undefined`, which means inherit exactly as before.

```diff
--- a/src/auth/cli-auth-adapter.ts
+++ b/src/auth/cli-auth-adapter.ts
@@ async login(): Promise<CliLoginResult> {
-      return runInteractive(capability.executable, [...capability.loginArgs]);
+      return runInteractive(capability.executable, [...capability.loginArgs], buildCheckEnv(capability));
     },
@@ async logout(): Promise<CliLoginResult | undefined> {
       if (!capability.logoutArgs) return undefined;
-      return runInteractive(capability.executable, [...capability.logoutArgs]);
+      return runInteractive(capability.executable, [...capability.logoutArgs], buildCheckEnv(capability));
     },
@@
-function runInteractive(executable: string, args: string[]): Promise<CliLoginResult> {
+function runInteractive(executable: string, args: string[], env?: NodeJS.ProcessEnv): Promise<CliLoginResult> {
   return new Promise((resolve, reject) => {
-    const child = spawn(executable, args, { stdio: "inherit" });
+    const child = spawn(executable, args, { stdio: "inherit", ...(env ? { env } : {}) });
```

Optional: rename `buildCheckEnv` to `buildAuthEnv` and update the doc comments (`cli-auth-adapter.ts:83-90`, `types.ts:81-93`) to say the isolation covers login and logout too.

Optional diagnostic (no behavior change): when `setupCli` completed but `verifyCli` returns `missing`, report `"login completed but <exe> still reports not authenticated in <resolved config dir>"`. This turns any future mismatch into a precise message instead of a silent loop. It would live in `agents.ts:288-289`.

Not recommended: copying or migrating Keychain items between services, falling back to the unsuffixed item, or caching. Each of these duplicates or bypasses Claude Code's own credential handling.

Migration note: after the fix, users whose only valid login is in the unsuffixed item sign in once through CONTINUUM. That writes c8ff9806, which is the item launches already use. No credential moves.

## 11. Regression test plan

Add `src/auth/__tests__/cli-auth-adapter.test.ts`. Inject a fake executable, a tiny script on a temp PATH that records `CLAUDE_CONFIG_DIR` / `ANTHROPIC_*` to a temp file and emits status JSON. No real `claude` and no Keychain access.

1. **Login/status env parity (core regression).** Given a capability with `authEnv{configDirName:".claude-anthropic", clearEnvVars:[ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_SIMPLE]}` and an ambient env with `CLAUDE_CONFIG_DIR=/tmp/other` and `ANTHROPIC_BASE_URL=x`, the recorded env for `login()` must equal the env for `detectAuthenticated()`: same `CLAUDE_CONFIG_DIR` (`$HOME/.claude-anthropic`), and the cleared vars absent. Run the same assertion for `logout()`.
2. **Successful login, then immediate readiness.** The fake CLI's login writes a marker under `$CLAUDE_CONFIG_DIR`, and status returns `{"loggedIn":true}` only if the marker exists in **its** `CLAUDE_CONFIG_DIR`. Then `AgentManager.configure("claude","cli")` returns `usable:true` on the first try, and `listDescriptors()` shows `ready` with no restart.
3. **Provider isolation.** Ambient `CLAUDE_CONFIG_DIR=~/.claude-deepseek`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` (DeepSeek-shaped) must not reach the Claude login or status child. Codex and Antigravity capabilities without `authEnv` must still inherit ambient env unchanged (`env` option omitted).
4. **Genuine failure stays a failure.** Login exits 0 but status reports `{"loggedIn":false}` → `AgentValidationError` with the existing detail. Login exits non-zero → `did not complete (exit N)`. Status prints non-JSON → `unknown` → `"could not be determined"`, never `ok`.
5. **No infinite loop.** Drive `signInAgentFlow` with a fake prompt. After one failed verification it prints the error, returns to the menu, and makes exactly **one** `login()` call per user selection, with no automatic retry. With the parity fix and the fake CLI from test 2, it prints `✓ Claude is ready.` after one login.
6. **Manifest wiring.** `manifestToAuthMetadata(claudeManifest).cli.authEnv.configDirName === ".claude-anthropic"`, and `codexManifest` / `antigravityManifest` have no `authEnv`. This guards §9.

Run order: the new adapter test first, then `src/auth`, `src/agents`, `src/cli/commands/__tests__/interactive.test.ts`, then the full suite.

## 12. Status

Audit approved 2026-12-14 → implemented (§13).

## 13. Implementation (fix commit `2b0bd28`, branch `fix/codex-mcp-preflight-readiness`)

### Changes
| File | Change |
|---|---|
| `src/auth/cli-auth-adapter.ts` | Private `buildCheckEnv` → exported `buildCliAuthEnv`, the single env builder now used by `detectInstalled`, `detectAuthenticated`, **`login`, `logout`**. `runInteractive` takes the env (omitted when `undefined` → inherit, unchanged for non-isolated CLIs). New `cliAuthConfigDir(capability)` (diagnostic path only). |
| `src/auth/auth-verifier.ts` | `verifyCli` "not authenticated" / "could not be determined" details append `(checked config dir <path>)` for isolated providers. |
| `src/agents/agents.ts` | When a CLI login completed but verification fails: `sign-in completed, but <detail>`. |
| `src/auth/types.ts` | Doc comment: isolation covers all auth operations. |
| `src/auth/__tests__/claude-auth-isolation.test.ts` | New, 12 tests (below). |

Not changed: manifests/presets, launch plan / `spawn.ts`, Keychain, credentials, config. No migration/merge/delete of Keychain items. Codex, Antigravity, DeepSeek, Tencent, GLM, user agents: identical behavior (`buildCliAuthEnv` returns `undefined` → inherit).

Env parity after fix (native Claude): install detection, status, login, logout, post-login verify → `buildCliAuthEnv` → `CLAUDE_CONFIG_DIR=~/.claude-anthropic`, `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`/model-identity vars/`CLAUDE_CODE_SIMPLE` cleared. Agent execution → launch plan `configDir=.claude-anthropic` resolved by the same `resolveConfigDir`, clearing a subset of the auth clear-list (test 1b pins this, so drift fails CI).

### Regression tests (`claude-auth-isolation.test.ts`)
Fake `claude` on temp PATH; temp `HOME`; per-`CLAUDE_CONFIG_DIR` marker store models the Keychain (unset → separate "unsuffixed" store). Ambient env is DeepSeek-shaped (`CLAUDE_CONFIG_DIR=~/.claude-deepseek`, `ANTHROPIC_BASE_URL`, dummy `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_SIMPLE=1`).
1. Env parity — version/status/login/logout all record the isolated dir + cleared vars; `buildCliAuthEnv` dir == launch-plan dir; parent env not mutated.
2. Immediate readiness — `configure("claude","cli")` → one login → `usable:true`, descriptor `ready`; already-authenticated isolated session → `ready` with **zero** login calls.
3. Provider isolation — DeepSeek-dir or unsuffixed-default credential does not make Claude ready; non-isolated CLIs still inherit ambient env for all four operations.
4. Genuine failures — login exit 0 but still logged out → `sign-in completed, but claude is installed but not authenticated (checked config dir …)` (no secret in message); login exit 3 → `did not complete (exit 3)`; non-JSON status → `invalid`, never `ok`.
5. No loop — menu Manage agents → Sign in → Claude: success prints `✓ Claude is ready.` after 1 login; failure prints diagnostic + `still not ready`, returns to menu, exactly 1 login.
6. Manifest wiring — only `claude` among bundled manifests has `authEnv` (`.claude-anthropic`); Codex/Antigravity/DeepSeek/GLM have none.

Mutation check: reverting only login/logout to ambient env fails 3 tests (1a, 2a, 5a) — the loop is reproduced; restored afterwards.

### Results
| Gate | Result |
|---|---|
| Targeted (`src/auth`, `src/agents`, interactive, antigravity-usability) | 104/104 pass (pre-existing) + 12/12 new |
| Full suite `npm test` | 116 files, **1052 passed, 1 skipped, 0 failed** |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |

### Build / installed app verification
- Rebuilt with the app's own mechanism (`npm run build` + `touch dist/.continuum-build-ok`, as `Contents/Resources/continuum-launch.sh` does). `find src package.json tsconfig.json -newer dist/.continuum-build-ok` → 0 files, so the app will not rebuild and runs this build.
- `~/.local/bin/continuum` → `/Users/home/Developer/Ai-tools/CONTINUUM/dist/cli/bin.js` (unchanged link). `dist/auth/cli-auth-adapter.js:60,65` pass `buildCliAuthEnv(capability)` to login/logout; `dist/auth/auth-verifier.js:73` and `dist/agents/agents.js:210` carry the diagnostics.

### Runtime verification (non-destructive; no login/logout performed)
```
$ env -u CLAUDE_CONFIG_DIR continuum providers          # Terminal-like env
claude: authenticated (cli) — paid
$ CLAUDE_CONFIG_DIR=~/.claude-deepseek ANTHROPIC_BASE_URL=<dummy> ANTHROPIC_AUTH_TOKEN=<dummy> CLAUDE_CODE_SIMPLE=1 continuum providers
claude: authenticated (cli) — paid
$ node -e '<installed dist> buildCliAuthEnv(claude)'   # with CLAUDE_CONFIG_DIR unset + dummy ANTHROPIC_*
login/status/logout CLAUDE_CONFIG_DIR = /Users/home/.claude-anthropic   → Keychain service "Claude Code-credentials-c8ff9806"
ANTHROPIC_BASE_URL cleared · ANTHROPIC_AUTH_TOKEN cleared · CLAUDE_CODE_SIMPLE cleared
```
Existing authenticated session recognized without a new login. Keychain item `mdat` unchanged by this work (`Claude Code-credentials` 15:51:23Z, `-c8ff9806` 15:54:48Z, `-f72e5b48` 2026-11-25).

### Remaining risks
- The menu's interactive OAuth path itself was not exercised live (forbidden without approval); covered by the fake-CLI tests and the dist env check above. A future CONTINUUM-menu sign-in will now write `-c8ff9806`.
- The pre-fix login left a valid credential in the unsuffixed `Claude Code-credentials` item (used by plain `claude` outside CONTINUUM). Intentionally untouched.
- `ANTHROPIC_API_KEY` is still not in Claude's `clearEnvVars` (pre-existing, §5); an ambient key could make `auth status` report API-key auth. Out of scope.
- Isolation keys on Claude Code's current behavior of namespacing the Keychain by `CLAUDE_CONFIG_DIR`; if upstream changes that, test 1 still guarantees login/status/launch parity.
