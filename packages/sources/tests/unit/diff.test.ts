import { describe, expect, it } from "vitest";
import {
  computeSnapshotDiff,
  countCodePoints,
  MAX_DIFF_FRAGMENT_CHARS,
  MAX_DIFF_FRAGMENTS,
  MAX_DIFF_LCS_CELLS,
  MAX_DIFF_LCS_LINES,
  SNAPSHOT_DIFF_ALGORITHM,
  SNAPSHOT_DIFF_VERSION,
  type SnapshotDiff,
} from "../../src/change-diff.ts";

function changedDiff(
  previous: string | null | undefined,
  current: string | null | undefined,
): SnapshotDiff {
  const result = computeSnapshotDiff(previous, current);
  expect(result.status).toBe("changed");
  if (result.status !== "changed") {
    throw new Error("expected a changed diff");
  }
  return result.diff;
}

describe("computeSnapshotDiff — baseline and unavailable inputs", () => {
  it("treats a missing previous normalized text as unavailable instead of a change", () => {
    expect(computeSnapshotDiff(null, "fixture text\n")).toEqual({
      status: "unavailable",
      reason: "previous_missing",
    });
    expect(computeSnapshotDiff(undefined, "fixture text\n")).toEqual({
      status: "unavailable",
      reason: "previous_missing",
    });
  });

  it("treats a missing current normalized text as unavailable instead of a change", () => {
    expect(computeSnapshotDiff("fixture text\n", null)).toEqual({
      status: "unavailable",
      reason: "current_missing",
    });
    expect(computeSnapshotDiff(null, null)).toEqual({
      status: "unavailable",
      reason: "current_missing",
    });
  });

  it("reports identical normalized text as unchanged", () => {
    expect(computeSnapshotDiff("same fixture\nline two\n", "same fixture\nline two\n")).toEqual({
      status: "unchanged",
      reason: "identical_text",
    });
    expect(computeSnapshotDiff("", "")).toEqual({ status: "unchanged", reason: "identical_text" });
  });
});

describe("computeSnapshotDiff — change types", () => {
  it("detects added lines", () => {
    const diff = changedDiff("line one\nline three\n", "line one\nline two\nline three\n");
    expect(diff.version).toBe(SNAPSHOT_DIFF_VERSION);
    expect(diff.algorithm).toBe(SNAPSHOT_DIFF_ALGORITHM);
    expect(diff.changeType).toBe("added");
    expect(diff.summary).toEqual({
      previousChars: countCodePoints("line one\nline three\n"),
      currentChars: countCodePoints("line one\nline two\nline three\n"),
      previousLines: 3,
      currentLines: 4,
      addedLines: 1,
      removedLines: 0,
      addedChars: countCodePoints("line two"),
      removedChars: 0,
    });
    expect(diff.added).toEqual([{ line: 2, text: "line two" }]);
    expect(diff.removed).toEqual([]);
    expect(diff.truncated).toEqual({ added: false, removed: false, reasons: [] });
  });

  it("detects removed lines", () => {
    const diff = changedDiff("line one\nline two\nline three\n", "line one\nline three\n");
    expect(diff.changeType).toBe("removed");
    expect(diff.summary.addedLines).toBe(0);
    expect(diff.summary.removedLines).toBe(1);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([{ line: 2, text: "line two" }]);
  });

  it("detects modified lines and reports both sides with 1-based line numbers", () => {
    const diff = changedDiff(
      "fixture header\nold line\nfixture footer\n",
      "fixture header\nnew line\nfixture footer\n",
    );
    expect(diff.changeType).toBe("modified");
    expect(diff.summary.addedLines).toBe(1);
    expect(diff.summary.removedLines).toBe(1);
    expect(diff.added).toEqual([{ line: 2, text: "new line" }]);
    expect(diff.removed).toEqual([{ line: 2, text: "old line" }]);
  });

  it("handles empty content becoming non-empty and back", () => {
    const added = changedDiff("", "fixture line\n");
    expect(added.changeType).toBe("added");
    expect(added.summary.previousLines).toBe(0);
    expect(added.summary.currentLines).toBe(2);
    expect(added.added).toEqual([
      { line: 1, text: "fixture line" },
      { line: 2, text: "" },
    ]);

    const removed = changedDiff("fixture line\n", "");
    expect(removed.changeType).toBe("removed");
    expect(removed.summary.addedLines).toBe(0);
    expect(removed.summary.removedLines).toBe(2);
    expect(removed.removed).toEqual([
      { line: 1, text: "fixture line" },
      { line: 2, text: "" },
    ]);
  });

  it("treats a trailing-newline difference as a change of the last empty line", () => {
    const diff = changedDiff("fixture line\n", "fixture line");
    expect(diff.changeType).toBe("removed");
    expect(diff.removed).toEqual([{ line: 2, text: "" }]);
    expect(diff.added).toEqual([]);
  });

  it("keeps Unicode text intact and counts code points, not UTF-16 units", () => {
    const previous = "Тестовая строка — фикстура\nВторая строка\n";
    const current = "Тестовая строка — фикстура\nВторая строка 🧪✨\n";
    const diff = changedDiff(previous, current);
    expect(diff.changeType).toBe("modified");
    expect(diff.added).toEqual([{ line: 2, text: "Вторая строка 🧪✨" }]);
    expect(diff.removed).toEqual([{ line: 2, text: "Вторая строка" }]);
    expect(diff.summary.addedChars).toBe(countCodePoints("Вторая строка 🧪✨"));
    expect(diff.summary.removedChars).toBe(countCodePoints("Вторая строка"));
    expect(diff.summary.currentChars).toBe(countCodePoints(current));
  });
});

