import type { DbClient, PgPoolClient } from "@stalcraft/db/client";
import { MANUAL_OWNER_OBSERVATION_CODE, MANUAL_OWNER_OBSERVATION_URL } from "../sources/types.ts";
import {
  CLAIM_CONFIDENCES,
  CLAIM_EVIDENCE_MAX_PER_CLAIM,
  CLAIM_SUBJECT_TYPES,
  type ClaimConfidence,
  type ClaimConfidencePolicyResult,
  type ClaimCreateInput,
  type ClaimDetail,
  type ClaimErrorCode,
  type ClaimEvidenceInput,
  type ClaimEvidenceRecord,
  type ClaimEvidenceSourceInfo,
  type ClaimMutationResult,
  type ClaimSubject,
  type ClaimSummary,
  type ClaimsListPage,
  type ClaimsListQuery,
} from "./types.ts";
import {
  checkClaimConfidencePolicy,
  checkClaimCreateConfidence,
  claimSubjectColumn,
} from "./validation.ts";

type TimestampValue = Date | string;

function toIso(value: TimestampValue): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function normalizeConfidence(value: string): ClaimConfidence {
  return (CLAIM_CONFIDENCES as readonly string[]).includes(value)
    ? (value as ClaimConfidence)
    : "unconfirmed";
}

interface ClaimRow {
  readonly id: string;
  readonly claim_key: string;
  readonly value: unknown;
  readonly confidence: string;
  readonly notes: string | null;
  readonly needs_review: boolean;
  readonly quest_revision_id: string | null;
  readonly quest_step_revision_id: string | null;
  readonly dialogue_option_revision_id: string | null;
  readonly choice_consequence_revision_id: string | null;
  readonly step_reward_revision_id: string | null;
  readonly quest_edge_revision_id: string | null;
  readonly step_condition_revision_id: string | null;
  readonly map_marker_revision_id: string | null;
  readonly collectible_revision_id: string | null;
  readonly item_revision_id: string | null;
  readonly faction_revision_id: string | null;
  readonly reward_campaign_revision_id: string | null;
  readonly created_at: TimestampValue;
  readonly updated_at: TimestampValue;
  readonly evidence_count: number;
}

interface EvidenceRow {
  readonly id: string;
  readonly claim_id: string;
  readonly source_id: string;
  readonly snapshot_id: string | null;
  readonly url: string;
  readonly quote: string | null;
  readonly locator: string | null;
  readonly seen_at: TimestampValue;
}

/** Explicit column list: server-only fields (verified_by etc.) are never selected. */
const CLAIM_COLUMNS = `
  c.id,
  c.claim_key,
  c.value,
  c.confidence,
  c.notes,
  c.needs_review,
  c.quest_revision_id,
  c.quest_step_revision_id,
  c.dialogue_option_revision_id,
  c.choice_consequence_revision_id,
  c.step_reward_revision_id,
  c.quest_edge_revision_id,
  c.step_condition_revision_id,
  c.map_marker_revision_id,
  c.collectible_revision_id,
  c.item_revision_id,
  c.faction_revision_id,
  c.reward_campaign_revision_id,
  c.created_at,
  c.updated_at,
  (select count(*)::int from claim_sources cs where cs.claim_id = c.id) as evidence_count
`;

function mapSubject(row: ClaimRow): ClaimSubject {
  for (const type of CLAIM_SUBJECT_TYPES) {
    const column = claimSubjectColumn(type);
    const value = row[column as keyof ClaimRow];
    if (typeof value === "string" && value.length > 0) {
      return { type, revisionId: value };
    }
  }
  throw new Error(`Claim row ${row.id} has no typed subject.`);
}

