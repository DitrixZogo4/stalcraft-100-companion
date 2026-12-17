/**
 * Deterministic snapshot diff (T-702).
 *
 * Pure, infrastructure-free comparison of two normalized source texts. The
 * result is stored in `change_events.diff` and must be reproducible: the same
 * pair of texts always yields the same JSON, independent of SQL row order,
 * process state or time.
 *
 * Algorithm (`line-diff-v1`):
 * 1. Both texts are split into lines by `\n` (no other normalization is
 *    applied — the texts are already normalized by `normalizeResponseText`).
 * 2. Identical texts return `unchanged`.
 * 3. Common prefix and suffix lines are trimmed.
 * 4. The remaining middle part is compared with an exact LCS dynamic
 *    programming table when it is small enough (`MAX_DIFF_LCS_CELLS`); on ties
 *    removals are emitted before additions, which makes the output fully
 *    deterministic. For very large middle parts the comparison degrades to a
 *    coarse block replacement of the middle part (still deterministic and
 *    bounded in memory/time).
 * 5. Only bounded fragments are stored: at most `MAX_DIFF_FRAGMENTS` entries
 *    per side, each text truncated to `MAX_DIFF_FRAGMENT_CHARS` code points.
 *    Full raw source bodies are never embedded in the diff.
 */
export const SNAPSHOT_DIFF_VERSION = 1;
export const SNAPSHOT_DIFF_ALGORITHM = "line-diff-v1";

/** Maximum number of changed lines kept in `added` / `removed`. */
export const MAX_DIFF_FRAGMENTS = 200;
/** Maximum length (in Unicode code points) of one stored fragment text. */
export const MAX_DIFF_FRAGMENT_CHARS = 500;
/** Above this many LCS cells (prevMiddle * curMiddle) the exact LCS is skipped. */
export const MAX_DIFF_LCS_CELLS = 1_000_000;

export type DiffTruncationReason = "max_fragments" | "max_fragment_chars" | "max_lcs_cells";

export interface DiffFragment {
  /** 1-based line number in the document the fragment belongs to. */
  readonly line: number;
  /** Line text, possibly truncated to `MAX_DIFF_FRAGMENT_CHARS` code points. */
  readonly text: string;
}

export interface SnapshotDiffSummary {
  readonly previousChars: number;
  readonly currentChars: number;
  readonly previousLines: number;
  readonly currentLines: number;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly addedChars: number;
  readonly removedChars: number;
}

export interface SnapshotDiffTruncation {
  readonly added: boolean;
  readonly removed: boolean;
  readonly reasons: readonly DiffTruncationReason[];
}

export interface SnapshotDiff {
  readonly version: typeof SNAPSHOT_DIFF_VERSION;
  readonly algorithm: typeof SNAPSHOT_DIFF_ALGORITHM;
  readonly changeType: "added" | "removed" | "modified";
  readonly summary: SnapshotDiffSummary;
  readonly added: readonly DiffFragment[];
  readonly removed: readonly DiffFragment[];
  readonly truncated: SnapshotDiffTruncation;
}

export type SnapshotDiffResult =
  | { readonly status: "unchanged"; readonly reason: "identical_text" }
  | {
      readonly status: "unavailable";
      readonly reason: "previous_missing" | "current_missing";
    }
  | { readonly status: "changed"; readonly diff: SnapshotDiff };

/** Number of Unicode code points (surrogate pairs count as one character). */
export function countCodePoints(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
      }
    }
    count += 1;
  }
  return count;
}

function truncateCodePoints(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    // UTF-16 length is an upper bound for code point count: no truncation needed.
    return { text, truncated: false };
  }
  let count = 0;
  let index = 0;
  while (index < text.length && count < maxChars) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
      }
    }
    index += 1;
    count += 1;
  }
  return { text: text.slice(0, index), truncated: index < text.length };
}

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split("\n");
}

interface LineOp {
  readonly op: "add" | "remove";
  /** 1-based line number in the document the line belongs to. */
  readonly line: number;
  readonly text: string;
}

/**
 * Exact LCS diff of two line arrays. Deterministic tie-breaking: when both
 * skipping a previous line and taking a current line keep the LCS length,
 * the removal is emitted first.
 */
function computeLcsOps(previous: readonly string[], current: readonly string[]): LineOp[] {
  const rows = previous.length;
  const columns = current.length;
  const width = columns + 1;
  const table = new Int32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      if (previous[i] === current[j]) {
        table[i * width + j] = table[(i + 1) * width + (j + 1)]! + 1;
      } else {
        const skipPrevious = table[(i + 1) * width + j]!;
        const takeCurrent = table[i * width + (j + 1)]!;
        table[i * width + j] = skipPrevious >= takeCurrent ? skipPrevious : takeCurrent;
      }
    }
  }

  const ops: LineOp[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (previous[i] === current[j]) {
      i += 1;
      j += 1;
      continue;
    }
    const skipPrevious = table[(i + 1) * width + j]!;
    const takeCurrent = table[i * width + (j + 1)]!;
    if (skipPrevious >= takeCurrent) {
      ops.push({ op: "remove", line: i + 1, text: previous[i]! });
      i += 1;
    } else {
      ops.push({ op: "add", line: j + 1, text: current[j]! });
      j += 1;
    }
  }
  while (i < rows) {
    ops.push({ op: "remove", line: i + 1, text: previous[i]! });
    i += 1;
  }
  while (j < columns) {
    ops.push({ op: "add", line: j + 1, text: current[j]! });
    j += 1;
  }
  return ops;
}

