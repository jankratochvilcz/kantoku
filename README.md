# kantoku 監督

**A deterministic, gate-enforced engineering loop that runs inside a GitHub
Copilot CLI session.** You state what you want; a TypeScript *conductor* drives
the work through fixed phases — **product → architecture → implementation →
devops → accept** — with **hard quality gates that cannot be skipped or drifted
past**, human-approval checkpoints, and a Project Manager that can route the run
back when an earlier phase was wrong.

Copilot does all the thinking and building. The conductor never calls a model —
it just owns phase order, gate evaluation, persistence, and the rails. The result
is an agentic dev loop where **the quality gates you define are guaranteed to
run**, not merely suggested.

- Pure **ESM/TypeScript**, **zero Python**, **zero runtime dependencies** (Node
  built-ins only).
- Enforcement lives in **git-committed hooks + an extension** that all read the
  same on-disk run state — so the guarantee holds even if the extension fails to
  load.
- Everything is **config**: phases, gates, approvals and personas are edited in
  JSON/Markdown, no conductor code changes.

> `kantoku` (監督) — "supervisor / director".

## The guarantee

Once a run is active you **cannot end a turn while the current phase's gate is
red**, and you **cannot edit source code outside the `implementation` phase**.
Both are enforced by deterministic subprocess hooks, not by the model's goodwill.

## Requirements

