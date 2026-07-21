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
- Node.js 18+ (for the conductor and hooks; uses built-ins only)

## Quick start (run kantoku in this repo)

1. Open this repository in a Copilot CLI session. The extension, hooks, and
   skills load automatically.
2. State an engineering request, or invoke the **`kantoku`** skill. Copilot starts
   a run and is now on rails through every phase and gate.
3. Drive the debug CLI directly if you want to see the machine without Copilot:
   ```bash
   node .kantoku/bin/harness.mjs start "Add dark mode" --session dev
   node .kantoku/bin/harness.mjs status --session dev
   ```

See [`.kantoku/README.md`](.kantoku/README.md) for the full pipeline, enforcement
model, and CLI reference.

## Install into your own repo

Copy these paths into the target repository and commit them:

```
.kantoku/                         # conductor, pipeline config, personas
.github/extensions/kantoku/       # the workflow_* tools extension
.github/hooks/kantoku-agent-stop.json
.github/hooks/kantoku-pre-tool-use.json
.claude/skills/kantoku/           # the "run the loop" skill
.claude/skills/customize-pipeline/# the "add/change a gate" skill
```

Then:

1. Add `.kantoku/runs/` to your `.gitignore` (runtime state + artifacts).
2. Point the command gates in `.kantoku/pipeline.json` at your project's real
   verification/build commands (they ship as generic `npm run …` placeholders).
   The `customize-pipeline` skill walks you through it.
3. Open the repo in Copilot and go.

## Customizing

- **Phases / gates / approvals / profiles** → edit `.kantoku/pipeline.json`.
- **Persona behaviour** → edit `.kantoku/personas/*.md`.
- The **`customize-pipeline`** skill gives Copilot a guided, validated workflow for
  adding a command gate, a required artifact section, a phase, or an approval
  gate.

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

## License

MIT — see [LICENSE](LICENSE).
