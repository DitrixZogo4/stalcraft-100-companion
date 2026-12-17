import { createHash, createHmac } from "node:crypto";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  createS3SnapshotStorage,
  S3StorageError,
  signS3Request,
  type S3Config,
} from "../../src/s3.ts";

interface StoredObject {
  readonly body: Buffer;
  readonly contentType: string | null;
  readonly putCount: number;
}

interface FakeS3 {
  readonly endpoint: string;
  readonly objects: Map<string, StoredObject>;
  readonly requests: Array<{ method: string; path: string; headers: http.IncomingHttpHeaders }>;
  readonly signatureFailures: string[];
  /** PUT attempts to replace an existing object with different bytes. */
  readonly overwriteConflicts: string[];
  close(): Promise<void>;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** Independent SigV4 verifier (does not reuse the production signer). */
function verifySignature(
  request: http.IncomingMessage,
  body: Buffer,
  secretAccessKey: string,
): string | null {
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string") {
    return "missing authorization header";
  }
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
      authorization,
    );
  if (!match) {
    return "malformed authorization header";
  }
  const [, accessKey, dateStamp, region, signedHeaders, signature] = match;
  if (!accessKey || !dateStamp || !region || !signedHeaders || !signature) {
    return "incomplete authorization header";
  }
  const payloadHash = String(request.headers["x-amz-content-sha256"] ?? "");
  if (payloadHash !== sha256Hex(body)) {
    return "payload hash mismatch";
  }
  const amzDate = String(request.headers["x-amz-date"] ?? "");
  if (!amzDate.startsWith(dateStamp)) {
    return "date mismatch";
  }
  const headerNames = signedHeaders.split(";");
  for (const required of ["host", "x-amz-content-sha256", "x-amz-date"]) {
    if (!headerNames.includes(required)) {
      return `missing signed header ${required}`;
    }
  }
  const canonicalHeaders = headerNames
    .map((name) => {
      const value = request.headers[name];
      const normalized = Array.isArray(value) ? value.join(",") : String(value ?? "");
      return `${name}:${normalized.trim()}\n`;
    })
    .join("");
  const canonicalRequest = [
    request.method ?? "GET",
    request.url ?? "/",
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const dateKey = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, "s3");
  const signingKey = hmac(serviceKey, "aws4_request");
  const expected = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return expected === signature ? null : "signature mismatch";
}

