import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { buildPickCommand, renderJudgeTable, type JudgeTableRow, type PickSelection } from "../src/seed/judge-table";

function row(overrides: Partial<JudgeTableRow>): JudgeTableRow {
  return {
    name: "Longbowman",
    rarity: "common",
    imagePrompt: "a cheerful archer",
    candidates: [
      { providerId: "cloudflare-sdxl", fileName: "warriors-longbowman-aaaa-cloudflare-sdxl-bbbb.png" },
      { providerId: "supergrok-manual", fileName: "warriors-longbowman-aaaa-supergrok-manual-cccc.png" },
    ],
    outcome: { status: "missing" },
    ...overrides,
  };
}

describe("renderJudgeTable", () => {
  it("badges the judged winner's cell and shows its reason", () => {
    const html = renderJudgeTable({
      theme: "Warriors",
      rows: [row({ outcome: { status: "judged", winner: "cloudflare-sdxl", reason: "sharper lines" } })],
    });
    expect(html).toContain("Recommended");
    expect(html).toContain("sharper lines");
    expect(html).toContain("warriors-longbowman-aaaa-cloudflare-sdxl-bbbb.png");
    expect(html).toContain("warriors-longbowman-aaaa-supergrok-manual-cccc.png");
  });

  it("badges the only candidate for a single-candidate card, with no judge call implied", () => {
    const html = renderJudgeTable({
      theme: "Warriors",
      rows: [
        row({
          candidates: [{ providerId: "cloudflare-sdxl", fileName: "only.png" }],
          outcome: { status: "single", winner: "cloudflare-sdxl", reason: "only candidate available" },
        }),
      ],
    });
    expect(html).toContain("Recommended");
    expect(html).toContain("only candidate available");
  });

  it("shows a cached verdict distinctly from a freshly judged one, both still reasoned", () => {
    const html = renderJudgeTable({
      theme: "Warriors",
      rows: [row({ outcome: { status: "cached", winner: "supergrok-manual", reason: "better likeness" } })],
    });
    expect(html).toContain("cached");
    expect(html).toContain("better likeness");
  });

  it("shows no badge and the reason for an unjudged card", () => {
    const html = renderJudgeTable({
      theme: "Warriors",
      rows: [row({ outcome: { status: "unjudged", reason: "the claude CLI is not on PATH" } })],
    });
    expect(html).not.toContain('class="badge"');
    expect(html).toContain("the claude CLI is not on PATH");
  });

  it("shows a missing-candidate placeholder for a card with no candidate at all", () => {
    const html = renderJudgeTable({
      theme: "Warriors",
      rows: [
        row({
          candidates: [
            { providerId: "cloudflare-sdxl", fileName: undefined },
            { providerId: "supergrok-manual", fileName: undefined },
          ],
          outcome: { status: "missing" },
        }),
      ],
    });
    expect(html).toContain("no candidate");
    expect(html).not.toContain('class="badge"');
  });

  it("escapes card names and reasons", () => {
    const html = renderJudgeTable({
      theme: "Warriors",
      rows: [
        row({
          name: `<script>alert(1)</script>`,
          outcome: { status: "judged", winner: "cloudflare-sdxl", reason: `"quoted" & <tag>` },
        }),
      ],
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("renders a theme-wide --use-free command when every row agrees", () => {
    const html = renderJudgeTable({
      theme: "Warriors",
      rows: [
        row({ name: "A", outcome: { status: "judged", winner: "cloudflare-sdxl", reason: "x" } }),
        row({ name: "B", outcome: { status: "cached", winner: "cloudflare-sdxl", reason: "x" } }),
      ],
    });
    expect(html).toContain(`pnpm theme-picks "Warriors"</code>`);
  });

  it("renders a bare command when every row is preselected to its own differing recommendation", () => {
    const html = renderJudgeTable({
      theme: "Warriors",
      rows: [
        row({ name: "A", outcome: { status: "judged", winner: "cloudflare-sdxl", reason: "x" } }),
        row({ name: "B", outcome: { status: "judged", winner: "cloudflare-sdxl", reason: "x" } }),
        row({ name: "C", outcome: { status: "judged", winner: "supergrok-manual", reason: "x" } }),
      ],
    });
    expect(html).toContain(`pnpm theme-picks "Warriors"</code>`);
  });

  it("renders a --use for an unjudged row's preselected first candidate", () => {
    const html = renderJudgeTable({
      theme: "Warriors",
      rows: [
        row({ name: "A", outcome: { status: "judged", winner: "cloudflare-sdxl", reason: "x" } }),
        row({ name: "B", outcome: { status: "unjudged", reason: "no claude" } }),
      ],
    });
    expect(html).toContain(`pnpm theme-picks "Warriors" --use "B=cloudflare-sdxl"</code>`);
  });

  it("leaves a card with no candidate at all out of the generated command", () => {
    const html = renderJudgeTable({
      theme: "Warriors",
      rows: [
        row({ name: "A", outcome: { status: "judged", winner: "cloudflare-sdxl", reason: "x" } }),
        row({
          name: "B",
          candidates: [
            { providerId: "cloudflare-sdxl", fileName: undefined },
            { providerId: "supergrok-manual", fileName: undefined },
          ],
          outcome: { status: "missing" },
        }),
      ],
    });
    expect(html).not.toContain("B=");
  });
});

describe("buildPickCommand", () => {
  function sel(name: string, providerId?: string, recommended?: string): PickSelection {
    return { name, providerId, recommended };
  }

  it("produces a bare theme command when every selection matches its own recommendation", () => {
    expect(
      buildPickCommand("Warriors", [
        sel("A", "cloudflare-sdxl", "cloudflare-sdxl"),
        sel("B", "supergrok-manual", "supergrok-manual"),
      ]),
    ).toBe('pnpm theme-picks "Warriors"');
  });

  it("adds --use only for selections that differ from their own recommendation", () => {
    expect(
      buildPickCommand("Warriors", [
        sel("A", "cloudflare-sdxl", "cloudflare-sdxl"),
        sel("B", "cloudflare-sdxl", "cloudflare-sdxl"),
        sel("C", "supergrok-manual", "cloudflare-sdxl"),
      ]),
    ).toBe('pnpm theme-picks "Warriors" --use "C=supergrok-manual"');
  });

  it("keeps a switched pick that happens to match the other rows' majority", () => {
    expect(
      buildPickCommand("Warriors", [
        sel("A", "cloudflare-sdxl", "cloudflare-sdxl"),
        sel("B", "cloudflare-sdxl", "cloudflare-sdxl"),
        sel("C", "cloudflare-sdxl", "supergrok-manual"),
      ]),
    ).toBe('pnpm theme-picks "Warriors" --use "C=cloudflare-sdxl"');
  });

  it("always adds --use for a selection whose row has no recommendation", () => {
    expect(
      buildPickCommand("Warriors", [sel("A", "cloudflare-sdxl", "cloudflare-sdxl"), sel("B", "cloudflare-sdxl")]),
    ).toBe('pnpm theme-picks "Warriors" --use "B=cloudflare-sdxl"');
  });

  it("skips a selection with no providerId (no candidate to pick)", () => {
    expect(buildPickCommand("Warriors", [sel("A", "cloudflare-sdxl", "cloudflare-sdxl"), sel("B", undefined)])).toBe(
      'pnpm theme-picks "Warriors"',
    );
  });

  it("shell-quotes a theme or card name containing a double quote", () => {
    expect(
      buildPickCommand('Odd "Theme"', [sel("A", "cloudflare-sdxl", "cloudflare-sdxl"), sel("B", "supergrok-manual")]),
    ).toBe('pnpm theme-picks "Odd \\"Theme\\"" --use "B=supergrok-manual"');
  });
});

describe("--animate in the copy-command", () => {
  const html = renderJudgeTable({
    theme: "Warriors",
    rows: [row({ outcome: { status: "judged", winner: "cloudflare-sdxl", reason: "sharper lines" } })],
  });

  it("appends --animate only when asked", () => {
    const selections: PickSelection[] = [{ name: "A", providerId: "cloudflare-sdxl", recommended: "cloudflare-sdxl" }];
    expect(buildPickCommand("Warriors", selections, true)).toBe('pnpm theme-picks "Warriors" --animate');
    expect(buildPickCommand("Warriors", selections)).toBe('pnpm theme-picks "Warriors"');
  });

  it("renders an unchecked 'Animate legendary cards' box and a first command without the flag", () => {
    expect(html).toMatch(/<input id="animate-box" type="checkbox" onchange="kcRecompute\(\)"> Animate legendary cards/);
    expect(html).toContain(`pnpm theme-picks "Warriors"</code>`);
  });

  it("the page script adds --animate to the command only while the box is ticked", () => {
    const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
    const cmd = { textContent: "" };
    const box = { checked: false };
    const document = {
      querySelectorAll: () => [{ getAttribute: () => "Longbowman", value: "cloudflare-sdxl" }],
      getElementById: (id: string) => (id === "animate-box" ? box : cmd),
    };
    const context = vm.createContext({ document });
    vm.runInContext(script, context);
    const run = () => void vm.runInContext("kcRecompute()", context);
    expect(cmd.textContent).toBe('pnpm theme-picks "Warriors"');
    box.checked = true;
    run();
    expect(cmd.textContent).toBe('pnpm theme-picks "Warriors" --animate');
    box.checked = false;
    run();
    expect(cmd.textContent).toBe('pnpm theme-picks "Warriors"');
  });
});