describe("computeSnapshotDiff — determinism and structure", () => {
  it("returns identical results on repeated calls and is JSON-serializable", () => {
    const previous = "alpha\nbeta\ngamma\ndelta\nepsilon\n";
    const current = "alpha\nbeta changed\ngamma\nnew line\ndelta\nepsilon\n";
    const first = changedDiff(previous, current);
    const second = changedDiff(previous, current);
    expect(first).toEqual(second);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });

  it("never depends on shared state between calls with different inputs", () => {
    const a = changedDiff("one\ntwo\n", "one\nthree\n");
    const b = changedDiff("x\ny\n", "x\ny\nz\n");
    const aAgain = changedDiff("one\ntwo\n", "one\nthree\n");
    expect(a).toEqual(aAgain);
    expect(a).not.toEqual(b);
  });

  it("emits removals before additions on ambiguous ties deterministically", () => {
    const diff = changedDiff("a\nb\n", "b\na\n");
    expect(diff.changeType).toBe("modified");
    expect(diff.removed).toEqual([{ line: 1, text: "a" }]);
    expect(diff.added).toEqual([{ line: 2, text: "a" }]);
  });

  it("does not include unchanged context lines in the diff", () => {
    const diff = changedDiff("keep one\nold\nkeep two\n", "keep one\nnew\nkeep two\n");
    expect(JSON.stringify(diff)).not.toContain("keep one");
    expect(JSON.stringify(diff)).not.toContain("keep two");
  });
});

