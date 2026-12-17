import { createHash, createHmac } from "node:crypto";
import http from "node:http";
import https from "node:https";

/**
 * Minimal S3-compatible object storage client (AWS SigV4, path-style or
 * virtual-hosted-style) implemented with Node.js built-ins only.
 *
 * It is used to persist raw source responses (T-701). Errors never include
 * credentials or secret values; messages contain only the operation, the
 * object key, HTTP status or a sanitized transport error code.
 */

export interface S3Config {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly forcePathStyle: boolean;
  readonly timeoutMs: number;
}

export const DEFAULT_S3_TIMEOUT_MS = 15_000;

export interface SnapshotStorage {
  /**
   * Uploads raw bytes under `key`. Callers use content-addressed keys (the
   * SHA-256 of the raw bytes), so re-uploading the same key always carries
   * identical bytes and is an idempotent rewrite; an existing object must
   * never be replaced with different bytes.
   */
  putObject(key: string, body: Buffer, contentType?: string | null): Promise<void>;
  /** Reads an object back (used by verification and tests). */
  getObject(key: string): Promise<Buffer>;
}

export interface S3ObjectInfo {
  readonly key: string;
  readonly sizeBytes: number;
  readonly etag: string;
}

/**
 * Storage interface for T-802 backups: snapshot storage plus object listing
 * (ListObjectsV2) used to build and verify the S3 storage manifest.
 */
export interface BackupStorage extends SnapshotStorage {
  listObjects(prefix?: string): Promise<S3ObjectInfo[]>;
}

export class S3StorageError extends Error {
  readonly status: number | null;
  readonly operation: "put" | "get" | "list";

