import { createHash } from "node:crypto";
import http from "node:http";
import type { DbClient } from "@stalcraft/db/client";

export interface FixtureRequest {
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
}

export interface FixtureServer {
  readonly url: string;
  readonly requests: FixtureRequest[];
  close(): Promise<void>;
}

export type FixtureHandler = (
  request: http.IncomingMessage,
  response: http.ServerResponse,
  body: Buffer,
) => void;

export async function startFixtureServer(handler: FixtureHandler): Promise<FixtureServer> {
  const requests: FixtureRequest[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({ url: request.url ?? "", headers: request.headers });
      handler(request, response, Buffer.concat(chunks));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("fixture server did not bind to a TCP port");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export interface FakeS3Server {
  endpoint: string;
  readonly bucket: string;
  readonly objects: Map<string, Buffer>;
  readonly putCounts: Map<string, number>;
  readonly listRequests: string[];
  /** PUT attempts to replace an existing object with different bytes. */
  readonly overwriteConflicts: string[];
  failPutStatus: number | null;
  failGetStatus: number | null;
  failListStatus: number | null;
  /** When set, ListObjectsV2 responses are paginated with this page size. */
  listPageSize: number | null;
  clear(): void;
  close(): Promise<void>;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Minimal path-style S3-compatible endpoint for integration tests. It accepts
 * any PUT/GET/ListObjectsV2 with an Authorization header and stores raw bytes
 * by object key. Re-uploading identical bytes is allowed (idempotent rewrite);
 * a PUT that tries to replace an existing key with different bytes is rejected
 * with 409, recorded in `overwriteConflicts` and leaves the stored object
 * untouched.
 */
export async function startFakeS3Server(bucket = "stalcraft-snapshots"): Promise<FakeS3Server> {
  const objects = new Map<string, Buffer>();
  const putCounts = new Map<string, number>();
  const listRequests: string[] = [];
  const overwriteConflicts: string[] = [];
  const state: FakeS3Server = {
    endpoint: "",
    bucket,
    objects,
    putCounts,
    listRequests,
    overwriteConflicts,
    failPutStatus: null,
    failGetStatus: null,
    failListStatus: null,
    listPageSize: null,
    clear: () => {
      objects.clear();
      putCounts.clear();
      listRequests.length = 0;
      overwriteConflicts.length = 0;
      state.failPutStatus = null;
      state.failGetStatus = null;
      state.failListStatus = null;
      state.listPageSize = null;
    },
    close: async () => {},
  };
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const rawPath = request.url ?? "/";
      const queryIndex = rawPath.indexOf("?");
      const path = queryIndex === -1 ? rawPath : rawPath.slice(0, queryIndex);
      const query = new URLSearchParams(queryIndex === -1 ? "" : rawPath.slice(queryIndex + 1));
      const body = Buffer.concat(chunks);
      if (!request.headers.authorization?.startsWith("AWS4-HMAC-SHA256 ")) {
        response.writeHead(403);
        response.end("missing signature");
        return;
      }
      const bucketPrefix = `/${bucket}`;
      const isBucketRoot = path === bucketPrefix || path === `${bucketPrefix}/`;
      if (isBucketRoot) {
        if (request.method !== "GET" || query.get("list-type") !== "2") {
          response.writeHead(400);
          response.end("unsupported bucket-level request");
          return;
        }
        if (state.failListStatus !== null) {
          response.writeHead(state.failListStatus);
          response.end("forced S3 list failure");
          return;
        }
        listRequests.push(rawPath);
        const prefix = query.get("prefix") ?? "";
        const token = query.get("continuation-token");
        const allKeys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
        const start = token ? Number.parseInt(token, 10) : 0;
        const pageSize = state.listPageSize ?? allKeys.length;
        const page = allKeys.slice(start, start + pageSize);
        const next = start + page.length;
        const isTruncated = next < allKeys.length;
        const contents = page
          .map((key) => {
            const bytes = objects.get(key) ?? Buffer.alloc(0);
            const etag = createHash("md5").update(bytes).digest("hex");
            return `<Contents><Key>${xmlEscape(key)}</Key><Size>${bytes.byteLength}</Size><ETag>"${etag}"</ETag></Contents>`;
          })
          .join("");
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${xmlEscape(bucket)}</Name><Prefix>${xmlEscape(prefix)}</Prefix><IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>${isTruncated ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}${contents}</ListBucketResult>`;
        response.writeHead(200, { "content-type": "application/xml" });
        response.end(xml);
        return;
      }
      const prefix = `/${bucket}/`;
      let key: string | null = null;
      if (path.startsWith(prefix)) {
        try {
          key = path
            .slice(prefix.length)
            .split("/")
            .map((segment) => decodeURIComponent(segment))
            .join("/");
        } catch {
          key = null;
        }
      }
      if (key === null) {
        response.writeHead(404);
        response.end("no such bucket");
        return;
      }
      if (request.method === "PUT") {
        if (state.failPutStatus !== null) {
          response.writeHead(state.failPutStatus);
          response.end("forced S3 failure");
          return;
        }
        const existing = objects.get(key);
        if (existing && !existing.equals(body)) {
          overwriteConflicts.push(key);
          response.writeHead(409);
          response.end("object already exists with different bytes");
          return;
        }
        objects.set(key, body);
        putCounts.set(key, (putCounts.get(key) ?? 0) + 1);
        response.writeHead(200);
        response.end();
        return;
      }
      if (request.method === "GET") {
        if (state.failGetStatus !== null) {
          response.writeHead(state.failGetStatus);
          response.end("forced S3 get failure");
          return;
        }
        const stored = objects.get(key);
        if (!stored) {
          response.writeHead(404);
          response.end("not found");
          return;
        }
        response.writeHead(200);
        response.end(stored);
        return;
      }
      response.writeHead(405);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("fake S3 server did not bind to a TCP port");
  }
  state.endpoint = `http://127.0.0.1:${address.port}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  return state;
}

export interface SourceRowIds {
  readonly sourceId: string;
  readonly monitorJobId: string;
}

export async function insertTestSource(
  client: DbClient,
  input: {
    code: string;
    url: string;
    fetchConfig?: Record<string, unknown>;
    isActive?: boolean;
    scheduleCron?: string;
    monitorConfig?: Record<string, unknown>;
    isEnabled?: boolean;
    createMonitorJob?: boolean;
  },
): Promise<SourceRowIds> {
  const source = await client.pool.query<{ id: string }>(
    `insert into sources (code, title, url, source_type, tier, license_note, fetch_config, is_active, created_at, updated_at)
     values ($1, $2, $3, 'other', 3, 'T-701 integration test fixture (not a real source)', $4::jsonb, $5, now(), now())
     returning id`,
    [
      input.code,
      `Test fixture ${input.code}`,
      input.url,
      JSON.stringify(input.fetchConfig ?? {}),
      input.isActive ?? true,
    ],
  );
  const sourceId = source.rows[0]!.id;
  if (input.createMonitorJob === false) {
    return { sourceId, monitorJobId: "" };
  }
  const monitor = await client.pool.query<{ id: string }>(
    `insert into monitor_jobs (source_id, schedule_cron, is_enabled, config, created_at, updated_at)
     values ($1, $2, $3, $4::jsonb, now(), now())
     returning id`,
    [
      sourceId,
      input.scheduleCron ?? "*/5 * * * *",
      input.isEnabled ?? true,
      JSON.stringify(input.monitorConfig ?? {}),
    ],
  );
  return { sourceId, monitorJobId: monitor.rows[0]!.id };
}

export interface JobRunRow {
  id: string;
  job_type: string;
  monitor_job_id: string | null;
  queue_job_id: string | null;
  status: string;
  stats: Record<string, unknown>;
  error: string | null;
  finished_at: Date | null;
}

export async function listJobRuns(client: DbClient, queueJobId?: string): Promise<JobRunRow[]> {
  const result = queueJobId
    ? await client.pool.query<JobRunRow>(
        "select * from job_runs where queue_job_id = $1 order by started_at asc, id asc",
        [queueJobId],
      )
    : await client.pool.query<JobRunRow>("select * from job_runs order by started_at asc, id asc");
  return result.rows;
}

export async function getSnapshotRows(client: DbClient, sourceId: string) {
  const result = await client.pool.query<{
    id: string;
    source_id: string;
    fetched_at: Date;
    url: string;
    http_status: number;
    content_hash: string;
    raw_object_key: string;
    normalized_text: string | null;
    idempotency_key: string;
  }>(
    `select id, source_id, fetched_at, url, http_status, content_hash, raw_object_key,
            normalized_text, idempotency_key
       from source_snapshots
      where source_id = $1
      order by fetched_at asc, id asc`,
    [sourceId],
  );
  return result.rows;
}
