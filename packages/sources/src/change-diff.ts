/**
 * Deterministic snapshot diff (T-702).
 *
 * Pure, infrastructure-free comparison of two normalized source texts. The
 * result is stored in `change_events.diff` and must be reproducible: the same
 * pair of texts always yields the same JSON, independent of SQL row order,
 * process state or time.
 *
 * Algorithm (`line-diff-v1`):
 * 1. Both texts are treated as lines split by `\n` (no other normalization is
 *    applied — the texts are already normalized by `normalizeResponseText`).
 * 2. Identical texts return `unchanged`.
 * 3. Common prefix and suffix lines are trimmed by streaming over the input
 *    strings without materializing full line arrays.
 * 4. The remaining middle part is compared with an exact LCS dynamic
 *    programming table only when it is small enough (`MAX_DIFF_LCS_CELLS`
 *    cells and `MAX_DIFF_LCS_LINES` lines per side); on ties removals are
 *    emitted before additions, which makes the output fully deterministic.
 *    For larger inputs the comparison degrades to a deterministic coarse block
 *    replacement of the middle part (still bounded in memory/time).
 * 5. Counters are always computed over the whole middle part while streaming;
 *    only bounded fragments are stored: at most `MAX_DIFF_FRAGMENTS` entries
 *    per side, each text truncated to `MAX_DIFF_FRAGMENT_CHARS` code points.
 *    Full raw source bodies are never embedded in the diff and no operation
 *    arrays proportional to the total number of lines are created.
 */
export const SNAPSHOT_DIFF_VERSION = 1;
export const SNAPSHOT_DIFF_ALGORITHM = "line-diff-v1";

/** Maximum number of changed lines kept in `added` / `removed`. */
export const MAX_DIFF_FRAGMENTS = 200;
/** Maximum length (in Unicode code points) of one stored fragment text. */
export const MAX_DIFF_FRAGMENT_CHARS = 500;
/** Above this many LCS cells (prevMiddle * curMiddle) the exact LCS is skipped. */
export const MAX_DIFF_LCS_CELLS = 1_000_000;
/** Above this many middle lines on either side the exact LCS is skipped. */
export const MAX_DIFF_LCS_LINES = 20_000;

export type DiffTruncationReason =
  "max_fragments" | "max_fragment_chars" | "max_lcs_cells" | "max_lcs_lines";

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

function countCodePointsInRange(text: string, start: number, end: number): number {
  let count = 0;
  for (let index = start; index < end; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < end) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
      }
    }
    count += 1;
  }
  return count;
}

function sliceCodePointsInRange(
  text: string,
  start: number,
  end: number,
  maxChars: number,
): { text: string; truncated: boolean } {
  let count = 0;
  let index = start;
  while (index < end && count < maxChars) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < end) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
      }
    }
    index += 1;
    count += 1;
  }
  return { text: text.slice(start, index), truncated: index < end };
}

function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let lines = 1;
  let index = text.indexOf("\n");
  while (index !== -1) {
    lines += 1;
    index = text.indexOf("\n", index + 1);
  }
  return lines;
}

interface ForwardLineCursor {
  line: number;
  start: number;
  end: number;
  done: boolean;
  advance(): boolean;
}

/** Streaming forward line cursor over `text.split("\n")` without building the array. */
function createForwardLineCursor(text: string): ForwardLineCursor {
  let position = 0;
  let hasNext = text.length > 0;
  const cursor: ForwardLineCursor = {
    line: 0,
    start: 0,
    end: 0,
    done: text.length === 0,
    advance() {
      if (!hasNext) {
        cursor.done = true;
        return false;
      }
      const newline = text.indexOf("\n", position);
      cursor.start = position;
      if (newline === -1) {
        cursor.end = text.length;
        hasNext = false;
      } else {
        cursor.end = newline;
        position = newline + 1;
      }
      cursor.line += 1;
      cursor.done = false;
      return true;
    },
  };
  return cursor;
}

interface BackwardLineCursor {
  start: number;
  end: number;
  done: boolean;
  advance(): boolean;
}

/** Streaming backward line cursor over `text.split("\n")` without building the array. */
function createBackwardLineCursor(text: string): BackwardLineCursor {
  let end = text.length;
  let hasNext = text.length > 0;
  const cursor: BackwardLineCursor = {
    start: 0,
    end: 0,
    done: text.length === 0,
    advance() {
      if (!hasNext) {
        cursor.done = true;
        return false;
      }
      const newline = text.lastIndexOf("\n", end - 1);
      cursor.start = newline + 1;
      cursor.end = end;
      if (newline === -1) {
        hasNext = false;
      } else {
        end = newline;
      }
      cursor.done = false;
      return true;
    },
  };
  return cursor;
}