  constructor(operation: "put" | "get" | "list", message: string, status: number | null = null) {
    super(message);
    this.name = "S3StorageError";
    this.operation = operation;
    this.status = status;
  }
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function encodeKeyPath(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** RFC 3986 encoding required for AWS SigV4 canonical query strings. */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Canonical query string for AWS SigV4: parameters sorted by encoded name and
 * value. The input may contain percent-encoded keys/values (as sent on the
 * wire); they are decoded and re-encoded canonically.
 */
export function canonicalizeQueryString(query: string): string {
  if (query.length === 0) {
    return "";
  }
  const pairs: Array<[string, string]> = [];
  for (const part of query.split("&")) {
    if (part.length === 0) {
      continue;
    }
    const equalsIndex = part.indexOf("=");
    const rawKey = equalsIndex === -1 ? part : part.slice(0, equalsIndex);
    const rawValue = equalsIndex === -1 ? "" : part.slice(equalsIndex + 1);
    const decode = (raw: string): string => {
      try {
        return decodeURIComponent(raw.replace(/\+/g, " "));
      } catch {
        return raw;
      }
    };
    pairs.push([encodeRfc3986(decode(rawKey)), encodeRfc3986(decode(rawValue))]);
  }
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
  return pairs.map(([key, value]) => `${key}=${value}`).join("&");
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString(); // 2026-12-17T10:11:12.000Z
  const dateStamp = iso.slice(0, 10).replace(/-/g, "");
  const timeStamp = iso.slice(11, 19).replace(/:/g, "");
  return { amzDate: `${dateStamp}T${timeStamp}Z`, dateStamp };
}

export interface SignS3RequestInput {
  readonly method: "GET" | "PUT";
  readonly path: string;
  readonly host: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly payloadHash: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly now?: Date;
}

export interface SignedS3Headers {
  readonly headers: Record<string, string>;
  readonly amzDate: string;
  readonly signature: string;
}

/**
 * Computes AWS Signature Version 4 headers for a single S3 request.
 * Exported so the signing algorithm can be verified independently in tests.
 */
export function signS3Request(input: SignS3RequestInput): SignedS3Headers {
  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date());
  const headerEntries: Record<string, string> = {
    host: input.host,
    "x-amz-content-sha256": input.payloadHash,
    "x-amz-date": amzDate,
  };
  for (const [name, value] of Object.entries(input.headers)) {
    headerEntries[name.toLowerCase()] = value.trim();
  }
  const sortedNames = Object.keys(headerEntries).sort();
  const canonicalHeaders = sortedNames.map((name) => `${name}:${headerEntries[name]}\n`).join("");
  const signedHeaders = sortedNames.join(";");
  const queryIndex = input.path.indexOf("?");
  const canonicalUri = queryIndex === -1 ? input.path : input.path.slice(0, queryIndex);
  const canonicalQuery =
    queryIndex === -1 ? "" : canonicalizeQueryString(input.path.slice(queryIndex + 1));
  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    input.payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${input.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const dateKey = hmac(`AWS4${input.secretAccessKey}`, dateStamp);
  const regionKey = hmac(dateKey, input.region);
  const serviceKey = hmac(regionKey, "s3");
  const signingKey = hmac(serviceKey, "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");

  const headers: Record<string, string> = {
    ...headerEntries,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  return { headers, amzDate, signature };
}

interface S3RequestTarget {
  readonly url: URL;
  readonly host: string;
  readonly path: string;
}

function buildTarget(config: S3Config, key: string, query = ""): S3RequestTarget {
  const endpoint = new URL(config.endpoint);
  const encodedKey = encodeKeyPath(key);
  const search = query.length > 0 ? `?${query}` : "";
  if (config.forcePathStyle) {
    const basePath = endpoint.pathname.replace(/\/$/, "");
    const path = `${basePath}/${encodeURIComponent(config.bucket)}${key.length > 0 ? `/${encodedKey}` : ""}`;
    return {
      url: new URL(`${endpoint.protocol}//${endpoint.host}${path}${search}`),
      host: endpoint.host,
      path: `${path}${search}`,
    };
  }
  const host = `${config.bucket}.${endpoint.hostname}${endpoint.port ? `:${endpoint.port}` : ""}`;
  const path = key.length > 0 ? `/${encodedKey}` : "/";
  return {
    url: new URL(`${endpoint.protocol}//${host}${path}${search}`),
    host,
    path: `${path}${search}`,
  };
}

function sendSignedRequest(
  config: S3Config,
  operation: "put" | "get" | "list",
  method: "PUT" | "GET",
  key: string,
  body: Buffer,
  contentType: string | null,
  query = "",
): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    let target: S3RequestTarget;
    try {
      target = buildTarget(config, key, query);
    } catch {
      reject(
        new S3StorageError(operation, `S3 ${operation} failed: invalid endpoint configuration.`),
      );
      return;
    }
    const payloadHash = sha256Hex(body);
    const extraHeaders: Record<string, string> = {};
    if (contentType) {
      extraHeaders["content-type"] = contentType;
    }
    const signed = signS3Request({
      method,
      path: target.path,
      host: target.host,
      region: config.region,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      payloadHash,
      headers: extraHeaders,
    });
    const headers: Record<string, string> = {
      ...signed.headers,
      "content-length": String(body.byteLength),
    };

    const transport = target.url.protocol === "https:" ? https : http;
    let settled = false;
    const finish = (error: unknown, result?: { status: number; body: Buffer }): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (error !== undefined) {
        reject(error);
      } else if (result) {
        resolve(result);
      }
    };

    const request = transport.request(target.url, { method, headers, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer | string) => {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      });
      response.on("end", () => {
        finish(undefined, {
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks),
        });
      });
      response.on("error", () => {
        finish(new S3StorageError(operation, `S3 ${operation} failed while reading the response.`));
      });
    });

    request.setTimeout(config.timeoutMs, () => {
      request.destroy();
      finish(
        new S3StorageError(operation, `S3 ${operation} timed out after ${config.timeoutMs} ms.`),
      );
    });
    request.on("error", (error: NodeJS.ErrnoException) => {
      finish(
        new S3StorageError(
          operation,
          `S3 ${operation} failed due to a network error${error.code ? ` (${error.code})` : ""}.`,
        ),
      );
    });

    if (method === "PUT") {
      request.end(body);
    } else {
      request.end();
    }
  });
}

function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_match, decimal: string) =>
      String.fromCodePoint(Number.parseInt(decimal, 10)),
    )
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractXmlTag(block: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  return match ? unescapeXml(match[1] ?? "") : null;
}

