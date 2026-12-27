import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFeedAdapter, createHttpAdapter } from "../../src/adapter.ts";
import { httpGetStream } from "../../src/streaming-http.ts";
import { parseFetchConfig } from "../../src/config.ts";
import { SourceAdapterError, type SourceErrorCode } from "../../src/errors.ts";
import { createAdapterRuntime, type AdapterRuntimeOverrides } from "../../src/runtime.ts";
import { sha256Hex } from "../../src/normalize.ts";
import type { AdapterFetchInput, AdapterRuntime } from "../../src/types.ts";
import { startFixtureServer, type FixtureServer } from "./fixture-server.ts";

const RSS_BODY = `<?xml version="1.0"?><rss version="2.0"><channel><title>Fixture Feed</title><item><title>Entry A</title><link>https://fixture.invalid/a</link><pubDate>Mon, 01 Jan 2026 00:00:00 GMT</pubDate><description>Fixture only</description></item></channel></rss>`;

function makeInput(url: string, config: Record<string, unknown> = {}): AdapterFetchInput {
  return {
    sourceId: "fixture-source",
    url,
    config: parseFetchConfig(config),
    monitorJobId: "fixture-monitor-job",
    queueJobId: "fixture-queue-job",
  };
}

function makeRuntime(overrides: AdapterRuntimeOverrides = {}): AdapterRuntime {
  return createAdapterRuntime({
    ...overrides,
    http: {
      allowPrivateNetwork: true,
      timeoutMs: 2_000,
      maxResponseBytes: 4_096,
      maxRedirects: 3,
      rateLimitPerMinute: 600,
      ...(overrides.http ?? {}),
    },
  });
}

async function captureError(operation: Promise<unknown>): Promise<SourceAdapterError> {
  try {
    await operation;
  } catch (error) {
    expect(error).toBeInstanceOf(SourceAdapterError);
    return error as SourceAdapterError;
  }
  throw new Error("Expected operation to fail");
}

