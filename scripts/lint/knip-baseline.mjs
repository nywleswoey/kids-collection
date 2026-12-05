// Fails only on knip findings that are not recorded in knip-baseline.json.
//
// knip has no baseline of its own, so the findings that existed when the gate
// landed are written to that file once. A finding is keyed by category, file and
// name, not line, so unrelated edits above it do not shift it. Run with --update
// to rewrite the file after removing dead code; it never adds a finding silently
// without that flag.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const BASELINE = "knip-baseline.json";
const CATEGORIES = [
  "files",
  "dependencies",
  "devDependencies",
  "unlisted",
  "binaries",
  "unresolved",
  "exports",
  "types",
  "enumMembers",
  "duplicates",
];

const run = spawnSync("pnpm", ["exec", "knip", "--reporter", "json", "--no-exit-code"], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
if (run.status !== 0 || run.stdout.trim() === "") {
  process.stderr.write(run.stderr || "knip produced no JSON report\n");
  process.exit(2);
}

const current = new Set();
for (const issue of JSON.parse(run.stdout).issues) {
  for (const category of CATEGORIES) {
    for (const item of issue[category] ?? []) {
      current.add(`${category} ${issue.file} ${item.name}`);
    }
  }
}

if (process.argv.includes("--update")) {
  writeFileSync(BASELINE, JSON.stringify([...current].sort(), null, 2) + "\n");
  console.log(`knip: wrote ${current.size} findings to ${BASELINE}`);
  process.exit(0);
}

const baseline = new Set(JSON.parse(readFileSync(BASELINE, "utf8")));
const fresh = [...current].filter((key) => !baseline.has(key));
if (fresh.length > 0) {
  console.error(`knip: ${fresh.length} new finding(s) not in ${BASELINE}:`);
  for (const key of fresh) console.error(`  ${key}`);
  process.exit(1);
}
console.log(`knip: no new findings (${current.size} recorded in ${BASELINE})`);
