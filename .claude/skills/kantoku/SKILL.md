---
description: Drive any real feature, bugfix, or deploy request through the deterministic, gate-enforced kantoku engineering loop instead of ad-hoc editing. Copilot executes; a TypeScript conductor owns phase order (product → architecture → implementation → devops → accept), hard quality gates that cannot be skipped, human-approval gates, and Project-Manager revert routing. Use whenever the user states an engineering intent ("build X", "fix Y", "ship Z") and wants it done without drift.
argument-hint: "[what you want built/fixed/shipped]"
---

# kantoku

You route engineering work through the **kantoku** conductor: a deterministic
TypeScript state machine that Copilot drives via the `workflow_*` tools. The
conductor — not you — owns phase order, the hard gates, human-approval gates, and
the non-linear "Project Manager can send it back" routing. Your job is to do the
actual thinking and building inside each phase and to keep the run honest. You
cannot skip phases and you cannot end a turn while a phase gate is red — that is
enforced by git-committed hooks, not by good intentions.

Request: $ARGUMENTS

## The one rule

**For any real feature / bugfix / deploy request, start a run before doing the
work.** Casual questions ("what does this file do?") do not need a run. If you are
editing source to satisfy a user request, there must be an active run and you must
be in the `implementation` phase — otherwise the pre-tool-use hook will block the
edit.

## How to run it

1. **Start.** Call `workflow_start(request="<the user's request>")`. Add
   `profile="high-risk"` (extra approval on architecture) or `profile="spike"`
   (skips devops) only if the user asks. The tool returns the first phase's
   persona instructions, its hard-gate requirements, and its judgment checklist.

2. **Adopt the phase persona and do the work.** Read the returned persona
   instructions (sourced from `.kantoku/personas/*.md`) and the repo's own
   conventions doc if it has one. Write phase document artifacts to the artifacts
   directory the tool gives you (under `.kantoku/runs/<run_id>/artifacts/`). Only
   the `implementation` phase may edit source code.

3. **Submit to advance.** When the phase is genuinely done, call
   `workflow_submit(evidence={ judgments: { "1": {met:true, note:"…"}, … },
   artifactsWritten:[…] })`. The conductor runs the **hard gate**
   deterministically (artifact section checks and/or the configured commands).
   - If the gate is **red**, you stay in the phase — fix it and submit again.
   - You must attest **every** judgment item as met; unmet items keep you in the
     phase.
   - Do not fabricate attestations. As the Project-Manager overseer you are
     accountable for real completeness, not box-ticking.

4. **Handle human-approval gates.** After certain phases the run pauses
   `awaiting_human_approval` (product-spec, commit-push before any git write,
   prod-deploy). **Present what will happen and wait for the human.** Never call
   `workflow_approve` on the human's behalf — only after they actually decide.
   `approve` advances; `reject` sends the phase back with feedback.

5. **Route back when an earlier phase was wrong.** If, say, the tech spec is
   unbuildable, don't paper over it — submit with
   `evidence={ route:"revert", revertTo:"architecture", reason:"…" }` (only to a
   phase listed as revertable). This is the intended non-linear escape hatch.

6. **Finish.** The `accept` phase is your final completeness sign-off; write
   `acceptance-report.md` mapping every exit criterion to concrete evidence. When
   it advances, the run is `done`. Use `workflow_result` for the audit trail.

## What is enforced for you (so there is no drift)

- **`agentStop` hook** blocks turn-end whenever a run is active and the current
  phase isn't complete — you are forced to keep working or to submit. (It does
  NOT block while `awaiting_human_approval`, so the human can act.)
- **`preToolUse` hook** denies source-file edits in every phase except
  `implementation`. Artifacts, `plan.md`, and session-state stay writable.
- Both hooks read the same on-disk run state as the tools, so enforcement holds
  even if the extension fails to load.

## Changing the pipeline

Everything is config: `.kantoku/pipeline.json` (phases, gates, approvals, revert
edges, profiles) and `.kantoku/personas/*.md` (per-phase instructions). Edit those
to change personas or gates — no code change needed. See the `customize-pipeline`
skill for a guided walkthrough.

## Repo standing rules

Human approval is still required before any `git commit`/`push`/PR and before any
production deploy — these are modeled as the `commit-push` and `prod-deploy`
approval gates. Never bypass them.
