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

export class S3StorageError extends Error {
  readonly status: number | null;
  readonly operation: "put" | "get";

  constructor(operation: "put" | "get", message: string, status: number | null = null) {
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
  const canonicalRequest = [
    input.method,
    input.path,
    "",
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

function buildTarget(config: S3Config, key: string): S3RequestTarget {
  const endpoint = new URL(config.endpoint);
  const encodedKey = encodeKeyPath(key);
  if (config.forcePathStyle) {
    const basePath = endpoint.pathname.replace(/\/$/, "");
    const path = `${basePath}/${encodeURIComponent(config.bucket)}/${encodedKey}`;
    return {
      url: new URL(`${endpoint.protocol}//${endpoint.host}${path}`),
      host: endpoint.host,
      path,
    };
  }
  const host = `${config.bucket}.${endpoint.hostname}${endpoint.port ? `:${endpoint.port}` : ""}`;
  const path = `/${encodedKey}`;
  return { url: new URL(`${endpoint.protocol}//${host}${path}`), host, path };
}

function sendSignedRequest(
  config: S3Config,
  operation: "put" | "get",
  method: "PUT" | "GET",
  key: string,
  body: Buffer,
  contentType: string | null,
): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    let target: S3RequestTarget;
    try {
      target = buildTarget(config, key);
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

/**
 * Creates a snapshot storage backed by an S3-compatible service (MinIO in
 * local/CI environments). A failed upload always throws — callers must never
 * record a successful snapshot when the raw response was not persisted.
 */
export function createS3SnapshotStorage(config: S3Config): SnapshotStorage {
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
  };
}
