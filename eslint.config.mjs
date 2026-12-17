import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import prettier from "eslint-config-prettier";
import globals from "globals";

export default [
  {
    ignores: [
      "**/node_modules/**",
      "**/.next/**",
      "**/.next-bak/**",
      "**/dist/**",
      "**/out/**",
      "**/build/**",
      "**/coverage/**",
      "**/playwright-report/**",
      "**/test-results/**",
      "**/blob-report/**",
      "**/.workbuddy-ai/**",
      "**/.pnpm-store/**",
      "packages/db/drizzle/**",
      "**/next-env.d.ts",
      "**/*.tsbuildinfo",
    ],
  },
  ...nextVitals,
  ...nextTs,
  {
    settings: {
      next: {
        rootDir: "apps/web",
      },
    },
  },
  {
    files: ["**/*.{js,mjs,cjs,ts,tsx,mts,cts}"],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ["apps/web/**/*.{js,mjs,cjs,ts,tsx}"],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
  },
  {
    files: ["**/*.config.{js,mjs,cjs,ts}", "eslint.config.mjs", "apps/web/e2e/**/*.ts"],
    rules: {
      "import/no-anonymous-default-export": "off",
    },
  },
  // Must stay last: disables ESLint formatting rules that conflict with Prettier.
  prettier,
];
