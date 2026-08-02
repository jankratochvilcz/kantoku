// Deterministic hard-gate evaluation: artifact section checks + shell commands +
// allPriorGatesGreen. Commands run ONLY here (during workflow_submit), never in
// the agentStop hook — the hook reads the recorded result, so it stays cheap.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { repoRoot, runDir, scriptPath } from "./paths.mjs";
import { artifactsDir } from "./store.mjs";

// A command's first element may name a bundled helper as `kantoku:<name>` (e.g.
// `["kantoku:open-pr", "main"]`). Resolve it to an absolute path so the same gate
// config works whether kantoku is installed as a plugin or vendored into the repo.
// Anything else is passed through untouched (a PATH lookup or a repo-relative
// script, both resolved by the OS against the command's cwd).
const BUNDLED_PREFIX = "kantoku:";

function resolveBin(bin) {
  if (!bin.startsWith(BUNDLED_PREFIX)) return { bin };
  const name = bin.slice(BUNDLED_PREFIX.length);
  const path = scriptPath(name);
  if (!path) {
    return { error: `unknown bundled script "${bin}" — no scripts/${name} in the project or the kantoku install` };
  }
  return { bin: path };
}

// A required section heading is satisfied only by a heading that EQUALS it or
// begins with it at a word boundary (e.g. "Observability (metrics)" satisfies
// "Observability"). This rejects the earlier substring-anywhere loophole where
// e.g. "Descoped items" matched required section "Scope".
function headingSatisfies(heading, needle) {
  if (heading === needle) return true;
  if (heading.startsWith(needle)) {
    const nextChar = heading.charAt(needle.length);
    return nextChar === "" || /[^a-z0-9]/.test(nextChar);
  }
  return false;
}

function checkArtifact(runId, spec) {
  const file = join(artifactsDir(runId), spec.file);
  if (!existsSync(file)) {
    return { kind: "artifact", label: spec.file, passed: false, detail: "artifact file not found" };
  }
  const text = readFileSync(file, "utf8");
  const problems = [];
  if (spec.minChars && text.length < spec.minChars) {
    problems.push(`too short (${text.length} < ${spec.minChars} chars)`);
  }
  const headings = text
    .split(/\r?\n/)
    .filter((l) => /^#{1,6}\s+/.test(l))
    .map((l) => l.replace(/^#{1,6}\s+/, "").trim().toLowerCase());
  for (const section of spec.requiredSections || []) {
    const needle = section.toLowerCase();
    const present = headings.some((h) => headingSatisfies(h, needle));
    if (!present) problems.push(`missing section heading "${section}"`);
  }
  return {
    kind: "artifact",
    label: spec.file,
    passed: problems.length === 0,
    detail: problems.length ? problems.join("; ") : "ok",
  };
}

function runCommand(cmd, timeoutSec, ctx = {}) {
  // Resolved per call, not at module load: the host may only learn the project
  // root after this module was imported.
  const root = repoRoot();
  const cwd = cmd.cwd ? join(root, cmd.cwd) : root;
  const [rawBin, ...args] = cmd.run;
  const resolved = resolveBin(rawBin);
  if (resolved.error) {
    return { kind: "command", label: cmd.label, passed: false, detail: resolved.error, logFile: null };
  }
  const bin = resolved.bin;
  const res = spawnSync(bin, args, {
    cwd,
    timeout: (timeoutSec || 1200) * 1000,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const out = `${res.stdout || ""}${res.stderr || ""}`;

  // Persist the FULL command output to a log file under the run dir so failures
  // can be diagnosed without re-running the command. The recorded `detail` keeps
  // a larger tail (was 20 lines) plus a pointer to the full log.
  let logFile = null;
  if (ctx.runId) {
    try {
      const dir = join(runDir(ctx.runId), "logs");
      mkdirSync(dir, { recursive: true });
      const safeLabel = String(cmd.label).replace(/[^a-z0-9._-]+/gi, "_");
      logFile = join(dir, `${ctx.phaseId || "phase"}__${safeLabel}.log`);
      writeFileSync(
        logFile,
        `# ${cmd.label} :: ${cmd.run.join(" ")} (cwd: ${cmd.cwd || "."})\n` +
          (bin === rawBin ? "" : `# resolved: ${[bin, ...args].join(" ")}\n`) +
          `# exit: ${res.status === null ? `signal/timeout (${res.signal || "?"})` : res.status}\n\n${out}`
      );
    } catch {
      logFile = null;
    }
  }

  const tail = out.split(/\r?\n/).filter(Boolean).slice(-60).join("\n");
  const ref = logFile ? ` (full log: ${logFile})` : "";
  let detail;
  let passed;
  if (res.error) {
    passed = false;
    detail = `failed to run: ${res.error.message}${ref}${tail ? `\n${tail}` : ""}`;
  } else if (res.status !== 0) {
    passed = false;
    detail = `exit ${res.status}${ref}\n${tail}`;
  } else {
    passed = true;
    detail = "exit 0";
  }
  return { kind: "command", label: cmd.label, passed, detail, logFile };
}

function checkPriorGates(state, order, phaseId) {
  const idx = order.indexOf(phaseId);
  const priors = order.slice(0, idx);
  const notGreen = priors.filter((p) => {
    const st = state.phases[p] && state.phases[p].status;
    return !(st === "gate_passed" || st === "approved" || st === "done");
  });
  return {
    kind: "allPriorGatesGreen",
    label: "all prior gates green",
    passed: notGreen.length === 0,
    detail: notGreen.length ? `not green: ${notGreen.join(", ")}` : "ok",
  };
}

// Evaluate a phase's hard gate. Returns { passed, checks:[...] }.
export function runHardGate(pipeline, state, phase) {
  const gate = phase.hardGate || {};
  const checks = [];

  if (gate.allPriorGatesGreen) {
    checks.push(checkPriorGates(state, state.order, phase.id));
  }
  if (Array.isArray(gate.commands)) {
    for (const cmd of gate.commands) {
      checks.push(runCommand(cmd, gate.timeoutSec, { runId: state.runId, phaseId: phase.id }));
    }
  }
  if (gate.artifact) {
    checks.push(checkArtifact(state.runId, gate.artifact));
  }

  const passed = checks.every((c) => c.passed);
  return { passed, checks, at: new Date().toISOString() };
}