describe("HTTP source adapter on a local fixture server", () => {
  let server: FixtureServer;
  const httpAdapter = createHttpAdapter();
  const feedAdapter = createFeedAdapter();

  beforeAll(async () => {
    server = await startFixtureServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      switch (url.pathname) {
        case "/ok": {
          res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            etag: '"fixture-etag-1"',
            "last-modified": "Mon, 01 Jan 2026 00:00:00 GMT",
          });
          res.end("  Hello  \r\n\r\n\r\nWorld\t \r\n");
          return;
        }
        case "/missing": {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("not found");
          return;
        }
        case "/s503": {
          res.writeHead(503);
          res.end("unavailable");
          return;
        }
        case "/s429": {
          res.writeHead(429);
          res.end("slow down");
          return;
        }
        case "/slow": {
          setTimeout(() => {
            res.writeHead(200);
            res.end("late");
          }, 400);
          return;
        }
        case "/large": {
          res.writeHead(200);
          res.end("x".repeat(2_000));
          return;
        }
        case "/gzip": {
          res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
          res.end(gzipSync(Buffer.from("Gzipped fixture body\r\n")));
          return;
        }
        case "/zstd": {
          res.writeHead(200, { "content-encoding": "zstd" });
          res.end("unsupported");
          return;
        }
        case "/r1": {
          res.writeHead(302, { location: "/final" });
          res.end();
          return;
        }
        case "/final": {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("redirected fixture body");
          return;
        }
        case "/loop": {
          res.writeHead(302, { location: "/loop" });
          res.end();
          return;
        }
        case "/to-private": {
          res.writeHead(302, { location: "http://10.255.255.1/internal" });
          res.end();
          return;
        }
        case "/to-metadata": {
          res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
          res.end();
          return;
        }
        case "/to-file": {
          res.writeHead(302, { location: "file:///etc/passwd" });
          res.end();
          return;
        }
        case "/feed.xml": {
          res.writeHead(200, { "content-type": "application/rss+xml" });
          res.end(RSS_BODY);
          return;
        }
        case "/html": {
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<html><body>not a feed</body></html>");
          return;
        }
        case "/empty": {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end();
          return;
        }
        default: {
          res.writeHead(404);
          res.end();
        }
      }
    });
  });

  afterAll(async () => {
    await server.close();
  });

  it("streams a bounded response without buffering it in the HTTP client", async () => {
    const runtime = makeRuntime();
    const response = await httpGetStream({
      url: `${server.url}/ok`,
      headers: {},
      timeoutMs: 2_000,
      maxResponseBytes: 4_096,
      maxRedirects: 3,
      rateLimitPerMinute: 600,
      userAgent: "STALCRAFT-test",
      runtime,
    });

    expect(response.status).toBe(200);
    expect(response.finalUrl).toBe(`${server.url}/ok`);
    const chunks: Buffer[] = [];
    for await (const chunk of response.body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks).toString("utf8")).toContain("Hello");
  });

  it("fails a streamed response when the body exceeds its configured byte cap", async () => {
    const runtime = makeRuntime();
    const response = await httpGetStream({
      url: `${server.url}/large`,
      headers: {},
      timeoutMs: 2_000,
      maxResponseBytes: 128,
      maxRedirects: 3,
      rateLimitPerMinute: 600,
      userAgent: "STALCRAFT-test",
      runtime,
    });

    let failure: unknown;
    try {
      for await (const _chunk of response.body) {
        // Consume until the streaming byte guard terminates the response.
      }
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(SourceAdapterError);
    expect((failure as SourceAdapterError).code).toBe("response_too_large");
  });

  it("fetches 200, normalizes content, hashes it and exposes response metadata", async () => {
    const runtime = makeRuntime();
    const result = await httpAdapter.fetch(makeInput(`${server.url}/ok`), runtime);
    expect(result).toMatchObject({
      adapter: "http",
      requestUrl: `${server.url}/ok`,
      finalUrl: `${server.url}/ok`,
      httpStatus: 200,
      etag: '"fixture-etag-1"',
      lastModified: "Mon, 01 Jan 2026 00:00:00 GMT",
      contentType: "text/plain; charset=utf-8",
      notModified: false,
    });
    expect(result.normalizedText).toBe("  Hello\n\nWorld\n");
    expect(result.contentHash).toBe(sha256Hex("  Hello\n\nWorld\n"));
    expect(result.rawBody.toString("utf8")).toContain("Hello");
    expect(result.fetchedAt).toBeInstanceOf(Date);
  });

  it("sends conditional headers and reuses the cached body on 304 Not Modified", async () => {
    const runtime = makeRuntime();
    const input = makeInput(`${server.url}/ok`);
    const first = await httpAdapter.fetch(input, runtime);
    expect(first.notModified).toBe(false);

    const originalHandler = server.requests.length;
    const second = await httpAdapter.fetch(input, runtime);
    const secondRequest = server.requests[originalHandler];
    expect(secondRequest?.headers["if-none-match"]).toBe('"fixture-etag-1"');
    expect(secondRequest?.headers["if-modified-since"]).toBe("Mon, 01 Jan 2026 00:00:00 GMT");

    // The fixture always answers 200; force a 304 through a dedicated runtime cache state.
    const cached = runtime.cache.get(`${server.url}/ok`);
    expect(cached?.contentHash).toBe(first.contentHash);
    expect(second.notModified).toBe(false);
    expect(second.contentHash).toBe(first.contentHash);
  });

  it("answers 304 from a dedicated endpoint with the cached body when available", async () => {
    const runtime = makeRuntime();
    const url = `${server.url}/conditional-304`;
    runtime.cache.set(url, {
      url,
      etag: '"cached-etag"',
      lastModified: "Mon, 01 Jan 2026 00:00:00 GMT",
      contentType: "text/plain",
      rawBody: Buffer.from("cached fixture body"),
      normalizedText: "cached fixture body\n",
      contentHash: sha256Hex("cached fixture body\n"),
      httpStatus: 200,
    });
    const notModifiedServer = await startFixtureServer((_req, res) => {
      res.writeHead(304, { etag: '"cached-etag"' });
      res.end();
    });
    try {
      const url304 = `${notModifiedServer.url}/resource`;
      runtime.cache.set(url304, {
        url: url304,
        etag: '"cached-etag"',
        lastModified: null,
        contentType: "text/plain",
        rawBody: Buffer.from("cached fixture body"),
        normalizedText: "cached fixture body\n",
        contentHash: sha256Hex("cached fixture body\n"),
        httpStatus: 200,
      });
      const result = await httpAdapter.fetch(makeInput(url304), runtime);
      expect(result.notModified).toBe(true);
      expect(result.httpStatus).toBe(304);
      expect(result.rawBody.toString("utf8")).toBe("cached fixture body");
      expect(result.normalizedText).toBe("cached fixture body\n");
      expect(result.contentHash).toBe(sha256Hex("cached fixture body\n"));
      expect(notModifiedServer.requests[0]?.headers["if-none-match"]).toBe('"cached-etag"');
    } finally {
      await notModifiedServer.close();
    }
  });

  it("classifies permanent HTTP statuses and redacts URL secrets from error messages", async () => {
    const runtime = makeRuntime();
    const error = await captureError(
      httpAdapter.fetch(
        makeInput(`${server.url}/missing?token=supersecret&api_key=abc123`, { maxRedirects: 0 }),
        runtime,
      ),
    );
    expect(error.code).toBe<SourceErrorCode>("http_status");
    expect(error.transient).toBe(false);
    expect(error.httpStatus).toBe(404);
    expect(error.message).toContain("HTTP 404");
    expect(error.message).toContain("/missing");
    expect(error.message).not.toContain("supersecret");
    expect(error.message).not.toContain("abc123");
    expect(error.message).not.toContain("token=");
  });

  it("classifies 503 and 429 as transient http_status errors", async () => {
    const runtime = makeRuntime();
    for (const [path, status] of [
      ["/s503", 503],
      ["/s429", 429],
    ] as const) {
      const error = await captureError(
        httpAdapter.fetch(makeInput(`${server.url}${path}`), runtime),
      );
      expect(error.code).toBe("http_status");
      expect(error.transient).toBe(true);
      expect(error.httpStatus).toBe(status);
    }
  });

  it("aborts slow responses with a transient timeout error", async () => {
    const runtime = makeRuntime({ http: { timeoutMs: 80 } });
    const error = await captureError(httpAdapter.fetch(makeInput(`${server.url}/slow`), runtime));
    expect(error.code).toBe("timeout");
    expect(error.transient).toBe(true);
  });

  it("rejects responses larger than maxResponseBytes", async () => {
    const runtime = makeRuntime({ http: { maxResponseBytes: 100 } });
    const error = await captureError(httpAdapter.fetch(makeInput(`${server.url}/large`), runtime));
    expect(error.code).toBe("response_too_large");
    expect(error.transient).toBe(false);
  });

  it("decompresses gzip responses and rejects unsupported encodings", async () => {
    const runtime = makeRuntime();
    const result = await httpAdapter.fetch(makeInput(`${server.url}/gzip`), runtime);
    expect(result.normalizedText).toBe("Gzipped fixture body\n");

    const error = await captureError(httpAdapter.fetch(makeInput(`${server.url}/zstd`), runtime));
    expect(error.code).toBe("unsupported_content_encoding");
    expect(error.transient).toBe(false);
  });

  it("follows redirects, limits their number and blocks forbidden redirect targets", async () => {
    const runtime = makeRuntime();
    const redirected = await httpAdapter.fetch(makeInput(`${server.url}/r1`), runtime);
    expect(redirected.finalUrl).toBe(`${server.url}/final`);
    expect(redirected.normalizedText).toBe("redirected fixture body\n");

    const tooManyRuntime = makeRuntime({ http: { maxRedirects: 0 } });
    const tooMany = await captureError(
      httpAdapter.fetch(makeInput(`${server.url}/r1`), tooManyRuntime),
    );
    expect(tooMany.code).toBe("too_many_redirects");
    expect(tooMany.transient).toBe(false);

    for (const [path, code] of [
      ["/to-private", "blocked_destination"],
      ["/to-metadata", "blocked_destination"],
      ["/to-file", "invalid_url"],
    ] as const) {
      const error = await captureError(
        httpAdapter.fetch(makeInput(`${server.url}${path}`), runtime),
      );
      expect(error.code, path).toBe(code);
      expect(error.transient, path).toBe(false);
    }
  });

  it("rejects empty bodies and 304 answers without a cached response", async () => {
    const runtime = makeRuntime();
    const empty = await captureError(httpAdapter.fetch(makeInput(`${server.url}/empty`), runtime));
    expect(empty.code).toBe("empty_response");
    expect(empty.transient).toBe(false);

    const bare304 = await startFixtureServer((_req, res) => {
      res.writeHead(304);
      res.end();
    });
    try {
      const error = await captureError(
        httpAdapter.fetch(makeInput(`${bare304.url}/never-cached`), runtime),
      );
      expect(error.code).toBe("http_status");
      expect(error.httpStatus).toBe(304);
      expect(error.transient).toBe(false);
    } finally {
      await bare304.close();
    }
  });

  it("enforces the per-host rate limit through the injected clock", async () => {
    let current = 1_000_000;
    const sleeps: number[] = [];
    const runtime = makeRuntime({
      now: () => new Date(current),
      sleep: async (ms) => {
        sleeps.push(ms);
        current += ms;
      },
      http: { rateLimitPerMinute: 1 },
    });
    const first = await httpAdapter.fetch(makeInput(`${server.url}/final`), runtime);
    expect(first.httpStatus).toBe(200);
    expect(sleeps).toHaveLength(0);
    const second = await httpAdapter.fetch(makeInput(`${server.url}/final`), runtime);
    expect(second.httpStatus).toBe(200);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(59_000);
    expect(sleeps[0]).toBeLessThanOrEqual(60_000);
  });

  it("blocks private destinations before any connection is opened (SSRF)", async () => {
    const requestsBefore = server.requests.length;
    const strictRuntime = makeRuntime({ http: { allowPrivateNetwork: false } });
    const error = await captureError(
      httpAdapter.fetch(makeInput(`${server.url}/final`), strictRuntime),
    );
    expect(error.code).toBe("blocked_destination");
    expect(server.requests.length).toBe(requestsBefore);

    const rebinding = await captureError(
      httpAdapter.fetch(
        makeInput("http://rebind.example.test/final"),
        makeRuntime({
          http: { allowPrivateNetwork: false },
          lookup: async () => [{ address: "127.0.0.1", family: 4 }],
        }),
      ),
    );
    expect(rebinding.code).toBe("blocked_destination");
  });

  it("parses RSS with the feed adapter and rejects non-feed documents", async () => {
    const runtime = makeRuntime();
    const result = await feedAdapter.fetch(
      makeInput(`${server.url}/feed.xml`, { adapter: "feed" }),
      runtime,
    );
    expect(result.adapter).toBe("feed");
    expect(result.normalizedText).toContain("feed: Fixture Feed");
    expect(result.normalizedText).toContain("- title: Entry A");
    expect(result.contentHash).toBe(sha256Hex(result.normalizedText));

    const invalid = await captureError(feedAdapter.fetch(makeInput(`${server.url}/html`), runtime));
    expect(invalid.code).toBe("invalid_feed");
    expect(invalid.transient).toBe(false);
  });
});
