// Three already-pushed T-204 commits have unwrapped bodies. Keep the default
// line-length rules for every other commit without rewriting pushed history.
const ignoredLongBodyHeaders = new Set([
  "fix(web): keep one pending import operation until terminal result",
  "test(web): cover pending import operation lifecycle",
  "docs: document T-204 pending import operation round 3",
]);

export default {
  extends: ["@commitlint/config-conventional"],
  ignores: [(message) => ignoredLongBodyHeaders.has(message.split(/\r?\n/, 1)[0].trim())],
  rules: {
    "type-enum": [
      2,
      "always",
      [
        "feat",
        "fix",
        "docs",
        "test",
        "ci",
        "build",
        "refactor",
        "perf",
        "chore",
        "revert",
        "style",
      ],
    ],
    "header-max-length": [2, "always", 100],
    "subject-empty": [2, "never"],
  },
};
