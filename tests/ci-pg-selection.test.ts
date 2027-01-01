import { describe, it, expect } from "vitest";
import {
  parseNameStatus,
  selectPg,
  type ChangedFile,
  type Listing,
} from "../scripts/ci/select-pg-tests";

/**
 * Rule: an unknown or failed selection never skips a database test.
 *
 * Every `forced` flag below is written by hand from the plan's forced list, not
 * read from the code under test. The expected selection is computed from these
 * flags and the listing, then compared with the whole result. Checked over every
 * change of up to two files from this table, against every listing kind, for
 * each event: bounded, not sampled.
 */
type Case = { file: ChangedFile; forced: boolean };

const CASES: Case[] = [
  { file: { path: "package.json", deleted: false }, forced: true },
  { file: { path: "pnpm-lock.yaml", deleted: false }, forced: true },
  { file: { path: "pnpm-workspace.yaml", deleted: false }, forced: true },
  { file: { path: "tsconfig.json", deleted: false }, forced: true },
  { file: { path: "vitest.config.ts", deleted: false }, forced: true },
  { file: { path: "vitest.pg.config.ts", deleted: false }, forced: true },
  { file: { path: "vitest.live.config.ts", deleted: false }, forced: true },
  { file: { path: ".github/workflows/ci.yml", deleted: false }, forced: true },
  { file: { path: "src/db/migrations/0015_themes_provider.sql", deleted: false }, forced: true },
  { file: { path: "tests-pg/docker-compose.yml", deleted: false }, forced: true },
  { file: { path: "tests-pg/setup.ts", deleted: false }, forced: true },
  { file: { path: "tests-pg/db.ts", deleted: false }, forced: true },
  { file: { path: "tests-pg/server-only-stub.ts", deleted: false }, forced: true },
  { file: { path: "scripts/ci/select-pg-tests.ts", deleted: false }, forced: true },
  { file: { path: "src/features/quiz/old.ts", deleted: true }, forced: true },
  { file: { path: "tests/old.test.ts", deleted: true }, forced: true },
  { file: { path: "tests-pg/old.pg.test.ts", deleted: true }, forced: true },
  { file: { path: "docs/old.md", deleted: true }, forced: false },
  { file: { path: "docs/notes.md", deleted: false }, forced: false },
  { file: { path: "src/db/schema.ts", deleted: false }, forced: false },
  { file: { path: "src/features/quiz/logic.ts", deleted: false }, forced: false },
  { file: { path: "tests-pg/pool-order.pg.test.ts", deleted: false }, forced: false },
];

const LISTINGS: Listing[] = [
  { ok: false, stdout: "" },
  { ok: false, stdout: "tests-pg/pool-order.pg.test.ts\n" },
  { ok: true, stdout: "" },
  { ok: true, stdout: "tests-pg/pool-order.pg.test.ts\n" },
  { ok: true, stdout: "tests-pg/pool-order.pg.test.ts\nError: something went wrong\n" },
];

const EVENTS = ["pull_request", "push", ""];
const PG_TEST_FILE = /^tests-pg\/[\w.-]+\.pg\.test\.ts$/;

type Outcome = { mode: "all" } | { mode: "none" } | { mode: "some"; files: string[] };

// The expected outcome, from the hand-written flags and the listing alone.
function expected(event: string, changes: Case[] | null, listing: Listing): Outcome {
  if (event !== "pull_request" || changes === null) return { mode: "all" };
  if (changes.some((change) => change.forced)) return { mode: "all" };
  if (!listing.ok) return { mode: "all" };
  const lines = listing.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (lines.some((line) => !PG_TEST_FILE.test(line))) return { mode: "all" };
  if (lines.length === 0) return { mode: "none" };
  return { mode: "some", files: lines };
}

function actual(event: string, changes: Case[] | null, listing: Listing): Outcome {
  const selection = selectPg({
    event,
    changed: changes === null ? null : changes.map((change) => change.file),
    listing,
  });
  return selection.mode === "some" ? { mode: "some", files: selection.files } : { mode: selection.mode };
}

describe("pg test selection", () => {
  it("forces every test for each path the plan names, and for no other path", () => {
    for (const change of CASES) {
      const outcome = actual("pull_request", [change], { ok: true, stdout: "" });
      expect(outcome.mode, change.file.path).toBe(change.forced ? "all" : "none");
    }
  });

  it("matches the expected selection for every change of up to two files, listing and event", () => {
    const sets: (Case[] | null)[] = [null, []];
    for (let i = 0; i < CASES.length; i++) {
      sets.push([CASES[i]]);
      for (let j = i + 1; j < CASES.length; j++) sets.push([CASES[i], CASES[j]]);
    }
    let skips = 0;
    let somes = 0;
    for (const event of EVENTS) {
      for (const changes of sets) {
        for (const listing of LISTINGS) {
          const want = expected(event, changes, listing);
          expect(actual(event, changes, listing)).toEqual(want);
          if (want.mode === "none") skips++;
          if (want.mode === "some") somes++;
        }
      }
    }
    // The check must reach the skip and the listed-files cases, or it proves nothing.
    expect(skips).toBeGreaterThan(0);
    expect(somes).toBeGreaterThan(0);
  });

  it("treats a rename as a delete of its old path, so a rename out of src/ forces every test", () => {
    expect(parseNameStatus("R100\tsrc/features/quiz/old.ts\tsrc/features/quiz/new.ts\n")).toEqual([
      { path: "src/features/quiz/old.ts", deleted: true },
      { path: "src/features/quiz/new.ts", deleted: false },
    ]);
    expect(actual("pull_request", [{ file: { path: "src/features/quiz/old.ts", deleted: true }, forced: true }], { ok: true, stdout: "" }).mode).toBe("all");
    expect(parseNameStatus("R100\tdocs/a.md\tdocs/b.md\n")).toEqual([
      { path: "docs/a.md", deleted: true },
      { path: "docs/b.md", deleted: false },
    ]);
  });
});
