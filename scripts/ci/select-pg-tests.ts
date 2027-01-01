// Chooses which Postgres test files pg-gate runs, for the pg-select job in
// .github/workflows/ci.yml. Run by that job as `pnpm exec tsx`.
//
// The rule it serves: a database test is skipped only when the selection
// succeeded and reached no Postgres test file. Any other outcome, including a
// failed listing, unreadable output or a change that vitest cannot follow,
// selects every file. Paths vitest's import graph cannot see are forced below.
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export type ChangedFile = { path: string; deleted: boolean };

export type Listing = { ok: boolean; stdout: string };

export type Selection =
  | { mode: "all"; reason: string }
  | { mode: "none" }
  | { mode: "some"; files: string[] };

// Changes vitest's import graph cannot see, so they run every test.
const FORCED_PATHS: readonly RegExp[] = [
  /^package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /^tsconfig\.json$/,
  /^vitest[^/]*\.config\.ts$/,
  /^\.github\/workflows\/ci\.yml$/,
  /^src\/db\/migrations\//,
  /^tests-pg\/(docker-compose\.yml|setup\.ts|db\.ts|server-only-stub\.ts)$/,
  /^scripts\/ci\/select-pg-tests\.ts$/,
];

// A deleted or renamed file takes away a module the graph would have followed.
const FORCED_WHEN_DELETED_UNDER: readonly string[] = ["src/", "tests/", "tests-pg/"];

const PG_TEST_FILE = /^tests-pg\/[\w.-]+\.pg\.test\.ts$/;

export function forcedReason(file: ChangedFile): string | null {
  if (FORCED_PATHS.some((re) => re.test(file.path))) return `forced path ${file.path}`;
  if (file.deleted && FORCED_WHEN_DELETED_UNDER.some((root) => file.path.startsWith(root))) {
    return `deleted or renamed ${file.path}`;
  }
  return null;
}

// `git diff --name-status -M`: a rename deletes its old path and adds its new one.
export function parseNameStatus(text: string): ChangedFile[] {
  return text
    .split("\n")
    .filter((line) => line !== "")
    .flatMap((line): ChangedFile[] => {
      const [status = "", first = "", second = ""] = line.split("\t");
      if (status.startsWith("R")) {
        return [
          { path: first, deleted: true },
          { path: second, deleted: false },
        ];
      }
      if (status.startsWith("C")) return [{ path: second, deleted: false }];
      return [{ path: first, deleted: status.startsWith("D") }];
    });
}

export function selectPg(input: {
  event: string;
  changed: ChangedFile[] | null;
  listing: Listing;
}): Selection {
  if (input.event !== "pull_request") return { mode: "all", reason: "not a pull request" };
  if (input.changed === null) return { mode: "all", reason: "changed files unknown" };
  for (const file of input.changed) {
    const reason = forcedReason(file);
    if (reason !== null) return { mode: "all", reason };
  }
  if (!input.listing.ok) return { mode: "all", reason: "selection failed" };
  const lines = input.listing.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.some((line) => !PG_TEST_FILE.test(line))) {
    return { mode: "all", reason: "unrecognised listing" };
  }
  if (lines.length === 0) return { mode: "none" };
  return { mode: "some", files: lines };
}

// stderr passes through to the job log, so a selection that breaks for good says why.
const CAPTURE: SpawnSyncOptionsWithStringEncoding = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
};

function git(args: string[]): string | null {
  const result = spawnSync("git", args, CAPTURE);
  return result.status === 0 ? result.stdout : null;
}

function main(): void {
  const event = process.env.GITHUB_EVENT_NAME ?? "";
  let changed: ChangedFile[] | null = null;
  let listing: Listing = { ok: false, stdout: "" };
  if (event === "pull_request") {
    const diff = git(["diff", "--name-status", "-M", "HEAD^1", "HEAD"]);
    changed = diff === null ? null : parseNameStatus(diff);
    const vitest = spawnSync(
      "pnpm",
      ["exec", "vitest", "list", "--config", "vitest.pg.config.ts", "--changed", "HEAD^1", "--filesOnly"],
      CAPTURE,
    );
    listing = { ok: vitest.status === 0, stdout: vitest.stdout ?? "" };
  }
  const selection = selectPg({ event, changed, listing });

  const reason =
    selection.mode === "all"
      ? selection.reason
      : selection.mode === "none"
        ? "no Postgres test reached"
        : `${selection.files.length} Postgres test files reached`;
  const mode = selection.mode;
  const files = selection.mode === "some" ? selection.files.join(" ") : "";
  console.log(`selection: mode=${mode} reason=${reason}${files === "" ? "" : ` files=${files}`}`);

  const output = process.env.GITHUB_OUTPUT;
  if (output !== undefined) {
    appendFileSync(output, `mode=${mode}\nfiles=${files}\n`);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