/**
 * Parses a ListObjectsV2 XML response into object metadata. Only the fields
 * needed for backup manifests are extracted (Key, Size, ETag).
 */
export function parseListObjectsV2Xml(xml: string): {
  objects: S3ObjectInfo[];
  isTruncated: boolean;
  nextContinuationToken: string | null;
} {
  const objects: S3ObjectInfo[] = [];
  const contentsPattern = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match: RegExpExecArray | null;
  while ((match = contentsPattern.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const key = extractXmlTag(block, "Key");
    const sizeRaw = extractXmlTag(block, "Size");
    if (key === null || sizeRaw === null) {
      continue;
    }
    const sizeBytes = Number.parseInt(sizeRaw, 10);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      continue;
    }
    const etag = (extractXmlTag(block, "ETag") ?? "").replace(/^"|"$/g, "");
    objects.push({ key, sizeBytes, etag });
  }
  const isTruncated = /<IsTruncated>true<\/IsTruncated>/i.test(xml);
  const nextContinuationToken = isTruncated ? extractXmlTag(xml, "NextContinuationToken") : null;
  return { objects, isTruncated, nextContinuationToken };
}

const MAX_LIST_PAGES = 10_000;

function createS3ObjectStore(config: S3Config): BackupStorage {
  return {
    async putObject(key: string, body: Buffer, contentType: string | null = null): Promise<void> {
      const response = await sendSignedRequest(config, "put", "PUT", key, body, contentType);
      if (response.status < 200 || response.status >= 300) {
        throw new S3StorageError(
          "put",
          `S3 put failed for key "${key}" with HTTP ${response.status}.`,
          response.status,
        );
      }
    },
    async getObject(key: string): Promise<Buffer> {
      const response = await sendSignedRequest(config, "get", "GET", key, Buffer.alloc(0), null);
      if (response.status < 200 || response.status >= 300) {
        throw new S3StorageError(
          "get",
          `S3 get failed for key "${key}" with HTTP ${response.status}.`,
          response.status,
        );
      }
      return response.body;
    },
    async listObjects(prefix = ""): Promise<S3ObjectInfo[]> {
      const objects: S3ObjectInfo[] = [];
      let continuationToken: string | null = null;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const params: Array<[string, string]> = [["list-type", "2"]];
        if (prefix.length > 0) {
          params.push(["prefix", prefix]);
        }
        if (continuationToken) {
          params.push(["continuation-token", continuationToken]);
        }
        const query = params
          .map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`)
          .join("&");
        const response = await sendSignedRequest(
          config,
          "list",
          "GET",
          "",
          Buffer.alloc(0),
          null,
          query,
        );
        if (response.status < 200 || response.status >= 300) {
          throw new S3StorageError(
            "list",
            `S3 list failed with HTTP ${response.status}.`,
            response.status,
          );
        }
        const parsed = parseListObjectsV2Xml(response.body.toString("utf8"));
        objects.push(...parsed.objects);
        if (!parsed.isTruncated) {
          return objects;
        }
        if (!parsed.nextContinuationToken) {
          throw new S3StorageError(
            "list",
            "S3 list response is truncated but has no continuation token.",
          );
        }
        continuationToken = parsed.nextContinuationToken;
      }
      throw new S3StorageError("list", "S3 list exceeded the maximum number of pages.");
    },
  };
}

/**
 * Creates a snapshot storage backed by an S3-compatible service (MinIO in
 * local/CI environments). A failed upload always throws — callers must never
 * record a successful snapshot when the raw response was not persisted.
 */
export function createS3SnapshotStorage(config: S3Config): SnapshotStorage {
  const store = createS3ObjectStore(config);
  return {
    putObject: (key, body, contentType) => store.putObject(key, body, contentType),
    getObject: (key) => store.getObject(key),
  };
}

/** S3 backup storage (T-802): snapshot storage plus ListObjectsV2 for manifests. */
export function createS3BackupStorage(config: S3Config): BackupStorage {
  return createS3ObjectStore(config);
}
