#!/usr/bin/env node
// Static check for the kantoku engine. The engine is untyped ESM with zero runtime
// dependencies, so this is the only thing standing between a typo and a broken
// plugin install: every .mjs must parse, and every JSON config must be valid.
//
// Zero dependencies on purpose — this has to run before `npm install` in a fresh
// clone, and it is the `lint` gate the pipeline invokes.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// Directories that are not ours to check.
const SKIP = new Set(["node_modules", ".git", "dist", "runs"]);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const problems = [];
let checked = 0;

for (const file of walk(ROOT)) {
  const ext = extname(file);
  const rel = relative(ROOT, file);

  if (ext === ".mjs" || ext === ".js") {
    checked++;
    const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    if (res.status !== 0) problems.push(`${rel}\n${(res.stderr || "").trim()}`);
  } else if (ext === ".json") {
    checked++;
    try {
      JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      problems.push(`${rel}\n  invalid JSON: ${err.message}`);
    }
  }
}

if (problems.length) {
  console.error(`lint: ${problems.length} problem(s) across ${checked} checked file(s)\n`);
  for (const p of problems) console.error(`  ${p}\n`);
  process.exit(1);
}

console.log(`lint: ${checked} file(s) OK`);
