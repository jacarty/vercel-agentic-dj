import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Ten existing effects set state directly (docs/tech-debt.md). A warning
  // until they are reworked and tested in the running app; then an error again.
  {
    rules: {
      "react-hooks/set-state-in-effect": "warn",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Eve eval/dev runtime artifacts (not app source)
    ".eve/**",
    // Output of `eve build`.
    ".output/**",
  ]),
]);

export default eslintConfig;