describe("computeSnapshotDiff — large inputs and limits", () => {
  it("caps the number of stored fragments and marks truncation", () => {
    const total = MAX_DIFF_FRAGMENTS + 50;
    const addedLines = Array.from({ length: total }, (_, index) => `fixture line ${index + 1}`);
    const diff = changedDiff("", `${addedLines.join("\n")}\n`);
    expect(diff.summary.addedLines).toBe(total + 1);
    expect(diff.added).toHaveLength(MAX_DIFF_FRAGMENTS);
    expect(diff.added[0]).toEqual({ line: 1, text: "fixture line 1" });
    expect(diff.added.at(-1)).toEqual({
      line: MAX_DIFF_FRAGMENTS,
      text: `fixture line ${MAX_DIFF_FRAGMENTS}`,
    });
    expect(diff.truncated.added).toBe(true);
    expect(diff.truncated.removed).toBe(false);
    expect(diff.truncated.reasons).toContain("max_fragments");
  });

  it("truncates very long fragments by code points without breaking surrogate pairs", () => {
    const longLine = "🧪".repeat(MAX_DIFF_FRAGMENT_CHARS + 25);
    const diff = changedDiff("", longLine);
    expect(diff.added).toHaveLength(1);
    const stored = diff.added[0]!.text;
    expect(countCodePoints(stored)).toBe(MAX_DIFF_FRAGMENT_CHARS);
    expect(stored).toBe("🧪".repeat(MAX_DIFF_FRAGMENT_CHARS));
    expect(stored).not.toContain("\uFFFD");
    expect(diff.truncated.added).toBe(true);
    expect(diff.truncated.reasons).toContain("max_fragment_chars");
    // The full raw line is never embedded.
    expect(stored.length).toBeLessThan(longLine.length);
    expect(JSON.stringify(diff)).not.toContain(longLine);
  });

  it("falls back to a bounded coarse block replacement when the LCS table would be too large", () => {
    const side = Math.floor(Math.sqrt(MAX_DIFF_LCS_CELLS)) + 50;
    const previous = Array.from({ length: side }, (_, index) => `fixture old ${index + 1}`).join(
      "\n",
    );
    const current = Array.from({ length: side }, (_, index) => `fixture new ${index + 1}`).join(
      "\n",
    );
    const diff = changedDiff(previous, current);
    expect(diff.changeType).toBe("modified");
    expect(diff.summary.addedLines).toBe(side);
    expect(diff.summary.removedLines).toBe(side);
    expect(diff.added).toHaveLength(MAX_DIFF_FRAGMENTS);
    expect(diff.removed).toHaveLength(MAX_DIFF_FRAGMENTS);
    expect(diff.truncated.added).toBe(true);
    expect(diff.truncated.removed).toBe(true);
    expect(diff.truncated.reasons).toEqual(["max_fragments", "max_lcs_cells"]);
    expect(diff.added[0]).toEqual({ line: 1, text: "fixture new 1" });
    expect(diff.removed[0]).toEqual({ line: 1, text: "fixture old 1" });
    // Deterministic even on the coarse path.
    expect(changedDiff(previous, current)).toEqual(diff);
  });

  it("handles large identical inputs without producing fragments", () => {
    const text = Array.from(
      { length: 2000 },
      (_, index) => `fixture stable line ${index + 1}`,
    ).join("\n");
    expect(computeSnapshotDiff(text, text)).toEqual({
      status: "unchanged",
      reason: "identical_text",
    });
  });

  it("diffs a small change inside a large document using prefix/suffix trimming", () => {
    const lines = Array.from({ length: 2000 }, (_, index) => `fixture line ${index + 1}`);
    const previous = `${lines.join("\n")}\n`;
    const changedLines = [...lines];
    changedLines[1500] = "fixture changed line";
    const current = `${changedLines.join("\n")}\n`;
    const diff = changedDiff(previous, current);
    expect(diff.changeType).toBe("modified");
    expect(diff.summary.addedLines).toBe(1);
    expect(diff.summary.removedLines).toBe(1);
    expect(diff.added).toEqual([{ line: 1501, text: "fixture changed line" }]);
    expect(diff.removed).toEqual([{ line: 1501, text: "fixture line 1501" }]);
    expect(diff.truncated.reasons).toEqual([]);
  });

  it("handles empty content becoming a large many-line document with bounded output", () => {
    const total = 50_000;
    const lines = Array.from({ length: total }, (_, index) => `fixture ${index + 1}`);
    const current = lines.join("\n");
    const diff = changedDiff("", current);
    expect(diff.changeType).toBe("added");
    expect(diff.summary.previousLines).toBe(0);
    expect(diff.summary.currentLines).toBe(total);
    expect(diff.summary.addedLines).toBe(total);
    expect(diff.summary.removedLines).toBe(0);
    expect(diff.summary.addedChars).toBe(countCodePoints(current) - (total - 1));
    expect(diff.added).toHaveLength(MAX_DIFF_FRAGMENTS);
    expect(diff.removed).toEqual([]);
    expect(diff.added[0]).toEqual({ line: 1, text: "fixture 1" });
    expect(diff.added.at(-1)).toEqual({
      line: MAX_DIFF_FRAGMENTS,
      text: `fixture ${MAX_DIFF_FRAGMENTS}`,
    });
    expect(diff.truncated).toEqual({
      added: true,
      removed: false,
      reasons: ["max_fragments"],
    });
    // The stored diff stays bounded regardless of the input size.
    expect(JSON.stringify(diff).length).toBeLessThan(100_000);
    expect(JSON.stringify(diff)).not.toContain("fixture 50000");
    expect(changedDiff("", current)).toEqual(diff);
  });

  it("handles a large many-line document becoming empty with bounded output", () => {
    const total = 50_000;
    const previous = Array.from({ length: total }, (_, index) => `fixture ${index + 1}`).join("\n");
    const diff = changedDiff(previous, "");
    expect(diff.changeType).toBe("removed");
    expect(diff.summary.previousLines).toBe(total);
    expect(diff.summary.currentLines).toBe(0);
    expect(diff.summary.addedLines).toBe(0);
    expect(diff.summary.removedLines).toBe(total);
    expect(diff.summary.removedChars).toBe(countCodePoints(previous) - (total - 1));
    expect(diff.added).toEqual([]);
    expect(diff.removed).toHaveLength(MAX_DIFF_FRAGMENTS);
    expect(diff.removed[0]).toEqual({ line: 1, text: "fixture 1" });
    expect(diff.truncated).toEqual({
      added: false,
      removed: true,
      reasons: ["max_fragments"],
    });
    expect(JSON.stringify(diff).length).toBeLessThan(100_000);
    expect(changedDiff(previous, "")).toEqual(diff);
  });

  it("falls back deterministically for millions of short lines without keeping per-line output", () => {
    const total = 1_000_000;
    const previous = "x\n".repeat(total);
    const current = "y\n".repeat(total);
    const diff = changedDiff(previous, current);
    expect(diff.changeType).toBe("modified");
    expect(diff.summary.previousLines).toBe(total + 1);
    expect(diff.summary.currentLines).toBe(total + 1);
    expect(diff.summary.addedLines).toBe(total);
    expect(diff.summary.removedLines).toBe(total);
    expect(diff.summary.addedChars).toBe(total);
    expect(diff.summary.removedChars).toBe(total);
    expect(diff.added).toHaveLength(MAX_DIFF_FRAGMENTS);
    expect(diff.removed).toHaveLength(MAX_DIFF_FRAGMENTS);
    expect(diff.added[0]).toEqual({ line: 1, text: "y" });
    expect(diff.removed[0]).toEqual({ line: 1, text: "x" });
    expect(diff.truncated).toEqual({
      added: true,
      removed: true,
      reasons: ["max_fragments", "max_lcs_cells"],
    });
    expect(JSON.stringify(diff).length).toBeLessThan(100_000);
    expect(changedDiff(previous, current)).toEqual(diff);
  });

  it("falls back when the middle part has too many lines for the exact LCS bound", () => {
    const total = MAX_DIFF_LCS_LINES + 500;
    const previous = Array.from({ length: total }, () => "a").join("\n");
    const current = "b";
    const diff = changedDiff(previous, current);
    expect(diff.changeType).toBe("modified");
    expect(diff.summary.removedLines).toBe(total);
    expect(diff.summary.addedLines).toBe(1);
    expect(diff.removed).toHaveLength(MAX_DIFF_FRAGMENTS);
    expect(diff.added).toEqual([{ line: 1, text: "b" }]);
    expect(diff.truncated.added).toBe(false);
    expect(diff.truncated.removed).toBe(true);
    expect(diff.truncated.reasons).toEqual(["max_fragments", "max_lcs_lines"]);
    expect(changedDiff(previous, current)).toEqual(diff);
  });

  it("diffs one changed line inside a realistic large document without fallback", () => {
    const total = 200_000;
    const lines = Array.from({ length: total }, (_, index) => `fixture line ${index + 1}`);
    const previous = `${lines.join("\n")}\n`;
    lines[123_456] = "fixture changed line";
    const current = `${lines.join("\n")}\n`;
    const diff = changedDiff(previous, current);
    expect(diff.changeType).toBe("modified");
    expect(diff.summary.addedLines).toBe(1);
    expect(diff.summary.removedLines).toBe(1);
    expect(diff.added).toEqual([{ line: 123_457, text: "fixture changed line" }]);
    expect(diff.removed).toEqual([{ line: 123_457, text: "fixture line 123457" }]);
    expect(diff.truncated).toEqual({ added: false, removed: false, reasons: [] });
    expect(JSON.stringify(diff).length).toBeLessThan(1_000);
  });

  it("truncates a very large changed line without copying the full text into the diff", () => {
    const longLine = "z".repeat(1_000_000);
    const diff = changedDiff("fixture old", longLine);
    expect(diff.summary.addedLines).toBe(1);
    expect(diff.summary.removedLines).toBe(1);
    expect(diff.summary.addedChars).toBe(1_000_000);
    expect(diff.added).toEqual([{ line: 1, text: "z".repeat(MAX_DIFF_FRAGMENT_CHARS) }]);
    expect(diff.removed).toEqual([{ line: 1, text: "fixture old" }]);
    expect(diff.truncated).toEqual({
      added: true,
      removed: false,
      reasons: ["max_fragment_chars"],
    });
    expect(JSON.stringify(diff).length).toBeLessThan(5_000);
  });
});