/**
 * Compares the normalized text of the previous and current snapshot of one
 * source.
 *
 * - `previousNormalizedText === null/undefined` → `unavailable`
 *   (`previous_missing`): the previous snapshot has no normalized text, so no
 *   comparison is possible and no event must be produced.
 * - `currentNormalizedText === null/undefined` → `unavailable`
 *   (`current_missing`): nothing to compare safely.
 * - Identical texts → `unchanged`.
 * - Otherwise → `changed` with a bounded, deterministic structured diff.
 *
 * The caller is responsible for the "first snapshot" (no previous snapshot)
 * baseline rule; a missing previous snapshot is not a text-level concern.
 */
export function computeSnapshotDiff(
  previousNormalizedText: string | null | undefined,
  currentNormalizedText: string | null | undefined,
): SnapshotDiffResult {
  if (currentNormalizedText === null || currentNormalizedText === undefined) {
    return { status: "unavailable", reason: "current_missing" };
  }
  if (previousNormalizedText === null || previousNormalizedText === undefined) {
    return { status: "unavailable", reason: "previous_missing" };
  }
  if (previousNormalizedText === currentNormalizedText) {
    return { status: "unchanged", reason: "identical_text" };
  }

  const previousLines = splitLines(previousNormalizedText);
  const currentLines = splitLines(currentNormalizedText);

  let prefix = 0;
  while (
    prefix < previousLines.length &&
    prefix < currentLines.length &&
    previousLines[prefix] === currentLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < previousLines.length - prefix &&
    suffix < currentLines.length - prefix &&
    previousLines[previousLines.length - 1 - suffix] ===
      currentLines[currentLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const previousMiddle = previousLines.slice(prefix, previousLines.length - suffix);
  const currentMiddle = currentLines.slice(prefix, currentLines.length - suffix);

  const reasons = new Set<DiffTruncationReason>();
  let addedOps: LineOp[] = [];
  let removedOps: LineOp[] = [];

  if (previousMiddle.length === 0) {
    addedOps = currentMiddle.map((text, index) => ({
      op: "add" as const,
      line: prefix + index + 1,
      text,
    }));
  } else if (currentMiddle.length === 0) {
    removedOps = previousMiddle.map((text, index) => ({
      op: "remove" as const,
      line: prefix + index + 1,
      text,
    }));
  } else if (previousMiddle.length * currentMiddle.length <= MAX_DIFF_LCS_CELLS) {
    for (const operation of computeLcsOps(previousMiddle, currentMiddle)) {
      if (operation.op === "add") {
        addedOps.push({ ...operation, line: prefix + operation.line });
      } else {
        removedOps.push({ ...operation, line: prefix + operation.line });
      }
    }
  } else {
    reasons.add("max_lcs_cells");
    removedOps = previousMiddle.map((text, index) => ({
      op: "remove" as const,
      line: prefix + index + 1,
      text,
    }));
    addedOps = currentMiddle.map((text, index) => ({
      op: "add" as const,
      line: prefix + index + 1,
      text,
    }));
  }

  const addedLines = addedOps.length;
  const removedLines = removedOps.length;
  let addedChars = 0;
  for (const operation of addedOps) {
    addedChars += countCodePoints(operation.text);
  }
  let removedChars = 0;
  for (const operation of removedOps) {
    removedChars += countCodePoints(operation.text);
  }

  let addedTruncated = false;
  let removedTruncated = false;
  if (addedOps.length > MAX_DIFF_FRAGMENTS) {
    addedOps = addedOps.slice(0, MAX_DIFF_FRAGMENTS);
    addedTruncated = true;
    reasons.add("max_fragments");
  }
  if (removedOps.length > MAX_DIFF_FRAGMENTS) {
    removedOps = removedOps.slice(0, MAX_DIFF_FRAGMENTS);
    removedTruncated = true;
    reasons.add("max_fragments");
  }

  const added: DiffFragment[] = addedOps.map((operation) => {
    const truncated = truncateCodePoints(operation.text, MAX_DIFF_FRAGMENT_CHARS);
    if (truncated.truncated) {
      addedTruncated = true;
      reasons.add("max_fragment_chars");
    }
    return { line: operation.line, text: truncated.text };
  });
  const removed: DiffFragment[] = removedOps.map((operation) => {
    const truncated = truncateCodePoints(operation.text, MAX_DIFF_FRAGMENT_CHARS);
    if (truncated.truncated) {
      removedTruncated = true;
      reasons.add("max_fragment_chars");
    }
    return { line: operation.line, text: truncated.text };
  });

  const changeType: SnapshotDiff["changeType"] =
    removedLines === 0 ? "added" : addedLines === 0 ? "removed" : "modified";

  return {
    status: "changed",
    diff: {
      version: SNAPSHOT_DIFF_VERSION,
      algorithm: SNAPSHOT_DIFF_ALGORITHM,
      changeType,
      summary: {
        previousChars: countCodePoints(previousNormalizedText),
        currentChars: countCodePoints(currentNormalizedText),
        previousLines: previousLines.length,
        currentLines: currentLines.length,
        addedLines,
        removedLines,
        addedChars,
        removedChars,
      },
      added,
      removed,
      truncated: {
        added: addedTruncated,
        removed: removedTruncated,
        reasons: [...reasons].sort(),
      },
    },
  };
}
