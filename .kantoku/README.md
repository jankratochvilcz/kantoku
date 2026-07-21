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
   source edits in every phase except `implementation`.

All three read the **same on-disk run state**, so the guarantee holds even if the
extension fails to load. The hooks fail **open** on an internal error (they never
trap you); the source-edit hook denies only when it positively determines an
out-of-phase edit.

## Layout

```
.kantoku/
  pipeline.json         # phases, gates, approvals, revert edges, profiles (edit me)
  personas/*.md         # per-phase persona instructions (edit me)
  src/                  # conductor: paths, pipeline, store, gates, render, conductor
  bin/
    hook-agent-stop.mjs     # agentStop enforcement (reads stdin payload)
    hook-pre-tool-use.mjs   # preToolUse enforcement (reads stdin payload)
    harness.mjs             # debug/test CLI (drive & inspect runs, simulate hooks)
  runs/                 # gitignored runtime state + artifacts
```

## Using it

In a Copilot session, invoke the **`kantoku`** skill (or just state an
engineering request — the extension nudges Copilot to start a run). From then on
the tools + hooks keep the work on rails.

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
