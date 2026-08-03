---
description: Bootstrap kantoku for THIS repository — detect the project's stack, discover its real lint/test/build commands, and generate the `.kantoku/pipeline.json` overlay that points kantoku's implementation and devops gates at them. Use for first-time setup of a repo ("set up kantoku here", "onboard this repo", "wire kantoku to my tests", "initialize kantoku for a .NET/Node/Go/Python project"). Detects the stack and writes/validates config; edits config only, never the conductor.
argument-hint: "[optional: hints like 'pnpm monorepo, app in packages/web' or 'use dotnet test']"
---

# onboard

Bootstrap kantoku for the **current repository**. Your job: figure out how this
project *actually* lints, tests, and builds, then write a minimal
`.kantoku/pipeline.json` **overlay** so kantoku's gates run those commands. You
edit config only — never the conductor code.

The end state is a repo where the user can state an engineering request and
kantoku enforces *their* real gates with zero further setup.

Optional hint from the user: $ARGUMENTS

## What you produce

1. `<repo>/.kantoku/pipeline.json` — an overlay that `extends` the bundled default
   and overrides only the two command gates:
   - **`implementation`** → the project's lint + type-check + test commands.
   - **`devops`** → the project's build/package command.
2. `.kantoku/runs/` added to `.gitignore` (run state must not be committed).
3. A passing validation smoke-test proving the overlay loads.

You inherit everything else from the default (the product/architecture/accept
artifact gates, the human-approval gates, personas, profiles). Only the command
gates are project-specific, so that's all you write.

## Golden rules

1. **Discover, don't guess.** Read the project's own manifests to find the real
   command names. A `test` script may be `vitest`, `jest`, `mocha`; a .NET repo
   may need a `--no-restore` flag; a Makefile may already define `make test`.
   Prefer a command the project demonstrably defines over a generic default.
