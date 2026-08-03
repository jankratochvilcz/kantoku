# .kantoku — Copilot-fronted, deterministic engineering loop

A gate-enforced engineering pipeline that runs **inside** a GitHub Copilot CLI
session. You state what you want; a deterministic TypeScript **conductor** drives
the work through fixed phases with **hard quality gates that cannot be skipped or
drifted past**. Copilot is the only LLM/executor — the conductor never calls a
model. It owns phase order, gate evaluation, persistence, human-in-the-loop
approvals, and the non-linear "Project Manager can send the run back" routing.

Implemented in **pure ESM/TypeScript with zero Python and zero runtime
dependencies** (Node built-ins only).

## Pipeline (config-driven, non-linear)

```
product ─▶ architecture ─▶ implementation ─▶ devops ─▶ accept
  │            │                │                │         │
  └── the Project Manager reviews completeness at every gate and can
      route the run BACK to an earlier phase (revertableTo edges).
```

| Phase            | Persona          | Edits source? | Hard gate |
|------------------|------------------|---------------|-----------|
| `product`        | Product Manager  | no  | `product-spec.md` has Objective/Scope/Non-goals/Exit criteria |
| `architecture`   | Architect        | no  | `tech-spec.md` has design/scope-files/e2e/resiliency/observability |
| `implementation` | Dev + Designer   | **yes** | configured verification commands (default lint + type-check + test) all green |
| `devops`         | DevOps           | no  | configured build command green + `deploy-report.md` |
| `accept`         | Project Manager  | no  | all prior gates green + `acceptance-report.md` |

Human-approval gates: **product-spec**, **commit-push** (before any git write),
**prod-deploy**. Profiles: `standard` (default), `high-risk` (adds architecture
approval), `spike` (skips devops).

The command gates in `pipeline.json` ship with generic `npm run …` placeholders.
Point them at your project's real verification commands — see the
`customize-pipeline` skill.

## How enforcement works (three cooperating layers)

1. **Extension** `.github/extensions/kantoku/extension.mjs` — exposes the
   `workflow_*` tools (`start`, `status`, `submit`, `approve`, `result`,
   `cancel`). Only the coarse flow is exposed, so phases can't be skipped.
2. **`agentStop` hook** `.github/hooks/kantoku-agent-stop.json` — blocks
   turn-end while the active phase's gate is red / the phase is incomplete
   (except while awaiting a human).
3. **`preToolUse` hook** `.github/hooks/kantoku-pre-tool-use.json` — denies
   source edits in every phase except `implementation`. "Source" means anything
   inside PROJECT_ROOT other than `.kantoku/runs/`, `plan.md`, and the Copilot
   session-state dir. Membership is decided by the project root alone, so a
   checkout that happens to live under the system temp dir is governed like any
   other.

All three read the **same on-disk run state**, so the guarantee holds even if the
extension fails to load. The hooks fail **open** on an internal error (they never
trap you); the source-edit hook denies only when it positively determines an
out-of-phase edit.

> When installed as a **plugin**, the same two hooks are registered via the
> repo-root `plugin.hooks.json` (pointing at `${PLUGIN_ROOT}/.kantoku/bin/hook-*.mjs`)
> instead of the `.github/hooks/*.json` files, and the extension is contributed by
> the plugin manifest. Enforcement is identical.

## Two ways it runs: plugin vs self-host

kantoku resolves **two independent roots**:

- **PLUGIN_DIR** — where the engine lives (this `.kantoku/`: `src/`, `bin/`, the
  bundled default `pipeline.json`, and `personas/`). Derived from the module's own
  location, so it works whether the code is vendored in your repo or installed in
  the Copilot plugin cache.