function mapClaimRow(row: ClaimRow): ClaimSummary {
  return {
    id: row.id,
    claimKey: row.claim_key,
    value: row.value,
    confidence: normalizeConfidence(row.confidence),
    subject: mapSubject(row),
    notes: row.notes,
    needsReview: row.needs_review === true,
    evidenceCount: Number(row.evidence_count ?? 0),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapEvidenceRow(row: EvidenceRow): ClaimEvidenceRecord {
  return {
    id: row.id,
    claimId: row.claim_id,
    sourceId: row.source_id,
    snapshotId: row.snapshot_id,
    url: row.url,
    quote: row.quote,
    locator: row.locator,
    seenAt: toIso(row.seen_at),
  };
}

type ClaimExecutor = Pick<PgPoolClient, "query">;

async function readClaimDetail(
  executor: ClaimExecutor,
  claimId: string,
): Promise<ClaimDetail | null> {
  const claimResult = await executor.query<ClaimRow>(
    `select ${CLAIM_COLUMNS} from claims c where c.id = $1`,
    [claimId],
  );
  const row = claimResult.rows[0];
  if (!row) {
    return null;
  }
  const evidenceResult = await executor.query<EvidenceRow>(
    `select id, claim_id, source_id, snapshot_id, url, quote, locator, seen_at
       from claim_sources
      where claim_id = $1
      order by seen_at asc, id asc`,
    [claimId],
  );
  return {
    ...mapClaimRow(row),
    evidence: evidenceResult.rows.map(mapEvidenceRow),
  };
}

/**
 * Private owner listing of claims with bounded pagination and filters by
 * confidence and typed subject type. Claims are ordered newest first.
 */
export async function listClaims(
  client: DbClient,
  query: ClaimsListQuery,
): Promise<ClaimsListPage> {
  const now = new Date();
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (query.confidence !== "all") {
    params.push(query.confidence);
    conditions.push(`c.confidence = $${params.length}::confidence`);
  }
  if (query.subjectType !== "all") {
    conditions.push(`c.${claimSubjectColumn(query.subjectType)} is not null`);
  }
  const where = conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";

  const countResult = await client.pool.query<{ total: number }>(
    `select count(*)::int as total from claims c ${where}`,
    params,
  );
  const total = Number(countResult.rows[0]?.total ?? 0);

  const limitPlaceholder = `$${params.length + 1}`;
  const offsetPlaceholder = `$${params.length + 2}`;
  const rowsResult = await client.pool.query<ClaimRow>(
    `select ${CLAIM_COLUMNS}
       from claims c
       ${where}
      order by c.created_at desc, c.id desc
      limit ${limitPlaceholder} offset ${offsetPlaceholder}`,
    [...params, query.pageSize, (query.page - 1) * query.pageSize],
  );

  const totalPages = total === 0 ? 0 : Math.ceil(total / query.pageSize);
  return {
    generatedAt: now.toISOString(),
    query,
    total,
    totalPages,
    items: rowsResult.rows.map(mapClaimRow),
  };
}

/** Returns one claim with its typed subject and append-only evidence rows. */
export async function getClaim(client: DbClient, claimId: string): Promise<ClaimDetail | null> {
  return readClaimDetail(client.pool, claimId);
}

interface PreparedEvidenceResult {
  readonly ok: boolean;
  readonly error?: ClaimErrorCode;
  readonly rows: readonly ClaimEvidenceInput[];
  readonly sources: readonly ClaimEvidenceSourceInfo[];
}

/**
 * Resolves evidence sources and snapshots from the database (never trusting
 * client-supplied names/codes) and enforces the manual_owner_observation
 * evidence rules. Source activity is intentionally not required: deactivating
 * a source must not invalidate historical evidence.
 */
async function prepareEvidence(
  executor: ClaimExecutor,
  evidences: readonly ClaimEvidenceInput[],
): Promise<PreparedEvidenceResult> {
  if (evidences.length === 0) {
    return { ok: true, rows: [], sources: [] };
  }

  const uniqueSourceIds = [...new Set(evidences.map((item) => item.sourceId))];
  const sourceResult = await executor.query<{ id: string; code: string; is_active: boolean }>(
    "select id, code, is_active from sources where id = any($1::uuid[])",
    [uniqueSourceIds],
  );
  const sourceMap = new Map(sourceResult.rows.map((row) => [row.id, row]));

  const sources: ClaimEvidenceSourceInfo[] = [];
  for (const evidence of evidences) {
    const source = sourceMap.get(evidence.sourceId);
    if (!source) {
      return { ok: false, error: "source_not_found", rows: [], sources: [] };
    }
    const isManual = source.code === MANUAL_OWNER_OBSERVATION_CODE;
    if (isManual) {
      if (evidence.url !== MANUAL_OWNER_OBSERVATION_URL) {
        return { ok: false, error: "manual_source_url_mismatch", rows: [], sources: [] };
      }
      if (!evidence.quote && !evidence.locator) {
        return {
          ok: false,
          error: "manual_observation_description_required",
          rows: [],
          sources: [],
        };
      }
    } else if (
      evidence.url === MANUAL_OWNER_OBSERVATION_URL ||
      evidence.url.toLowerCase().startsWith("manual:")
    ) {
      return { ok: false, error: "manual_url_requires_manual_source", rows: [], sources: [] };
    }
    sources.push({
      sourceId: source.id,
      sourceCode: source.code,
      isActive: source.is_active,
      isManual,
    });
  }

  const uniqueSnapshotIds = [
    ...new Set(evidences.flatMap((item) => (item.snapshotId === null ? [] : [item.snapshotId]))),
  ];
  if (uniqueSnapshotIds.length > 0) {
    const snapshotResult = await executor.query<{ id: string; source_id: string }>(
      "select id, source_id from source_snapshots where id = any($1::uuid[])",
      [uniqueSnapshotIds],
    );
    const snapshotMap = new Map(snapshotResult.rows.map((row) => [row.id, row]));
    for (const evidence of evidences) {
      if (evidence.snapshotId === null) {
        continue;
      }
      const snapshot = snapshotMap.get(evidence.snapshotId);
      if (!snapshot) {
        return { ok: false, error: "snapshot_not_found", rows: [], sources: [] };
      }
      if (snapshot.source_id !== evidence.sourceId) {
        return { ok: false, error: "snapshot_source_mismatch", rows: [], sources: [] };
      }
    }
  }

  return { ok: true, rows: evidences, sources };
}

interface PgErrorInfo {
  readonly code: string | undefined;
  readonly constraint: string | undefined;
  readonly message: string | undefined;
}

function pgErrorInfo(error: unknown): PgErrorInfo | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const record = error as Record<string, unknown>;
  return {
    code: typeof record.code === "string" ? record.code : undefined,
    constraint: typeof record.constraint === "string" ? record.constraint : undefined,
    message: typeof record.message === "string" ? record.message : undefined,
  };
}

/**
 * Maps PostgreSQL integrity violations (which stay the final protection from
 * migrations 0008/0009) to stable domain error codes instead of leaking raw
 * database errors.
 */
function mapPgError(error: unknown): ClaimErrorCode | null {
  const info = pgErrorInfo(error);
  if (!info) {
    return null;
  }
  if (info.code === "23503") {
    const constraint = info.constraint ?? "";
    if (constraint.includes("claim_sources_snapshot_same_source_fk")) {
      return "snapshot_source_mismatch";
    }
    if (constraint.includes("claim_sources_source_id_sources_id_fk")) {
      return "source_not_found";
    }
    if (constraint.startsWith("claims_") && constraint.includes("_revision_id_")) {
      return "subject_not_found";
    }
    if (constraint.includes("claim_sources_claim_id_claims_id_fk")) {
      return "not_found";
    }
    return null;
  }
  if (info.code === "23514") {
    const message = info.message ?? "";
    if (/requires at least one claim_sources evidence row/i.test(message)) {
      return "confidence_requires_evidence";
    }
    if (/manual_owner_observation cannot have confidence/i.test(message)) {
      return "manual_only_confidence";
    }
    return null;
  }
  return null;
}

const INSERT_EVIDENCE_SQL = `
  insert into claim_sources (claim_id, source_id, snapshot_id, url, quote, locator, seen_at)
  values ($1, $2, $3, $4, $5, $6, $7)
`;

/**
 * Creates a claim and all its evidence atomically in one transaction. The
 * deferred evidence trigger from 0009 is checked at COMMIT, so the claim, its
 * evidence rows and the confidence value are only visible after a successful
 * commit; any failure rolls the whole operation back.
 *
 * T-202 fail-closed policy: only `unconfirmed` claims may be created. Any
 * other confidence value is rejected with `confidence_review_required` before
 * a connection or transaction is opened; confidence assignment is owned by the
 * administrative review process (T-203).
 */
export async function createClaim(
  client: DbClient,
  input: ClaimCreateInput,
): Promise<ClaimMutationResult> {
  const createConfidence = checkClaimCreateConfidence(input.confidence);
  if (!createConfidence.ok) {
    return { ok: false, error: createConfidence.error };
  }
  const conn = await client.pool.connect();
  let committed = false;
  try {
    await conn.query("begin");
    const prepared = await prepareEvidence(conn, input.evidence);
    if (!prepared.ok) {
      await conn.query("rollback");
      return { ok: false, error: prepared.error ?? "source_not_found" };
    }
    const policy: ClaimConfidencePolicyResult = checkClaimConfidencePolicy(
      input.confidence,
      prepared.sources,
    );
    if (!policy.ok) {
      await conn.query("rollback");
      return { ok: false, error: policy.error };
    }

    const column = claimSubjectColumn(input.subject.type);
    const inserted = await conn.query<{ id: string }>(
      `insert into claims (claim_key, value, confidence, notes, ${column}, created_at, updated_at)
       values ($1, $2::jsonb, $3::confidence, $4, $5, now(), now())
       returning id`,
      [
        input.claimKey,
        JSON.stringify(input.value),
        input.confidence,
        input.notes,
        input.subject.revisionId,
      ],
    );
    const claimId = inserted.rows[0]?.id;
    if (!claimId) {
      throw new Error("Claim insert returned no row.");
    }

    const seenFallback = new Date().toISOString();
    for (const evidence of prepared.rows) {
      await conn.query(INSERT_EVIDENCE_SQL, [
        claimId,
        evidence.sourceId,
        evidence.snapshotId,
        evidence.url,
        evidence.quote,
        evidence.locator,
        evidence.seenAt ?? seenFallback,
      ]);
    }

    await conn.query("commit");
    committed = true;

    const claim = await readClaimDetail(conn, claimId);
    if (!claim) {
      throw new Error("Created claim could not be read back.");
    }
    return { ok: true, claim };
  } catch (error) {
    if (!committed) {
      await conn.query("rollback").catch(() => {});
    }
    const mapped = mapPgError(error);
    if (mapped) {
      return { ok: false, error: mapped };
    }
    throw error;
  } finally {
    conn.release();
  }
}

/**
 * Appends one evidence row to an existing claim. `claim_sources` is
 * append-only (0009 trigger); evidence is never updated or deleted. The
 * confidence value of the claim is never promoted automatically: appending
 * evidence keeps the stored confidence unchanged.
 */
export async function addClaimEvidence(
  client: DbClient,
  claimId: string,
  evidence: ClaimEvidenceInput,
): Promise<ClaimMutationResult> {
  const conn = await client.pool.connect();
  let committed = false;
  try {
    await conn.query("begin");
    const claimResult = await conn.query<{ id: string; confidence: string }>(
      "select id, confidence from claims where id = $1 for update",
      [claimId],
    );
    const existingClaim = claimResult.rows[0];
    if (!existingClaim) {
      await conn.query("rollback");
      return { ok: false, error: "not_found" };
    }

    const countResult = await conn.query<{ count: number }>(
      "select count(*)::int as count from claim_sources where claim_id = $1",
      [claimId],
    );
    if (Number(countResult.rows[0]?.count ?? 0) >= CLAIM_EVIDENCE_MAX_PER_CLAIM) {
      await conn.query("rollback");
      return { ok: false, error: "evidence_limit_exceeded" };
    }

    const prepared = await prepareEvidence(conn, [evidence]);
    if (!prepared.ok) {
      await conn.query("rollback");
      return { ok: false, error: prepared.error ?? "source_not_found" };
    }

    const existingSources = await conn.query<{ code: string }>(
      `select s.code
         from claim_sources cs
         join sources s on s.id = cs.source_id
        where cs.claim_id = $1`,
      [claimId],
    );
    const policy = checkClaimConfidencePolicy(normalizeConfidence(existingClaim.confidence), [
      ...existingSources.rows.map((row) => ({
        isManual: row.code === MANUAL_OWNER_OBSERVATION_CODE,
      })),
      ...prepared.sources,
    ]);
    if (!policy.ok) {
      await conn.query("rollback");
      return { ok: false, error: policy.error };
    }

    const row = prepared.rows[0];
    if (!row) {
      throw new Error("Prepared evidence row is missing.");
    }
    await conn.query(INSERT_EVIDENCE_SQL, [
      claimId,
      row.sourceId,
      row.snapshotId,
      row.url,
      row.quote,
      row.locator,
      row.seenAt ?? new Date().toISOString(),
    ]);

    await conn.query("commit");
    committed = true;

    const claim = await readClaimDetail(conn, claimId);
    if (!claim) {
      throw new Error("Updated claim could not be read back.");
    }
    return { ok: true, claim };
  } catch (error) {
    if (!committed) {
      await conn.query("rollback").catch(() => {});
    }
    const mapped = mapPgError(error);
    if (mapped) {
      return { ok: false, error: mapped };
    }
    throw error;
  } finally {
    conn.release();
  }
}