2. **Prefer the repo's canonical runner.** If `package.json` has a `scripts.test`,
   wire `npm run test` (or the repo's package manager — see detection), not the
   underlying tool directly.
3. **One responsibility per gate command.** Give each its own `label` so a red
   gate names exactly what failed (`lint`, `type-check`, `test`, `build`).
4. **Only include gates that exist.** If there's no linter or no type-check step,
   omit it rather than inventing one. Never wire a command you haven't confirmed
   the project can run. If a whole gate would be empty, ask the user before
   leaving `implementation` with only a test command (that's fine) or empty.
5. **Never touch `src/`.** This skill writes config + `.gitignore` only.

## Step 1 — detect the stack

Search the repo root (and obvious subdirs for monorepos) for marker files. Do this
with the file-search tools, not by assuming:

| Marker | Stack | Package manager signal |
|--------|-------|------------------------|
| `*.sln`, `*.csproj`, `*.fsproj` | .NET | — |
| `package.json` | Node/TS | `pnpm-lock.yaml`→pnpm, `yarn.lock`→yarn, `bun.lockb`→bun, else `package-lock.json`/none→npm |
| `pyproject.toml`, `setup.cfg`, `tox.ini` | Python | `poetry.lock`→poetry, `uv.lock`→uv, else pip |
| `go.mod` | Go | go toolchain |
| `Cargo.toml` | Rust | cargo |
| `pom.xml`, `build.gradle`(`.kts`) | JVM | maven / gradle |
| `Gemfile` | Ruby | bundler |
| `Makefile`, `Justfile` | task runner | prefer its `test`/`build`/`lint` targets |

A repo can match several (e.g. a Node front-end + a .NET API). For a monorepo,
note **where** each command must run — you'll set `cwd` per command (relative to
the repo root).

## Step 2 — map the stack to gate commands

Confirm each command against what the project actually defines (scripts, targets,
tool config). Typical mappings — adapt to what you find:

| Stack | implementation (lint / type-check / test) | devops (build) |
|-------|--------------------------------------------|----------------|
| .NET | `dotnet format --verify-no-changes` · *(type-check covered by build)* · `dotnet test` | `dotnet build -c Release` |
| Node/TS (npm) | `npm run lint` · `npm run type-check` · `npm test` | `npm run build` |
| pnpm | `pnpm lint` · `pnpm type-check` · `pnpm test` | `pnpm build` |
| yarn | `yarn lint` · `yarn type-check` · `yarn test` | `yarn build` |
| Python (poetry) | `poetry run ruff check .` · `poetry run mypy .` · `poetry run pytest` | `poetry build` |
| Python (uv/pip) | `ruff check .` · `mypy .` · `pytest` | `python -m build` |
| Go | `gofmt -l .` / `golangci-lint run` · `go vet ./...` · `go test ./...` | `go build ./...` |
| Rust | `cargo fmt --check` · `cargo clippy -- -D warnings` · `cargo test` | `cargo build --release` |
| Maven | `mvn -q checkstyle:check` · — · `mvn -q test` | `mvn -q package` |
| Gradle | `./gradlew check` · — · `./gradlew test` | `./gradlew build` |

Only keep the columns the repo supports. Drop `--flags` the project doesn't use.
If a `Makefile`/`Justfile` defines the canonical targets, prefer `make test` etc.

## Step 3 — write the overlay

Each command is `{ "label": <name>, "run": [<bin>, <arg>, …] }`, with an optional
`"cwd"` (relative to the repo root) for monorepos. `run` is an **argv array** — no
shell, so no pipes/`&&`; if you need composition, add it to the project's own task
runner (a `package.json` script, a Make target) and call that, rather than
inventing a wrapper script the repo wouldn't otherwise have.

A command whose first element is `kantoku:<name>` resolves to a **bundled gate
script** — reuse these instead of writing your own:

| Script | Purpose | Wire it into |
|--------|---------|--------------|
| `kantoku:require-fresh-branch` | Fetch the default branch and fail unless the branch already contains its tip, telling the agent to rebase and resolve conflicts. Read-only, no network writes. | `implementation` (already in the default) |
| `kantoku:open-pr` | Push the branch and open (or reuse) its PR. Idempotent, never commits. Optional arg = base branch (default: repo default). Needs authenticated `gh`. | `accept` |

Only wire `kantoku:open-pr` if the user wants runs to land as a pull request —
**ask** if it isn't clear from their request. Write `<repo>/.kantoku/pipeline.json`:

```jsonc
{
  "extends": "kantoku:default",
  "phases": {
    "implementation": {
      "hardGate": {
        "commands": [
          { "label": "branch-freshness", "run": ["kantoku:require-fresh-branch"] },
          { "label": "format", "run": ["dotnet", "format", "--verify-no-changes"] },
          { "label": "test", "run": ["dotnet", "test", "--no-restore"] }
        ]
      }
    },
    "devops": {
      "hardGate": {
        "commands": [
          { "label": "build", "run": ["dotnet", "build", "-c", "Release"] }
        ]
      }
    }
  }
}
```

Monorepo example (front-end app in `apps/web`, API in `services/api`):

```jsonc
{
  "extends": "kantoku:default",
  "phases": {
    "implementation": {
      "hardGate": {
        "commands": [
          { "label": "branch-freshness", "run": ["kantoku:require-fresh-branch"] },
          { "label": "web-lint", "run": ["pnpm", "lint"], "cwd": "apps/web" },
          { "label": "web-test", "run": ["pnpm", "test"], "cwd": "apps/web" },
          { "label": "api-test", "run": ["dotnet", "test", "--no-restore"], "cwd": "services/api" }
        ]
      }
    },
    "devops": {
      "hardGate": {
        "commands": [
          { "label": "web-build", "run": ["pnpm", "build"], "cwd": "apps/web" },
          { "label": "api-build", "run": ["dotnet", "build", "-c", "Release"], "cwd": "services/api" }
        ]
      }
    }
  }
}
```

The conductor deep-merges this onto the default: everything you omit (the
product/architecture/accept artifact gates, approvals, profiles, personas) is
inherited. A phase's `commands` array is **replaced wholesale**, so list every
command you want for that phase — including `branch-freshness`, which you would
otherwise lose from the default `implementation` gate. If a command is slow, add
`"timeoutSec": <n>` to the phase's `hardGate` (it defaults to a few minutes).

> **Self-host repos** (kantoku vendored into the repo, not installed as a plugin)
> edit the full `.kantoku/pipeline.json` array directly instead of an overlay —
> in that case just replace the `implementation`/`devops` `commands` in place.

## Step 4 — ignore run state

Ensure `.gitignore` contains `.kantoku/runs/` (create/append if missing). Never
commit run state or artifacts.

## Step 5 — validate (required)

Prove the overlay loads and the gate reflects your commands. When kantoku is
installed as a **plugin**, run the debug CLI from the plugin and point it at this
repo:

```bash
# from the repo root; adjust <plugin> to the installed plugin path
KANTOKU_PROJECT_ROOT="$PWD" node "<plugin>/.kantoku/bin/harness.mjs" start "onboarding smoke-test" --session onboard
KANTOKU_PROJECT_ROOT="$PWD" node "<plugin>/.kantoku/bin/harness.mjs" status --session onboard
KANTOKU_PROJECT_ROOT="$PWD" node "<plugin>/.kantoku/bin/harness.mjs" cancel --session onboard
```

In a **self-host** repo it's simply `node .kantoku/bin/harness.mjs start …`.

`status` must show the pipeline loaded without error. If `start` throws (bad JSON,
unknown phase id, malformed command), fix the overlay and re-run. Do **not** run
the actual gate commands here — kantoku runs them during a real
`workflow_submit`; onboarding only confirms the config parses and merges.

## Step 6 — hand off

Report what you wired: the detected stack(s), each gate command (with `cwd` if
set), any gate you intentionally left out and why, and that `.kantoku/runs/` is
git-ignored. Tell the user they can now state an engineering request and kantoku
will enforce these gates. If you were unsure about any command, say so and point
them at the **`customize-pipeline`** skill to adjust.