async function startFakeS3(options: {
  readonly secretAccessKey: string;
  readonly failWith?: number;
  readonly delayMs?: number;
}): Promise<FakeS3> {
  const objects = new Map<string, StoredObject>();
  const requests: FakeS3["requests"] = [];
  const signatureFailures: string[] = [];
  const overwriteConflicts: string[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const path = request.url ?? "/";
      requests.push({ method: request.method ?? "", path, headers: request.headers });
      const verify = () => {
        const failure = verifySignature(request, body, options.secretAccessKey);
        if (failure) {
          signatureFailures.push(failure);
        }
        return failure;
      };
      const respond = (): void => {
        const failure = verify();
        if (failure) {
          response.writeHead(403, { "content-type": "application/xml" });
          response.end(
            `<Error><Code>SignatureDoesNotMatch</Code><Message>${failure}</Message></Error>`,
          );
          return;
        }
        if (options.failWith) {
          response.writeHead(options.failWith, { "content-type": "application/xml" });
          response.end("<Error><Code>InternalError</Code><Message>boom</Message></Error>");
          return;
        }
        if (request.method === "PUT") {
          const existing = objects.get(path);
          if (existing && !existing.body.equals(body)) {
            // Detect attempts to replace an existing object with different
            // bytes instead of silently overwriting it.
            overwriteConflicts.push(path);
            response.writeHead(409, { "content-type": "application/xml" });
            response.end(
              "<Error><Code>ConditionalRequestConflict</Code><Message>object already exists with different bytes</Message></Error>",
            );
            return;
          }
          objects.set(path, {
            body,
            contentType:
              typeof request.headers["content-type"] === "string"
                ? request.headers["content-type"]
                : null,
            putCount: (existing?.putCount ?? 0) + 1,
          });
          response.writeHead(200);
          response.end();
          return;
        }
        if (request.method === "GET") {
          const stored = objects.get(path);
          if (!stored) {
            response.writeHead(404);
            response.end();
            return;
          }
          response.writeHead(200);
          response.end(stored.body);
          return;
        }
        response.writeHead(405);
        response.end();
      };
      if (options.delayMs) {
        setTimeout(respond, options.delayMs);
      } else {
        respond();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("fake S3 did not bind");
  }
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    objects,
    requests,
    signatureFailures,
    overwriteConflicts,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function configFor(fake: FakeS3, overrides: Partial<S3Config> = {}): S3Config {
  return {
    endpoint: fake.endpoint,
    region: "us-east-1",
    bucket: "stalcraft-snapshots",
    accessKeyId: "test-access-key",
    secretAccessKey: "test-secret-key-do-not-leak",
    forcePathStyle: true,
    timeoutMs: 5_000,
    ...overrides,
  };
}

describe("S3 snapshot storage", () => {
  const servers: FakeS3[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await server.close();
    }
  });

  it("signs requests with SigV4 and uploads/reads raw bytes with path-style addressing", async () => {
    const fake = await startFakeS3({ secretAccessKey: "test-secret-key-do-not-leak" });
    servers.push(fake);
    const storage = createS3SnapshotStorage(configFor(fake));
    const body = Buffer.from("<rss><channel><title>fixture</title></channel></rss>", "utf8");
    const key = "source-snapshots/source-1/abc123.raw";

    await storage.putObject(key, body, "application/rss+xml; charset=utf-8");
    expect(fake.signatureFailures).toEqual([]);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.method).toBe("PUT");
    expect(fake.requests[0]?.path).toBe(`/stalcraft-snapshots/${key}`);
    expect(fake.requests[0]?.headers["x-amz-content-sha256"]).toBe(sha256Hex(body));
    expect(String(fake.requests[0]?.headers.authorization)).toMatch(
      /^AWS4-HMAC-SHA256 Credential=test-access-key\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    const stored = fake.objects.get(`/stalcraft-snapshots/${key}`);
    expect(stored?.body.equals(body)).toBe(true);
    expect(stored?.contentType).toBe("application/rss+xml; charset=utf-8");

    const readBack = await storage.getObject(key);
    expect(readBack.equals(body)).toBe(true);
    expect(fake.signatureFailures).toEqual([]);
    expect(fake.requests[1]?.headers["x-amz-content-sha256"]).toBe(sha256Hex(""));
  });

  it("is idempotent for repeated uploads of one logical poll and keeps the same key", async () => {
    const fake = await startFakeS3({ secretAccessKey: "test-secret-key-do-not-leak" });
    servers.push(fake);
    const storage = createS3SnapshotStorage(configFor(fake));
    const body = Buffer.from("same bytes", "utf8");
    const key = "source-snapshots/source-1/poll-1.raw";

    await storage.putObject(key, body, "text/plain");
    await storage.putObject(key, body, "text/plain");
    expect(fake.objects.size).toBe(1);
    expect(fake.objects.get(`/stalcraft-snapshots/${key}`)?.putCount).toBe(2);
    expect((await storage.getObject(key)).equals(body)).toBe(true);
  });

  it("keeps distinct content-addressed objects independent and rejects overwriting with different bytes", async () => {
    const fake = await startFakeS3({ secretAccessKey: "test-secret-key-do-not-leak" });
    servers.push(fake);
    const storage = createS3SnapshotStorage(configFor(fake));
    const first = Buffer.from("response A", "utf8");
    const second = Buffer.from("response B", "utf8");
    const firstKey = `source-snapshots/source-1/${sha256Hex(first)}.raw`;
    const secondKey = `source-snapshots/source-1/${sha256Hex(second)}.raw`;
    expect(firstKey).not.toBe(secondKey);

    await storage.putObject(firstKey, first, "text/plain");
    await storage.putObject(secondKey, second, "text/plain");
    expect((await storage.getObject(firstKey)).equals(first)).toBe(true);
    expect((await storage.getObject(secondKey)).equals(second)).toBe(true);
    expect(fake.objects.get(`/stalcraft-snapshots/${firstKey}`)?.putCount).toBe(1);
    expect(fake.objects.get(`/stalcraft-snapshots/${secondKey}`)?.putCount).toBe(1);

    // Re-uploading identical bytes to the same key is a safe idempotent rewrite.
    await storage.putObject(firstKey, first, "text/plain");
    expect(fake.objects.get(`/stalcraft-snapshots/${firstKey}`)?.putCount).toBe(2);

    // A late writer putting different bytes under an existing key is rejected
    // and the stored object remains byte-for-byte unchanged.
    const conflict = await storage
      .putObject(firstKey, second, "text/plain")
      .catch((caught: unknown) => caught);
    expect(conflict).toBeInstanceOf(S3StorageError);
    const s3Error = conflict as S3StorageError;
    expect(s3Error.status).toBe(409);
    expect(s3Error.operation).toBe("put");
    expect(s3Error.message).toContain("HTTP 409");
    expect(fake.overwriteConflicts).toEqual([`/stalcraft-snapshots/${firstKey}`]);
    expect(fake.objects.get(`/stalcraft-snapshots/${firstKey}`)?.body.equals(first)).toBe(true);
    expect(fake.objects.get(`/stalcraft-snapshots/${secondKey}`)?.body.equals(second)).toBe(true);
    expect(fake.signatureFailures).toEqual([]);
  });

  it("throws S3StorageError on HTTP failures without leaking credentials", async () => {
    const fake = await startFakeS3({
      secretAccessKey: "test-secret-key-do-not-leak",
      failWith: 500,
    });
    servers.push(fake);
    const storage = createS3SnapshotStorage(configFor(fake));
    const error = await storage
      .putObject("k.raw", Buffer.from("x"), null)
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(S3StorageError);
    const s3Error = error as S3StorageError;
    expect(s3Error.status).toBe(500);
    expect(s3Error.operation).toBe("put");
    expect(s3Error.message).toContain("HTTP 500");
    expect(s3Error.message).not.toContain("test-secret-key-do-not-leak");
    expect(s3Error.message).not.toContain("test-access-key");
  });

  it("throws S3StorageError on network errors and timeouts", async () => {
    const slow = await startFakeS3({
      secretAccessKey: "test-secret-key-do-not-leak",
      delayMs: 300,
    });
    servers.push(slow);
    const timeoutStorage = createS3SnapshotStorage(configFor(slow, { timeoutMs: 50 }));
    const timeoutError = await timeoutStorage
      .putObject("k.raw", Buffer.from("x"), null)
      .catch((caught) => caught);
    expect(timeoutError).toBeInstanceOf(S3StorageError);
    expect((timeoutError as S3StorageError).message).toMatch(/timed out/);
    expect((timeoutError as S3StorageError).message).not.toContain("test-secret-key-do-not-leak");

    const unreachable = createS3SnapshotStorage(
      configFor(slow, { endpoint: "http://127.0.0.1:1" }),
    );
    const networkError = await unreachable.getObject("k.raw").catch((caught) => caught);
    expect(networkError).toBeInstanceOf(S3StorageError);
    expect((networkError as S3StorageError).operation).toBe("get");
    expect((networkError as S3StorageError).message).not.toContain("test-secret-key-do-not-leak");
  });

  it("produces a deterministic signature for a fixed request (known input)", () => {
    const first = signS3Request({
      method: "PUT",
      path: "/bucket/key.txt",
      host: "s3.example.test",
      region: "us-east-1",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      payloadHash: sha256Hex("hello"),
      headers: { "content-type": "text/plain" },
      now: new Date("2026-12-17T12:00:00.000Z"),
    });
    const second = signS3Request({
      method: "PUT",
      path: "/bucket/key.txt",
      host: "s3.example.test",
      region: "us-east-1",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      payloadHash: sha256Hex("hello"),
      headers: { "content-type": "text/plain" },
      now: new Date("2026-12-17T12:00:00.000Z"),
    });
    expect(first.signature).toBe(second.signature);
    expect(first.amzDate).toBe("20261217T120000Z");
    expect(first.headers.authorization).toContain(
      "Credential=AKIDEXAMPLE/20261217/us-east-1/s3/aws4_request",
    );
    expect(first.headers.authorization).toContain(
      "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date",
    );
    expect(first.headers.authorization).not.toContain("wJalrXUtnFEMI");
  });
});
