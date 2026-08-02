#!/usr/bin/env node
// Packaging check: every path the plugin manifests point at must exist, and the
// dev-only test project must NOT be one of them.
//
// A plugin is installed by checking the repo out into the plugin cache, so a
// manifest that references a moved or renamed file fails at install time on
// someone else's machine. This is the `build` gate's job to catch here instead.
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const problems = [];

function readJson(rel) {
  try {
    return JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
  } catch (err) {
    problems.push(`${rel}: ${err.message}`);
    return null;
  }
}

function mustExist(rel, why) {
  if (rel && !existsSync(join(ROOT, rel))) problems.push(`${why} → missing path: ${rel}`);
}

const plugin = readJson("plugin.json");
if (plugin) {
  for (const key of ["extensions", "hooks", "skills"]) {
    if (plugin[key]) mustExist(plugin[key], `plugin.json "${key}"`);
  }

  // The test project is development tooling. If a manifest ever starts pointing at
  // it, every installed plugin would carry a TypeScript toolchain it cannot use.
  for (const [key, value] of Object.entries(plugin)) {
    if (typeof value === "string" && /(^|[/"])test(\/|$)/.test(value)) {
      problems.push(`plugin.json "${key}" references the dev-only test/ directory: ${value}`);
    }
  }
}

const hooks = readJson("plugin.hooks.json");
if (hooks && hooks.hooks) {
  for (const [event, entries] of Object.entries(hooks.hooks)) {
    for (const entry of entries) {
      // Hook commands reference scripts as "${PLUGIN_ROOT}/<path>"; check each one.
      const matches = String(entry.bash || "").matchAll(/\$\{PLUGIN_ROOT\}\/([^"'\s]+)/g);
      for (const m of matches) mustExist(m[1], `plugin.hooks.json "${event}"`);
    }
  }
}

// The engine itself must be loadable — a broken import is a broken install.
try {
  await import(new URL("../.kantoku/src/conductor.mjs", import.meta.url).href);
} catch (err) {
  problems.push(`.kantoku/src/conductor.mjs does not import cleanly: ${err.message}`);
}

if (problems.length) {
  console.error(`build: ${problems.length} manifest problem(s)\n`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log("build: plugin manifests reference only existing paths; engine imports cleanly");
