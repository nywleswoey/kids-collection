import { describe, it, expect } from "vitest";
import { forcedReason, parseNameStatus, selectPg, type ChangedFile, type Listing } from "../scripts/ci/select-pg-tests";

/**
 * Rule: an unknown or failed selection never skips a database test.
 *
 * Every `forced` flag and every expected answer below is written by hand, not
 * read from the code under test. Checked over every change of up to two files
 * from this table, against every listing, bounded and not sampled.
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
  { file: { path: '"docs/caf\\303\\251.md"', deleted: false }, forced: true },
  { file: { path: "docs/old.md", deleted: true }, forced: false },
  { file: { path: "docs/notes.md", deleted: false }, forced: false },
  { file: { path: "src/db/schema.ts", deleted: false }, forced: false },
  { file: { path: "src/features/quiz/logic.ts", deleted: false }, forced: false },
  { file: { path: "tests-pg/pool-order.pg.test.ts", deleted: false }, forced: false },
];

// Each listing with its answer written out by hand.
const LISTINGS: { listing: Listing; answer: "all" | "none" | { files: string[] } }[] = [
  { listing: { ok: false, stdout: "" }, answer: "all" },
  { listing: { ok: false, stdout: "tests-pg/pool-order.pg.test.ts\n" }, answer: "all" },
  { listing: { ok: true, stdout: "" }, answer: "none" },
  { listing: { ok: true, stdout: "tests-pg/pool-order.pg.test.ts\n" }, answer: { files: ["tests-pg/pool-order.pg.test.ts"] } },
  {
    listing: { ok: true, stdout: "tests-pg/pool-order.pg.test.ts\nError: something went wrong\n" },
    answer: "all",
  },
];

type Outcome = "all" | "none" | { files: string[] };

// The expected answer: every change forced, or a listing that is not trusted, runs all.
function expected(changes: Case[] | null, answer: Outcome): Outcome {
  if (changes === null || changes.some((change) => change.forced)) return "all";
  return answer;
}

function actual(changes: Case[] | null, listing: Listing): Outcome {
  const selection = selectPg({
    changed: changes === null ? null : changes.map((change) => change.file),
    listing,
  });
  if (selection.mode === "some") return { files: selection.files };
  return selection.mode;
}

describe("pg test selection", () => {
  it("forces every test for each path the plan names, and for no other path", () => {
    for (const change of CASES) {
      const outcome = actual([change], { ok: true, stdout: "" });
      expect(outcome, change.file.path).toBe(change.forced ? "all" : "none");
    }
  });

  it("matches the hand-written answer for every change of up to two files and every listing", () => {
    const sets: (Case[] | null)[] = [null, []];
    for (let i = 0; i < CASES.length; i++) {
      sets.push([CASES[i]]);
      for (let j = i + 1; j < CASES.length; j++) sets.push([CASES[i], CASES[j]]);
    }
    let skips = 0;
    let somes = 0;
    for (const changes of sets) {
      for (const { listing, answer } of LISTINGS) {
        expect(actual(changes, listing)).toEqual(expected(changes, answer));
        if (expected(changes, answer) === "none") skips++;
        if (typeof expected(changes, answer) !== "string") somes++;
      }
    }
    // The check must reach the skip and the listed-files cases, or it proves nothing.
    expect(skips).toBeGreaterThan(0);
    expect(somes).toBeGreaterThan(0);
  });

  it("reads a rename as a delete and an add, so a rename out of src/ forces every test", () => {
    const changed = parseNameStatus("D\tsrc/features/quiz/old.ts\nA\tsrc/features/quiz/new.ts\n");
    expect(changed).toEqual([
      { path: "src/features/quiz/old.ts", deleted: true },
      { path: "src/features/quiz/new.ts", deleted: false },
    ]);
    expect(selectPg({ changed, listing: { ok: true, stdout: "" } })).toEqual({
      mode: "all",
      reason: "deleted or renamed src/features/quiz/old.ts",
    });
    expect(forcedReason({ path: "docs/b.md", deleted: false })).toBeNull();
  });
});
