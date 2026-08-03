---
description: Customize the kantoku engineering pipeline for this repo — add or change a hard quality gate (a verification command or a required artifact section), add or remove a phase, add a human-approval gate, or define a profile. Use whenever the user wants kantoku to enforce something specific ("make it run my tests", "require a security review section", "add a staging-approval step", "gate on coverage"). Edits config only (pipeline.json / personas); never touches the conductor code.
argument-hint: "[the gate/phase/approval you want to add or change]"
---

# customize-pipeline

kantoku is **entirely config-driven**. You change what it enforces by editing two
things — never the conductor code:

- `.kantoku/pipeline.json` — phases, hard gates, approvals, revert edges, profiles
- `.kantoku/personas/*.md` — the per-phase instructions Copilot adopts

Request: $ARGUMENTS

## Two config shapes: overlay vs full

The project's `.kantoku/pipeline.json` can be written two ways. Pick based on how
kantoku is installed:

- **Overlay (recommended when kantoku is installed as a plugin).** A tiny file
  that `extends` the bundled default and merges in only what you change. `phases`
  is an **object keyed by phase id**. The conductor deep-merges each entry onto
  the matching default phase, so everything you omit is inherited. A phase's
  `commands` array is **replaced wholesale** (not concatenated).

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
      }
    }
  }
  ```

  This is usually all a project needs: point the `implementation` and `devops`
  gates at real commands and inherit every phase/approval/artifact rule. You can
  also override top-level keys (`profiles`, `defaultProfile`) and introduce brand
  new phase ids in the `phases` object.

- **Full (self-host / vendored engine).** `phases` is an **array** — the complete
  pipeline, replacing the default entirely. Use this when kantoku's `.kantoku/` is
  copied into the repo and you're editing the shipped `pipeline.json` in place.

The recipes below show the *field* you edit; they apply the same in either shape
(inside a `phases: { <id>: { … } }` entry for an overlay, or on the phase object
in the array for full). Detection is automatic: `phases` as an object ⇒ overlay,
as an array ⇒ full.

## Golden rules

1. **Only edit `pipeline.json` and `personas/*.md`.** The conductor (`src/`) reads
   this config; it needs no changes.
2. **After every edit, validate** (see the last section). A malformed pipeline
   fails fast and blocks all runs — always confirm it still loads.
3. A **hard gate** is deterministic and cannot be attested away: it is real
   command exit codes plus required artifact sections. A **judgment gate** is a
   self-attested checklist. Put anything you want *guaranteed* into the hard gate.

## Anatomy of a phase

```jsonc
{
  "id": "implementation",
  "title": "…",
  "persona": "dev-designer",          // -> personas/dev-designer.md
  "editsSource": true,                  // only true for the phase allowed to edit code
  "produces": null,                     // or "some-report.md"
  "hardGate": {
    "commands": [                       // each must exit 0; run from repo root
      { "label": "test", "run": ["npm", "run", "test"] }
    ],
    "artifact": {                       // required doc + headings
      "file": "some-report.md",
      "requiredSections": ["Deployment", "Health checks"],
      "minChars": 200
    },
    "allPriorGatesGreen": true,         // optional; used by the accept phase
    "timeoutSec": 1200
  },
  "judgmentGate": ["Self-attested checklist item …"],
  "humanApproval": "commit-push",       // null, or a gate label
  "revertableTo": ["product", "architecture"]
}
```

## Recipe: add a command gate

Add an entry to the phase's `hardGate.commands`. Each command runs from the repo
root; add `"cwd": "subdir"` to run it inside a workspace subdirectory.

```jsonc
// e.g. gate implementation on coverage as well as tests:
"commands": [
  { "label": "lint",     "run": ["npm", "run", "lint"] },
  { "label": "test",     "run": ["npm", "run", "test"] },
  { "label": "coverage", "run": ["npm", "run", "test:coverage"] }
]
```

`run` is an argv array (no shell). For a monorepo workspace:
`{ "label": "api-test", "cwd": "packages/api", "run": ["npm", "run", "test"] }`.

Because there is no shell, `&&`, pipes and globs don't work. Put any composition
in a script or a package script (e.g. `"gate:lint": "npm run deps && npm run lint"`)
and call that.

## Recipe: use a bundled gate script

Steps that are the same in every repo ship with kantoku under `.kantoku/scripts/`.
Reference one as `kantoku:<name>` — it resolves to the shipped script whether
kantoku is a plugin or vendored, so no absolute paths and no per-repo copy:

| Script | Purpose |
|--------|---------|
| `kantoku:require-fresh-branch` | Fetch the default branch and fail unless the current branch already contains its tip, with rebase/conflict instructions in the failure output. Already the first step of the default `implementation` gate. Read-only: never merges, commits or pushes. |
| `kantoku:open-pr` | Push the current branch and open (or reuse) its pull request. Idempotent, never commits. Optional argument = base branch (default: the repo's default branch). Requires an authenticated `gh`. |

```jsonc
// make every run that reaches sign-off land as a PR:
"accept": {
  "hardGate": {
    "commands": [{ "label": "open-pr", "run": ["kantoku:open-pr", "main"] }]
  }
}
```

Resolution is project-first: a `.kantoku/scripts/<name>.sh` in the repo overrides
the bundled script while the gate config stays unchanged. Prefer these over
copying a helper into the repo — one less thing to maintain per project.

> **Arrays replace, they don't merge.** Overriding a phase's `commands` drops
> every default entry — re-list the bundled steps you want to keep.

## Recipe: require an artifact section

Add the heading to `requiredSections`. The gate passes only if the artifact has a
matching `#`-heading (equality or word-boundary prefix — "Security review (auth)"
satisfies "Security review"). Also mention it in the phase's persona so Copilot
writes it.

```jsonc
"requiredSections": ["Technical design", "Scope files", "Security review"]
```

Then add a matching `## Security review` bullet to `personas/architect.md`.

## Recipe: add a human-approval gate

Set the phase's `humanApproval` to a label. The run pauses `awaiting_human_approval`
after the phase's gate passes; a human must call `workflow_approve`.

```jsonc
"humanApproval": "staging-approval"
```

To make it profile-specific instead, use `extraApprovals` in a profile (below).

## Recipe: add a phase

Add a new phase object and wire the `revertableTo` edges of neighbouring phases so
the Project Manager can route back to/through it. Create its persona file at
`personas/<persona>.md`. Phases execute in array order (minus any `skipPhases`).

## Recipe: add / change a profile

Profiles tweak the pipeline without new phases:

```jsonc
"profiles": {
  "standard": { "description": "…" },
  "high-risk": { "description": "…", "extraApprovals": ["architecture"] },
  "spike":     { "description": "…", "skipPhases": ["devops"] },
  "docs-only": { "description": "Skip devops + architecture.", "skipPhases": ["architecture", "devops"] }
}
```

## Validate every change (required)

`pipeline.json` must be valid JSON (no trailing commas / comments) and pass the
conductor's structural checks. Confirm with the debug CLI — it loads the pipeline
and starts a throwaway run:

```bash
node .kantoku/bin/harness.mjs start "config smoke-test" --session cfgcheck
node .kantoku/bin/harness.mjs status --session cfgcheck   # shows the new phase/gate
node .kantoku/bin/harness.mjs cancel --session cfgcheck
```

**When kantoku is installed as a plugin** (the engine lives in the plugin cache,
not in your repo), run the CLI from the plugin's `bin/` and point it at your repo
so it loads *your* overlay and writes runs under *your* `.kantoku/runs/`:

```bash
# from your project root; adjust the plugin path to where copilot installed it
KANTOKU_PROJECT_ROOT="$PWD" \
  node "<plugin>/.kantoku/bin/harness.mjs" start "config smoke-test" --session cfgcheck
KANTOKU_PROJECT_ROOT="$PWD" \
  node "<plugin>/.kantoku/bin/harness.mjs" status --session cfgcheck
KANTOKU_PROJECT_ROOT="$PWD" \
  node "<plugin>/.kantoku/bin/harness.mjs" cancel --session cfgcheck
```

`KANTOKU_PROJECT_ROOT` forces the project root; without it the engine walks up
from the cwd to the nearest `.git` ancestor, and **fails loudly** if there isn't
one (it will not guess). The `status` output must reflect the
gate/phase your overlay defines — confirming the overlay merged onto the default.

If `start` throws (e.g. "revertableTo unknown phase", "duplicate phase id",
"missing persona"), fix the config and re-run. Only report success once the smoke
test loads cleanly and reflects your change.
