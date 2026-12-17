import { createHash } from "node:crypto";

/**
 * Normalizes raw response bytes into stable text for storage and change
 * detection (T-702): UTF-8 decoding (BOM stripped, invalid sequences replaced),
 * line endings unified to `\n`, trailing whitespace removed, control characters
 * (except tab/newline) dropped, runs of blank lines collapsed, and exactly one
 * trailing newline when non-empty.
 */
export function normalizeResponseText(raw: Buffer): string {
  let text = raw.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  text = text.replace(/\r\n?/g, "\n");
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const lines = text.split("\n").map((line) => line.replace(/[ \t]+$/g, ""));
  const collapsed: string[] = [];
  let previousBlank = false;
  for (const line of lines) {
    const isBlank = line.length === 0;
    if (isBlank && previousBlank) {
      continue;
    }
    collapsed.push(line);
    previousBlank = isBlank;
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === "") {
    collapsed.pop();
  }
  return collapsed.length === 0 ? "" : `${collapsed.join("\n")}\n`;
}

/** SHA-256 hex digest of UTF-8 text — used as `source_snapshots.content_hash`. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
