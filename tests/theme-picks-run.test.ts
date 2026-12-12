import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runThemePicks } from "../scripts/theme-picks/run";

// Source: the captain's "yes, add to theme-picks": --animate runs the --auto-video lane only after
// the picks are written; a refusal skips it; an animation failure leaves the picks standing.
function setup(record: number, animate: number, flag = true) {
  const calls: string[] = [];
  const code = runThemePicks(
    { themeName: "Artillery", uses: [], animate: flag },
    {
      record: () => (calls.push("record"), record),
      animate: (theme) => (calls.push(`animate:${theme}`), animate),
    },
  );
  return { calls, code };
}

describe("runThemePicks", () => {
  let errors: string[];
  beforeEach(() => {
    errors = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((m: string) => void errors.push(m));
  });
  afterEach(() => vi.restoreAllMocks());

  it("animates the theme after a successful write", () => {
    expect(setup(0, 0)).toEqual({ calls: ["record", "animate:Artillery"], code: 0 });
  });

  it("does not animate when the picks were refused", () => {
    expect(setup(1, 0)).toEqual({ calls: ["record"], code: 1 });
  });

  it("does not animate without --animate", () => {
    expect(setup(0, 0, false)).toEqual({ calls: ["record"], code: 0 });
  });

  it("reports an animation failure, says the picks stand, and names the re-run command", () => {
    const { code } = setup(0, 3);
    expect(code).toBe(3);
    expect(errors.join("\n")).toContain("picks above are recorded and stand");
    expect(errors.join("\n")).toContain('pnpm supergrok "Artillery" --auto-video');
  });
});