- **PROJECT_ROOT** — the consuming repository. Runs, artifacts, and your config
  overlay all live here. It is resolved **lazily, on first use** — never at import
  time — because in plugin layout the extension imports the engine long before the
  host tells it which session (and therefore which repo) it is serving.

  Resolution order, first match wins:

  1. **`KANTOKU_PROJECT_ROOT`** — an explicit assertion by a human, a test, or a
     host. Obeyed verbatim, exempt from the plausibility guard below.
  2. **A host pin.** The Copilot extension and both hook scripts call
     `setProjectRoot()` as soon as they learn the session's working directory
     (`workingDirectory` is on every SDK hook input; the extension also queries
     `workspaces.getWorkspace()` → `git_root ?? cwd`). This is what makes the
     extension and the hooks agree on one root.
  3. **A guarded walk-up from `process.cwd()`** to the nearest ancestor with `.git`
     (strong signal) or a non-plugin `.kantoku/` (weak fallback). This is what makes
     self-host mode and direct `harness.mjs` use work with zero configuration.
  4. **Nothing — it throws `KantokuProjectRootError`.**

  **There is no `process.cwd()` fallback.** Steps 2 and 3 additionally refuse any
  candidate that cannot plausibly be a project: the Copilot home (`~/.copilot` or
  `$COPILOT_HOME`, which is the extension host's cwd in plugin layout), `$HOME`
  itself, kantoku's own engine directory, the filesystem root, and anything that
  does not exist.

  > **Host contract.** The resolution is memoised, and `projectRootInfo()` is what
  > *performs* it — so a host must not treat "a root exists" as "my work is done"
  > and skip its own `setProjectRoot()` call. A walk-up can succeed for the wrong
  > reason whenever the host process's cwd sits in a different repo than the
  > session it serves (sibling git worktrees, `copilot` launched from elsewhere).
  > Check `projectRootInfo().source` and keep pinning unless it is already `env` or
  > `host-pin`. `setProjectRoot()` clears the memo, so a later, better signal always
  > wins; anything derived from the root (the pipeline config cache included) is
  > keyed so it follows the correction rather than going stale.

  > **Why it refuses rather than guesses.** Falling back to cwd let kantoku adopt
  > `~/.copilot` as "the repo" when installed as a plugin. That one wrong answer
  > silently voided three guarantees at once: gate commands ran in the wrong
  > directory and always failed; `decideEdit()` treated every real repo file as
  > "outside the repo" and so allowed source edits in **every** phase; and the
  > extension wrote run state to `~/.copilot/.kantoku/runs/` while the hooks — which
  > the CLI spawns with the repo as cwd — read `<repo>/.kantoku/runs/`, saw no
  > active run, and enforced nothing. A loud failure naming `KANTOKU_PROJECT_ROOT`
  > is strictly better than a confident wrong answer.

  The two hooks stay **fail-open** when the root is unknown (they must never trap
  you), but they now say so explicitly instead of silently allowing everything:
  `agentStop` emits `_kantokuEnforcement: "off"`, and `preToolUse` allows with a
  reason that begins "kantoku: enforcement is OFF". `workflow_status` reports the
  resolved root and which of the four sources produced it.

That split gives two supported layouts:

- **Plugin install (recommended).** kantoku is installed as a Copilot plugin; the
  engine stays in the plugin cache. Your repo contributes only an optional
  `.kantoku/pipeline.json` **overlay** (and optional `.kantoku/personas/*.md`
  overrides). Run state is written to `<your-repo>/.kantoku/runs/`.
- **Self-host.** This whole `.kantoku/` directory is copied into your repo. Here
  PLUGIN_DIR and `<PROJECT_ROOT>/.kantoku` coincide, so you edit the shipped
  `pipeline.json`/`personas/` directly and runs land in the same tree.

Config resolution is **project-first**: a `.kantoku/pipeline.json` in PROJECT_ROOT
wins; otherwise the bundled default is used. When the project file sets
`extends` + a `phases` **object**, it is deep-merged onto the default (an overlay);
when `phases` is an **array**, it replaces the default wholesale. Personas resolve
the same way — a project `personas/<id>.md` overrides the bundled one. See the
`customize-pipeline` skill.

## Layout

```
.kantoku/
  pipeline.json         # phases, gates, approvals, revert edges, profiles (edit me)
  personas/*.md         # per-phase persona instructions (edit me)
  scripts/*.sh          # bundled gate helpers, referenced as `kantoku:<name>`
  src/                  # conductor: paths, pipeline, store, gates, render, conductor
  bin/
    hook-agent-stop.mjs     # agentStop enforcement (reads stdin payload)
    hook-pre-tool-use.mjs   # preToolUse enforcement (reads stdin payload)
    harness.mjs             # debug/test CLI (drive & inspect runs, simulate hooks)
  runs/                 # gitignored runtime state + artifacts
```

## Bundled gate scripts

A few gate steps are identical in every repo, so kantoku ships them under
`scripts/`. A command whose first element is `kantoku:<name>` resolves to one of
these instead of being looked up on PATH:

| Script | Purpose |
|--------|---------|
| `kantoku:require-fresh-branch` | Fetch the default branch and fail unless the current branch already contains its tip, with rebase-and-resolve instructions in the failure output. Wired into `implementation` by default. Read-only — fetches into the remote-tracking ref only, never merges, commits or pushes. Skips (green) when the branch *is* the base branch, when the repo has no remote, or when `KANTOKU_BRANCH_FRESHNESS` is `off`; fails when it cannot determine the answer. `KANTOKU_FRESHNESS_REMOTE` overrides the remote (default `origin`). |
| `kantoku:open-pr` | Push the current branch and open (or reuse) its pull request. Idempotent, never commits, refuses on a dirty tree / detached HEAD / base branch / no commits ahead. Optional argument = base branch (default: the repo's default branch). Requires an authenticated `gh`. |

```jsonc
{ "label": "branch-freshness", "run": ["kantoku:require-fresh-branch"] }
{ "label": "open-pr", "run": ["kantoku:open-pr", "main"] }
```

Resolution is **project-first**, exactly like personas: `<PROJECT_ROOT>/.kantoku/scripts/<name>`
wins over the bundled `<PLUGIN_DIR>/scripts/<name>` (`.sh`, `.mjs` and `.js`
suffixes are tried), so a repo can override a helper without touching its gate
config. An unresolvable `kantoku:` name fails the gate with a clear message
rather than a spawn error.

## Using it

First-time setup: invoke the **`onboard`** skill (*"set up kantoku here"*) — it
detects the repo's stack, wires the `implementation`/`devops` gates to the real
lint/test/build commands, writes `.kantoku/pipeline.json`, and git-ignores runs.

Then, in a Copilot session, invoke the **`kantoku`** skill (or just state an
engineering request — the extension nudges Copilot to start a run). From then on
the tools + hooks keep the work on rails. Use **`customize-pipeline`** to adjust a
gate later.

## Debugging without Copilot

The CLI drives the conductor directly:

```bash
node .kantoku/bin/harness.mjs start "Add dark mode" --session dev
node .kantoku/bin/harness.mjs status --session dev
node .kantoku/bin/harness.mjs submit <runId> product --advance   # auto-attest judgments
node .kantoku/bin/harness.mjs approve <runId> product-spec approve
node .kantoku/bin/harness.mjs revert <runId> architecture product --reason "spec vague"
node .kantoku/bin/harness.mjs agentstop --session dev             # simulate the hook
node .kantoku/bin/harness.mjs edit --session dev --path src/x.ts  # simulate the hook
node .kantoku/bin/harness.mjs list
```

## Customizing

- **Phases / gates / approvals / profiles:** edit `pipeline.json`.
- **Persona behaviour:** edit `personas/*.md`.
- No conductor code change is needed for either. See the `customize-pipeline`
  skill for a guided walkthrough (adding a command gate, a required artifact
  section, a new phase, or an approval gate).