function rangesEqual(
  left: string,
  leftStart: number,
  leftEnd: number,
  right: string,
  rightStart: number,
  rightEnd: number,
): boolean {
  const length = leftEnd - leftStart;
  if (length !== rightEnd - rightStart) {
    return false;
  }
  for (let offset = 0; offset < length; offset += 1) {
    if (left.charCodeAt(leftStart + offset) !== right.charCodeAt(rightStart + offset)) {
      return false;
    }
  }
  return true;
}

interface SideAccumulator {
  lines: number;
  chars: number;
  fragments: DiffFragment[];
  truncated: boolean;
}

function createSideAccumulator(): SideAccumulator {
  return { lines: 0, chars: 0, fragments: [], truncated: false };
}

function recordRangeFragment(
  accumulator: SideAccumulator,
  line: number,
  text: string,
  start: number,
  end: number,
  reasons: Set<DiffTruncationReason>,
): void {
  accumulator.lines += 1;
  accumulator.chars += countCodePointsInRange(text, start, end);
  if (accumulator.fragments.length >= MAX_DIFF_FRAGMENTS) {
    accumulator.truncated = true;
    reasons.add("max_fragments");
    return;
  }
  const truncated = sliceCodePointsInRange(text, start, end, MAX_DIFF_FRAGMENT_CHARS);
  if (truncated.truncated) {
    accumulator.truncated = true;
    reasons.add("max_fragment_chars");
  }
  accumulator.fragments.push({ line, text: truncated.text });
}

/** Streams `lineCount` middle lines starting after `prefix` skipped lines. */
function streamMiddleLines(
  text: string,
  prefix: number,
  lineCount: number,
  onLine: (line: number, start: number, end: number) => void,
): void {
  if (lineCount === 0) {
    return;
  }
  const cursor = createForwardLineCursor(text);
  for (let skipped = 0; skipped < prefix; skipped += 1) {
    if (!cursor.advance()) {
      throw new Error("change-diff line stream ended before the middle part.");
    }
  }
  for (let index = 0; index < lineCount; index += 1) {
    if (!cursor.advance()) {
      throw new Error("change-diff line stream ended unexpectedly.");
    }
    onLine(prefix + index + 1, cursor.start, cursor.end);
  }
}

interface LineSpans {
  readonly starts: Int32Array;
  readonly ends: Int32Array;
}

function materializeLineSpans(text: string, prefix: number, lineCount: number): LineSpans {
  const starts = new Int32Array(lineCount);
  const ends = new Int32Array(lineCount);
  streamMiddleLines(text, prefix, lineCount, (line, start, end) => {
    const index = line - prefix - 1;
    starts[index] = start;
    ends[index] = end;
  });
  return { starts, ends };
}

function recordAllMiddleLines(
  text: string,
  prefix: number,
  lineCount: number,
  accumulator: SideAccumulator,
  reasons: Set<DiffTruncationReason>,
): void {
  streamMiddleLines(text, prefix, lineCount, (line, start, end) => {
    recordRangeFragment(accumulator, line, text, start, end, reasons);
  });
}

/**
 * Exact LCS over line spans. Deterministic tie-breaking: when both skipping a
 * previous line and taking a current line keep the LCS length, the removal is
 * emitted first. Counters and bounded fragments are recorded during the
 * backtracking pass, so no full operation array is materialized.
 */
