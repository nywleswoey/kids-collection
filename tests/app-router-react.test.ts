import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { ESLint } from "eslint";
import { ROOT } from "./module-graph";

/**
 * App code may only use React exports that the App Router's React actually has.
 *
 * next aliases react and react-dom to its own bundled copies, while typecheck and
 * this suite resolve the declared packages. An export only the declared copy has
 * (such as useEffectEvent, which next 15.5's bundled 19.2 canary lacks) passes
 * both, and next build only warns, so lint is the gate that rejects it. The probe
 * imports every export of the declared copy, one per line, and lint must reject
 * exactly those the bundled copy lacks: no more, so ordinary hooks stay usable,
 * and no fewer.
 */

const require = createRequire(import.meta.url);

// The probe's text stands in for this file's contents; its path selects the app config.
const APP_FILE = "src/shared/sound/SoundProvider.tsx";

const eslint = new ESLint({ cwd: ROOT });

describe.each(["react", "react-dom"])("importing from %s in app code", (name) => {
  it("lint rejects exactly the exports Next's bundled copy lacks", async () => {
    const declared = Object.keys(require(name) as object);
    const bundled = require(`next/dist/compiled/${name}`) as object;
    const probe = `import {\n${declared.map((key) => `  ${key},\n`).join("")}} from "${name}";\n`;

    const [result] = await eslint.lintText(probe, { filePath: APP_FILE });

    expect(result.messages.filter((m) => m.fatal)).toEqual([]);
    const rejected = result.messages
      .filter((m) => m.ruleId === "no-restricted-imports")
      .map((m) => declared[m.line - 2]);
    expect(rejected).toEqual(declared.filter((key) => !Object.hasOwn(bundled, key)));
  }, 60_000);
});
