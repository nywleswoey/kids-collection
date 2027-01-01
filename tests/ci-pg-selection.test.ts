import { describe, it, expect } from "vitest";
import {
  forcedReason,
  parseNameStatus,
  selectPg,
  type ChangedFile,
  type Listing,
} from "../scripts/ci/select-pg-tests";

/**
 * Rule: an unknown or failed selection never skips a database test.
 *
 * Checked over every change of up to two files from a small set that covers
 * each kind of path, against every kind of listing, for each event. Bounded,
 * not sampled: every case below runs.
 */
const FILES: ChangedFile[] = [
  { path: "docs/notes.md", deleted: false },
  { path: "src/db/schema.ts", deleted: false },
  { path: "src/db/migrations/0001.sql", deleted: false },
  { path: "package.json", deleted: false },
  { path: "tests-pg/setup.ts", deleted: false },
  { path: "tests-pg/pool-order.pg.test.ts", deleted: false },
  { path: "src/features/quiz/logic.ts", deleted: false },
  { path: "src/features/quiz/old.ts", deleted: true },
];

const CHANGES: (ChangedFile[] | null)[] = [null, []];
for (let i = 0; i < FILES.length; i++) {
  CHANGES.push([FILES[i]]);
  for (let j = i + 1; j < FILES.length; j++) CHANGES.push([FILES[i], FILES[j]]);
}

const LISTINGS: Listing[] = [
  { ok: false, stdout: "" },
  { ok: true, stdout: "" },
  { ok: true, stdout: "tests-pg/pool-order.pg.test.ts\n" },
  { ok: true, stdout: "Error: something went wrong\n" },
];

const EVENTS = ["pull_request", "push", ""];

describe("pg test selection", () => {
  it("skips pg-gate only after a successful, empty listing of a pull request with no forced path", () => {
    let skips = 0;
    for (const event of EVENTS) {
      for (const changed of CHANGES) {
        for (const listing of LISTINGS) {
          const selection = selectPg({ event, changed, listing });
          if (selection.mode !== "none") continue;
          skips++;
          expect(event).toBe("pull_request");
          expect(changed).not.toBeNull();
          expect(changed?.some((file) => forcedReason(file) !== null)).toBe(false);
          expect(listing.ok).toBe(true);
          expect(listing.stdout.trim()).toBe("");
        }
      }
    }
    // The check must reach the skip case, or it proves nothing.
    expect(skips).toBeGreaterThan(0);
  });

  it("selects exactly the listed files when some are reached, and everything otherwise", () => {
    for (const event of EVENTS) {
      for (const changed of CHANGES) {
        for (const listing of LISTINGS) {
          const selection = selectPg({ event, changed, listing });
          const lines = listing.stdout.split("\n").filter((line) => line.trim() !== "");
          if (selection.mode === "some") {
            expect(selection.files).toEqual(lines);
          } else if (selection.mode === "all") {
            expect(selection.reason).not.toBe("");
          }
        }
      }
    }
  });

  it("forces every test when a file under src/ is renamed away", () => {
    const changed = parseNameStatus("R100\tsrc/features/quiz/old.ts\tsrc/features/quiz/new.ts\n");
    expect(changed).toContainEqual({ path: "src/features/quiz/old.ts", deleted: true });
    const selection = selectPg({
      event: "pull_request",
      changed,
      listing: { ok: true, stdout: "" },
    });
    expect(selection.mode).toBe("all");
  });
});
