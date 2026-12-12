import { createRequire } from "node:module";
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypeScript from "eslint-config-next/typescript";
import tseslint from "typescript-eslint";

const require = createRequire(import.meta.url);

// The App Router does not run the react and react-dom this package declares: next aliases
// them to copies bundled inside it, which can lag behind. Typecheck and the unit tests resolve
// the declared packages, so an export only they have passes both and then throws in the app.
// Read from the installed packages, the list empties itself once next bundles a React that
// has caught up.
const exportsTheAppRouterLacks = ["react", "react-dom"].flatMap((name) => {
  const declared = require(name);
  const bundled = require(`next/dist/compiled/${name}`);
  const importNames = Object.keys(declared).filter((key) => !Object.hasOwn(bundled, key));
  // An entry with no importNames still rejects every `import * as` of the module.
  if (importNames.length === 0) return [];
  const nextVersion = require("next/package.json").version;
  return [
    {
      name,
      importNames,
      message: `Next ${nextVersion}'s App Router runs its bundled ${name} ${bundled.version}, not the declared ${declared.version}, and that build does not export it.`,
    },
  ];
});

export default defineConfig([
  globalIgnores([".next/**", "node_modules/**", "archive/**", "public/**"]),
  ...nextVitals,
  ...nextTypeScript,
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ["**/*.{ts,tsx,mts,cts}"],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "react-hooks/exhaustive-deps": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/no-deprecated": "error",
    },
  },
  {
    // The test roots run on the declared React in Node, never in the App Router.
    ignores: ["tests/**", "tests-pg/**", "tests-live/**"],
    rules: {
      "no-restricted-imports": ["error", { paths: exportsTheAppRouterLacks }],
    },
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    extends: [tseslint.configs.disableTypeChecked],
  },
]);