- [GitHub Copilot CLI](https://github.com/github/copilot-cli)
- Node.js 18+ (conductor and hooks; built-ins only)

## Install (recommended: as a Copilot plugin)

```bash
copilot plugin marketplace add jankratochvilcz/kantoku
copilot plugin install kantoku@kantoku
```

The plugin bundles the **engine** (conductor), the `workflow_*` extension, the
enforcement hooks, and the two skills. Nothing is copied into your repo, and there
is nothing to keep in sync.

## Use it

1. Open your repository in a Copilot CLI session (with the plugin enabled).
2. State an engineering request — e.g. *"add a dark-mode toggle"* — or invoke the
   **`kantoku`** skill. Copilot starts a run and is now **on rails**.
3. It advances through **product → architecture → implementation → devops →
   accept**. It **cannot end a turn while the current phase's gate is red**, and
   **cannot edit source outside `implementation`**.
4. Approve at the human checkpoints when asked: **product-spec**, **commit-push**
   (before any git write), **prod-deploy**.

That's the whole loop. The gates you define are guaranteed to run.

## Point the gates at your project's commands

kantoku ships generic `npm run …` gate placeholders. The fastest way to wire your
real commands is to **run the `onboard` skill** in a Copilot session — it detects
your stack (`.sln`→dotnet, `package.json`→npm/pnpm, `go.mod`→go, `pyproject.toml`→
pytest, …), discovers the actual lint/test/build commands, writes the overlay
below, and git-ignores run state:

> *"onboard this repo"* / *"set up kantoku here"* → invokes the **`onboard`** skill.

Or write it by hand — a tiny `.kantoku/pipeline.json` **overlay** committed in your
repo is the only project-specific file you need:

```jsonc
{
  "extends": "kantoku:default",
  "phases": {
    "implementation": {
      "hardGate": {
        "commands": [
          { "label": "lint", "run": ["pnpm", "lint"] },
          { "label": "test", "run": ["pnpm", "test"] }
        ]
      }
    },
    "devops": {
      "hardGate": { "commands": [{ "label": "build", "run": ["pnpm", "build"] }] }
    }
  }
}
```

The conductor deep-merges this onto the bundled default: everything you don't
mention (phases, approvals, artifact requirements, profiles) is inherited; a
phase's `commands` array is replaced wholesale. Add `.kantoku/runs/` (run state)
to `.gitignore`. The **`onboard`** skill generates all of this for you; the
**`customize-pipeline`** skill adjusts it later (add a gate, a required artifact
section, a phase, or an approval) and validates the result.

### Bundled gate scripts

Some gate steps are the same in every repo, so kantoku ships them. Reference one
as `kantoku:<name>` and it resolves to the shipped script — no per-repo copy, no
absolute paths:

| Script | What it does |
|--------|--------------|
| `kantoku:require-fresh-branch` | Fetches the default branch and fails unless your branch already contains its tip, telling the agent to rebase (and how to resolve conflicts). Wired into `implementation` by default. Read-only: it never merges, commits or pushes. |
| `kantoku:open-pr` | Pushes the current branch and opens (or reuses) its PR. Idempotent; never commits. Optional argument = base branch, defaulting to the repo's default branch. Needs an authenticated `gh`. |

```jsonc
"accept": {
  "hardGate": {
    "commands": [{ "label": "open-pr", "run": ["kantoku:open-pr"] }]
  }
}
```

Wiring it into the `accept` gate means every run that reaches final sign-off
lands as a pull request. Lookup is project-first, so dropping
`.kantoku/scripts/open-pr.sh` in your repo overrides the bundled one while the
gate config stays the same.

> **Engine/config split:** the generic engine lives in the plugin; each project
> contributes only its `.kantoku/pipeline.json` overlay (and optional
> `.kantoku/personas/*.md` overrides). No forks, no vendored engine.

## Debug without Copilot

Drive the conductor directly to see the state machine, or to smoke-test a config
change:

```bash
node .kantoku/bin/harness.mjs start "Add dark mode" --session dev
node .kantoku/bin/harness.mjs status --session dev
node .kantoku/bin/harness.mjs cancel --session dev
```

See [`.kantoku/README.md`](.kantoku/README.md) for the full pipeline, enforcement
model, two-root (plugin vs self-host) design, and CLI reference.

## Troubleshooting: "could not determine the project root"

```
kantoku: could not determine the project root.
  - KANTOKU_PROJECT_ROOT is not set
  - no host (Copilot extension or hook) supplied a working directory
  - no ancestor of the current directory (…) contains .git or a project .kantoku/

Set KANTOKU_PROJECT_ROOT to the absolute path of your repository, or run kantoku
from inside it.
```

kantoku needs to know which repository it is working on: that is where run state is
written, where gate commands execute, and what "source" means when it blocks
out-of-phase edits. It will **not** guess — a wrong root silently disables all three
guarantees, which is far worse than a clear error.

You will see this if you run the engine from a directory with no `.git` ancestor, or
if the Copilot host could not tell the extension its working directory. Fix it by
running from inside your repo, or by setting the override:

```bash
export KANTOKU_PROJECT_ROOT=/absolute/path/to/your/repo
```

`KANTOKU_PROJECT_ROOT` outranks every other source, so it also works as an escape
hatch for unusual layouts. `workflow_status` always reports the root in use and
which source produced it.

## Alternative: vendor it (self-host)

Prefer to version-pin the engine in your repo, or hack on kantoku itself? Copy
these paths into the target repository and commit them:

```
.kantoku/                          # conductor, pipeline config, personas
.github/extensions/kantoku/        # the workflow_* tools extension
.github/hooks/kantoku-agent-stop.json
.github/hooks/kantoku-pre-tool-use.json
.claude/skills/kantoku/            # the "run the loop" skill
.claude/skills/onboard/            # the "set up kantoku for this repo" skill
.claude/skills/customize-pipeline/ # the "add/change a gate" skill
```

Then `.gitignore` `.kantoku/runs/` and edit `.kantoku/pipeline.json` **directly**
(in self-host you edit the full file instead of writing an overlay).

## How it fits together

```
you state intent
      │
      ▼
 workflow_start ──▶ conductor (state machine on disk)
                        │  phases: product ▸ architecture ▸ implementation ▸ devops ▸ accept
                        │  hard gates: commands (exit 0) + required artifact sections
                        │  human gates: product-spec, commit-push, prod-deploy
                        ▼
   agentStop hook ── blocks turn-end while a gate is red
   preToolUse hook ─ denies source edits outside implementation
```

## Developing kantoku itself

The shipped plugin is dependency-free ESM; the tooling below is dev-only and is not
part of the plugin package (no manifest references `test/` or `tools/`).

```bash
npm install        # typescript + @types/node, the only devDependencies
npm run lint       # node --check every .mjs, JSON.parse every config
npm run type-check # tsc --noEmit on the test project
npm test           # compile test/src and run it with node --test
npm run build      # compile, then verify every manifest path exists
```

Tests live in `test/src/*.test.ts` and exercise the real engine modules and the real
hook scripts as separate processes. They are written against the plugin-layout
failure mode: process cwd inside a fake `~/.copilot`, repository elsewhere.

## License

MIT — see [LICENSE](LICENSE).