function recordExactLcs(
  previousText: string,
  previousSpans: LineSpans,
  currentText: string,
  currentSpans: LineSpans,
  prefix: number,
  added: SideAccumulator,
  removed: SideAccumulator,
  reasons: Set<DiffTruncationReason>,
): void {
  const rows = previousSpans.starts.length;
  const columns = currentSpans.starts.length;
  const width = columns + 1;
  const table = new Int32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      if (
        rangesEqual(
          previousText,
          previousSpans.starts[i]!,
          previousSpans.ends[i]!,
          currentText,
          currentSpans.starts[j]!,
          currentSpans.ends[j]!,
        )
      ) {
        table[i * width + j] = table[(i + 1) * width + (j + 1)]! + 1;
      } else {
        const skipPrevious = table[(i + 1) * width + j]!;
        const takeCurrent = table[i * width + j + 1]!;
        table[i * width + j] = skipPrevious >= takeCurrent ? skipPrevious : takeCurrent;
      }
    }
  }

  const recordRemoved = (index: number): void => {
    recordRangeFragment(
      removed,
      prefix + index + 1,
      previousText,
      previousSpans.starts[index]!,
      previousSpans.ends[index]!,
      reasons,
    );
  };
  const recordAdded = (index: number): void => {
    recordRangeFragment(
      added,
      prefix + index + 1,
      currentText,
      currentSpans.starts[index]!,
      currentSpans.ends[index]!,
      reasons,
    );
  };

  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (
      rangesEqual(
        previousText,
        previousSpans.starts[i]!,
        previousSpans.ends[i]!,
        currentText,
        currentSpans.starts[j]!,
        currentSpans.ends[j]!,
      )
    ) {
      i += 1;
      j += 1;
      continue;
    }
    const skipPrevious = table[(i + 1) * width + j]!;
    const takeCurrent = table[i * width + j + 1]!;
    if (skipPrevious >= takeCurrent) {
      recordRemoved(i);
      i += 1;
    } else {
      recordAdded(j);
      j += 1;
    }
  }
  while (i < rows) {
    recordRemoved(i);
    i += 1;
  }
  while (j < columns) {
    recordAdded(j);
    j += 1;
  }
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

  const previousChars = countCodePoints(previousNormalizedText);
  const currentChars = countCodePoints(currentNormalizedText);
  const previousLines = countLines(previousNormalizedText);
  const currentLines = countLines(currentNormalizedText);

  let prefix = 0;
  {
    const previousCursor = createForwardLineCursor(previousNormalizedText);
    const currentCursor = createForwardLineCursor(currentNormalizedText);
    while (prefix < previousLines && prefix < currentLines) {
      if (!previousCursor.advance() || !currentCursor.advance()) {
        break;
      }
      if (
        !rangesEqual(
          previousNormalizedText,
          previousCursor.start,
          previousCursor.end,
          currentNormalizedText,
          currentCursor.start,
          currentCursor.end,
        )
      ) {
        break;
      }
      prefix += 1;
    }
  }

  let suffix = 0;
  {
    const previousCursor = createBackwardLineCursor(previousNormalizedText);
    const currentCursor = createBackwardLineCursor(currentNormalizedText);
    while (suffix < previousLines - prefix && suffix < currentLines - prefix) {
      if (!previousCursor.advance() || !currentCursor.advance()) {
        break;
      }
      if (
        !rangesEqual(
          previousNormalizedText,
          previousCursor.start,
          previousCursor.end,
          currentNormalizedText,
          currentCursor.start,
          currentCursor.end,
        )
      ) {
        break;
      }
      suffix += 1;
    }
  }

  const previousMiddleLines = previousLines - prefix - suffix;
  const currentMiddleLines = currentLines - prefix - suffix;

  const reasons = new Set<DiffTruncationReason>();
  const added = createSideAccumulator();
  const removed = createSideAccumulator();

  if (previousMiddleLines === 0) {
    recordAllMiddleLines(currentNormalizedText, prefix, currentMiddleLines, added, reasons);
  } else if (currentMiddleLines === 0) {
    recordAllMiddleLines(previousNormalizedText, prefix, previousMiddleLines, removed, reasons);
  } else {
    const cells = previousMiddleLines * currentMiddleLines;
    if (cells > MAX_DIFF_LCS_CELLS) {
      reasons.add("max_lcs_cells");
      recordAllMiddleLines(previousNormalizedText, prefix, previousMiddleLines, removed, reasons);
      recordAllMiddleLines(currentNormalizedText, prefix, currentMiddleLines, added, reasons);
    } else if (
      previousMiddleLines > MAX_DIFF_LCS_LINES ||
      currentMiddleLines > MAX_DIFF_LCS_LINES
    ) {
      reasons.add("max_lcs_lines");
      recordAllMiddleLines(previousNormalizedText, prefix, previousMiddleLines, removed, reasons);
      recordAllMiddleLines(currentNormalizedText, prefix, currentMiddleLines, added, reasons);
    } else {
      const previousSpans = materializeLineSpans(
        previousNormalizedText,
        prefix,
        previousMiddleLines,
      );
      const currentSpans = materializeLineSpans(currentNormalizedText, prefix, currentMiddleLines);
      recordExactLcs(
        previousNormalizedText,
        previousSpans,
        currentNormalizedText,
        currentSpans,
        prefix,
        added,
        removed,
        reasons,
      );
    }
  }

  const changeType: SnapshotDiff["changeType"] =
    removed.lines === 0 ? "added" : added.lines === 0 ? "removed" : "modified";

  return {
    status: "changed",
    diff: {
      version: SNAPSHOT_DIFF_VERSION,
      algorithm: SNAPSHOT_DIFF_ALGORITHM,
      changeType,
      summary: {
        previousChars,
        currentChars,
        previousLines,
        currentLines,
        addedLines: added.lines,
        removedLines: removed.lines,
        addedChars: added.chars,
        removedChars: removed.chars,
      },
      added: added.fragments,
      removed: removed.fragments,
      truncated: {
        added: added.truncated,
        removed: removed.truncated,
        reasons: [...reasons].sort(),
      },
    },
  };
}
