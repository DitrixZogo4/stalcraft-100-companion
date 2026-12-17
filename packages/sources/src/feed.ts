import { permanentError } from "./errors.ts";

export interface FeedEntry {
  readonly title: string;
  readonly link: string | null;
  readonly id: string | null;
  readonly publishedAt: string | null;
  readonly summary: string | null;
}

export interface ParsedFeed {
  readonly kind: "rss" | "atom";
  readonly title: string | null;
  readonly entries: readonly FeedEntry[];
}

const MAX_SUMMARY_LENGTH = 500;

function decodeXmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d+);/g, (_match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function cleanText(input: string): string {
  // Protect CDATA sections before tag stripping: their content is literal text
  // and may contain characters like "<test>" that must not be treated as tags.
  const cdataSections: string[] = [];
  const withPlaceholders = input.replace(
    /<!\[CDATA\[([\s\S]*?)\]\]>/g,
    (_match, content: string) => {
      cdataSections.push(content);
      return `\u0000${cdataSections.length - 1}\u0000`;
    },
  );
  const stripped = withPlaceholders
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d+);/g, (_match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\u0000(\d+)\u0000/g, (_match, index: string) => cdataSections[Number(index)] ?? "");
  return stripped.replace(/\s+/g, " ").trim();
}

function truncate(input: string, maxLength: number): string {
  return input.length <= maxLength ? input : `${input.slice(0, maxLength - 1)}…`;
}

function firstTagText(block: string, tagName: string): string | null {
  const pattern = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, "i");
  const match = pattern.exec(block);
  if (!match) {
    return null;
  }
  const text = cleanText(match[1] ?? "");
  return text.length > 0 ? text : null;
}

function atomLink(block: string): string | null {
  const linkTags = block.match(/<link\b[^>]*\/?>/gi) ?? [];
  let fallback: string | null = null;
  for (const tag of linkTags) {
    const hrefMatch = /\bhref\s*=\s*("([^"]*)"|'([^']*)')/i.exec(tag);
    if (!hrefMatch) {
      continue;
    }
    const href = decodeXmlEntities(hrefMatch[2] ?? hrefMatch[3] ?? "").trim();
    if (href.length === 0) {
      continue;
    }
    const relMatch = /\brel\s*=\s*("([^"]*)"|'([^']*)')/i.exec(tag);
    const rel = (relMatch?.[2] ?? relMatch?.[3] ?? "alternate").toLowerCase();
    if (rel === "alternate") {
      return href;
    }
    if (fallback === null) {
      fallback = href;
    }
  }
  return fallback;
}

function splitBlocks(xml: string, tagName: string): string[] {
  const pattern = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, "gi");
  const blocks: string[] = [];
  for (const match of xml.matchAll(pattern)) {
    blocks.push(match[1] ?? "");
  }
  return blocks;
}

/**
 * Minimal, dependency-free RSS 2.0 / Atom parser used by the `feed` adapter.
 * It extracts only structural fields (title, link, id, date, summary); it does
 * not interpret or invent game content. Anything that is not a recognizable
 * RSS/RDF/Atom document raises a permanent `invalid_feed` error.
 */
export function parseFeedXml(xml: string): ParsedFeed {
  const trimmed = xml.trim();
  if (trimmed.length === 0) {
    throw permanentError("invalid_feed", "Feed document is empty.");
  }
  const isAtom = /<feed(?:\s|>)/i.test(trimmed) && !/<rss(?:\s|>)/i.test(trimmed);
  const isRss = /<rss(?:\s|>)/i.test(trimmed) || /<rdf:RDF(?:\s|>)/i.test(trimmed);
  if (!isAtom && !isRss) {
    throw permanentError("invalid_feed", "Document is not a recognized RSS or Atom feed.");
  }

  if (isAtom) {
    const title = firstTagText(trimmed, "title");
    const entries: FeedEntry[] = splitBlocks(trimmed, "entry").map((block) => ({
      title: firstTagText(block, "title") ?? "",
      link: atomLink(block),
      id: firstTagText(block, "id"),
      publishedAt: firstTagText(block, "updated") ?? firstTagText(block, "published"),
      summary: firstTagText(block, "summary") ?? firstTagText(block, "content"),
    }));
    return { kind: "atom", title, entries };
  }

  const title = firstTagText(trimmed, "title");
  const entries: FeedEntry[] = splitBlocks(trimmed, "item").map((block) => ({
    title: firstTagText(block, "title") ?? "",
    link: firstTagText(block, "link"),
    id: firstTagText(block, "guid"),
    publishedAt: firstTagText(block, "pubDate"),
    summary: firstTagText(block, "description"),
  }));
  return { kind: "rss", title, entries };
}

/** Deterministic text representation of a parsed feed, stored as normalized text. */
export function formatNormalizedFeed(feed: ParsedFeed): string {
  const lines: string[] = [
    `feed: ${feed.title ?? ""}`,
    `kind: ${feed.kind}`,
    `entries: ${feed.entries.length}`,
    "",
  ];
  for (const entry of feed.entries) {
    lines.push(`- title: ${entry.title}`);
    lines.push(`  link: ${entry.link ?? ""}`);
    lines.push(`  id: ${entry.id ?? ""}`);
    lines.push(`  published: ${entry.publishedAt ?? ""}`);
    lines.push(`  summary: ${truncate(entry.summary ?? "", MAX_SUMMARY_LENGTH)}`);
  }
  return lines.join("\n").trimEnd();
}
