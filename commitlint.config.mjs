export default {
  extends: ["@commitlint/config-conventional"],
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
