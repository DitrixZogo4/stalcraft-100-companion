import { describe, expect, it } from "vitest";
import { SourceAdapterError } from "../../src/errors.ts";
import { formatNormalizedFeed, parseFeedXml } from "../../src/feed.ts";
import { normalizeResponseText, sha256Hex } from "../../src/normalize.ts";

const RSS_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Fixture &amp; News</title>
    <link>https://fixture.invalid/</link>
    <item>
      <title><![CDATA[Patch notes <test>]]></title>
      <link>https://fixture.invalid/news/1</link>
      <guid>fixture-1</guid>
      <pubDate>Mon, 01 Jan 2026 10:00:00 GMT</pubDate>
      <description>First &quot;fixture&quot; entry &#8212; test only.</description>
    </item>
    <item>
      <title>Second entry</title>
      <link>https://fixture.invalid/news/2</link>
      <pubDate>Tue, 02 Jan 2026 10:00:00 GMT</pubDate>
      <description>Second fixture entry.</description>
    </item>
  </channel>
</rss>`;

const ATOM_FIXTURE = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Fixture Atom</title>
  <entry>
    <title>Atom entry one</title>
    <link rel="alternate" href="https://fixture.invalid/atom/1"/>
    <id>tag:fixture.invalid,2026:1</id>
    <updated>2026-01-03T12:00:00Z</updated>
    <summary>Fixture summary one.</summary>
  </entry>
</feed>`;

describe("normalizeResponseText", () => {
  it("normalizes BOM, line endings, trailing spaces, control characters and blank lines", () => {
    const raw = Buffer.from("\uFEFF  Hello  \r\n\r\n\r\nWorld\t \r\n\u0000\u0007End", "utf8");
    expect(normalizeResponseText(raw)).toBe("  Hello\n\nWorld\nEnd\n");
  });

  it("returns an empty string for whitespace-only content", () => {
    expect(normalizeResponseText(Buffer.from(" \r\n \n", "utf8"))).toBe("");
  });

  it("replaces invalid UTF-8 sequences instead of throwing", () => {
    const raw = Buffer.from([0x61, 0xff, 0x62]);
    expect(normalizeResponseText(raw)).toBe("a\uFFFDb\n");
  });
});

describe("sha256Hex", () => {
  it("matches known SHA-256 vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("parseFeedXml", () => {
  it("parses RSS 2.0 items including CDATA and entities", () => {
    const feed = parseFeedXml(RSS_FIXTURE);
    expect(feed.kind).toBe("rss");
    expect(feed.title).toBe("Fixture & News");
    expect(feed.entries).toHaveLength(2);
    expect(feed.entries[0]).toEqual({
      title: "Patch notes <test>",
      link: "https://fixture.invalid/news/1",
      id: "fixture-1",
      publishedAt: "Mon, 01 Jan 2026 10:00:00 GMT",
      summary: 'First "fixture" entry — test only.',
    });
    expect(feed.entries[1]?.title).toBe("Second entry");
    expect(feed.entries[1]?.id).toBeNull();
  });

  it("parses Atom entries and alternate links", () => {
    const feed = parseFeedXml(ATOM_FIXTURE);
    expect(feed.kind).toBe("atom");
    expect(feed.title).toBe("Fixture Atom");
    expect(feed.entries).toEqual([
      {
        title: "Atom entry one",
        link: "https://fixture.invalid/atom/1",
        id: "tag:fixture.invalid,2026:1",
        publishedAt: "2026-01-03T12:00:00Z",
        summary: "Fixture summary one.",
      },
    ]);
  });

  it("rejects empty and non-feed documents with a permanent invalid_feed error", () => {
    for (const bad of ["", "   ", "<html><body>not a feed</body></html>", "{}"]) {
      try {
        parseFeedXml(bad);
        throw new Error("expected parseFeedXml to throw");
      } catch (error) {
        expect(error).toBeInstanceOf(SourceAdapterError);
        expect((error as SourceAdapterError).code).toBe("invalid_feed");
        expect((error as SourceAdapterError).transient).toBe(false);
      }
    }
  });

  it("formats deterministic normalized feed text", () => {
    const text = formatNormalizedFeed(parseFeedXml(RSS_FIXTURE));
    expect(text).toBe(
      [
        "feed: Fixture & News",
        "kind: rss",
        "entries: 2",
        "",
        "- title: Patch notes <test>",
        "  link: https://fixture.invalid/news/1",
        "  id: fixture-1",
        "  published: Mon, 01 Jan 2026 10:00:00 GMT",
        '  summary: First "fixture" entry — test only.',
        "- title: Second entry",
        "  link: https://fixture.invalid/news/2",
        "  id: ",
        "  published: Tue, 02 Jan 2026 10:00:00 GMT",
        "  summary: Second fixture entry.",
      ].join("\n"),
    );
    expect(formatNormalizedFeed(parseFeedXml(RSS_FIXTURE))).toBe(text);
  });
});
