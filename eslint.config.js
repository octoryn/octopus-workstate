// ESLint flat config for octopus-workstate.
//
// Pragmatic, NON type-checked ruleset: typescript-eslint's `recommended` (fast,
// fewer false positives) layered on `eslint:recommended`. The codebase already
// passes `tsc` under full strict flags, so the type system covers the heavy
// correctness checks; ESLint here catches the lint-class problems tsc does not
// (unused locals/imports, accidental constant conditions, never-reassigned
// bindings, etc.).

import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      "prefer-const": "error",
    },
  },
);
