import type { DbClient, PgPoolClient } from "@stalcraft/db/client";
import { MANUAL_OWNER_OBSERVATION_CODE, MANUAL_OWNER_OBSERVATION_URL } from "../sources/types.ts";
import {
  CLAIM_CONFIDENCES,
  CLAIM_EVIDENCE_MAX_PER_CLAIM,
  CLAIM_POSITIVE_CONFIDENCES,
  CLAIM_REVIEW_ACTION,
  CLAIM_REVIEW_ENTITY_TYPE,
  CLAIM_SUBJECT_TYPES,
  type ClaimConfidence,
  type ClaimConfidencePolicyResult,
  type ClaimCreateInput,
  type ClaimDetail,
  type ClaimErrorCode,
  type ClaimEvidenceInput,
  type ClaimEvidenceRecord,
  type ClaimEvidenceReviewRecord,
  type ClaimEvidenceSnapshotSummary,
  type ClaimEvidenceSourceInfo,
  type ClaimHistoryPage,
  type ClaimHistoryQuery,
  type ClaimHistoryRecord,
  type ClaimMutationResult,
  type ClaimReviewContext,
  type ClaimReviewDetail,
  type ClaimReviewEvidenceInfo,
  type ClaimReviewInput,
  type ClaimReviewResult,
  type ClaimSubject,
  type ClaimSummary,
  type ClaimsListPage,
  type ClaimsListQuery,
} from "./types.ts";
import {
  checkClaimConfidencePolicy,
  checkClaimCreateConfidence,
  checkClaimReviewDecision,
  checkClaimReviewPolicy,
  claimSubjectColumn,
  isValidClaimId,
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
    if (
      constraint.includes("claim_history_changed_by_accounts_id_fk") ||
      constraint.includes("audit_log_actor_account_id_accounts_id_fk") ||
      constraint.includes("claims_verified_by_accounts_id_fk")
    ) {
      return "reviewer_not_found";
    }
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
 * Creates a claim and all its evidence on an already-open transaction owned
 * by the caller (`BEGIN` must have been executed on `conn`; the caller also
 * performs `COMMIT`/`ROLLBACK`). The claim detail is read back **before**
 * returning, while the transaction is still open, so the caller can decide to
 * commit only after a successful readback and the claim id returned is always
 * the id of the row that is about to be committed.
 *
 * Domain failures are returned as `{ ok: false, error }` without throwing;
 * unexpected database/infrastructure errors are thrown to the caller, which
 * must roll back. `createClaim` wraps this helper in its own transaction and
 * `applyClaimsImport` uses it to store the claim and the idempotent import
 * journal row in one transaction.
 */
export async function createClaimInTransaction(
  conn: PgPoolClient,
  input: ClaimCreateInput,
): Promise<ClaimMutationResult> {
  const createConfidence = checkClaimCreateConfidence(input.confidence);
  if (!createConfidence.ok) {
    return { ok: false, error: createConfidence.error };
  }
  const prepared = await prepareEvidence(conn, input.evidence);
  if (!prepared.ok) {
    return { ok: false, error: prepared.error ?? "source_not_found" };
  }
  const policy: ClaimConfidencePolicyResult = checkClaimConfidencePolicy(
    input.confidence,
    prepared.sources,
  );
  if (!policy.ok) {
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

  // Readback happens before COMMIT: if it fails, the caller rolls the whole
  // transaction back and nothing is persisted. After a successful COMMIT no
  // further database call is needed to build the result, so a committed claim
  // can never be reported as failed.
  const claim = await readClaimDetail(conn, claimId);
  if (!claim) {
    throw new Error("Created claim could not be read back.");
  }
  return { ok: true, claim };
}

/**
 * Creates a claim and all its evidence atomically in one transaction. The
 * deferred evidence trigger from 0009 is checked at COMMIT, so the claim, its
 * evidence rows and the confidence value are only visible after a successful
 * commit; any failure rolls the whole operation back. The claim detail is
 * read back inside the open transaction before COMMIT: if the readback fails
 * the transaction is rolled back, and after a successful COMMIT the already
 * read detail is returned without any further database call.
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
    const result = await createClaimInTransaction(conn, input);
    if (!result.ok) {
      await conn.query("rollback");
      return result;
    }
    await conn.query("commit");
    committed = true;
    return result;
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

    // Readback before COMMIT: a failed readback rolls the append back, and
    // after a successful COMMIT no further database call can turn the result
    // into an error.
    const claim = await readClaimDetail(conn, claimId);
    if (!claim) {
      throw new Error("Updated claim could not be read back.");
    }

    await conn.query("commit");
    committed = true;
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

interface LockedClaimRow extends ClaimRow {
  readonly verified_at: TimestampValue | null;
  readonly verified_by: string | null;
  readonly needs_review_reason: string | null;
  readonly needs_review_change_event_id: string | null;
  readonly needs_review_at: TimestampValue | null;
}

interface ReviewEvidenceRow {
  readonly id: string;
  readonly source_id: string;
  readonly source_code: string;
  readonly source_tier: number;
}

interface ClaimHistoryRow {
  readonly id: string;
  readonly claim_id: string;
  readonly old_value: unknown;
  readonly new_value: unknown;
  readonly old_confidence: string | null;
  readonly new_confidence: string | null;
  readonly reason: string | null;
  readonly changed_by: string | null;
  readonly changed_by_display_name: string | null;
  readonly change_event_id: string | null;
  readonly created_at: TimestampValue;
}

function mapHistoryConfidence(value: string | null): ClaimConfidence | null {
  if (value === null) {
    return null;
  }
  return normalizeConfidence(value);
}

function mapHistoryRow(row: ClaimHistoryRow): ClaimHistoryRecord {
  return {
    id: row.id,
    claimId: row.claim_id,
    oldValue: row.old_value,
    newValue: row.new_value,
    oldConfidence: mapHistoryConfidence(row.old_confidence),
    newConfidence: mapHistoryConfidence(row.new_confidence),
    reason: row.reason,
    changedBy: row.changed_by,
    changedByDisplayName: row.changed_by_display_name,
    changeEventId: row.change_event_id,
    createdAt: toIso(row.created_at),
  };
}

const UPDATE_CLAIM_REVIEW_SQL = `
  update claims
     set value = $2::jsonb,
         confidence = $3::confidence,
         verified_at = $4::timestamptz,
         verified_by = $5::uuid,
         needs_review = $6,
         needs_review_reason = $7,
         needs_review_at = $8::timestamptz,
         needs_review_change_event_id = $9::uuid,
         updated_at = $10::timestamptz
   where id = $1
`;

const INSERT_CLAIM_HISTORY_SQL = `
  insert into claim_history
    (claim_id, old_value, new_value, old_confidence, new_confidence, reason, changed_by,
     change_event_id, created_at)
  values ($1, $2::jsonb, $3::jsonb, $4::confidence, $5::confidence, $6, $7, null, $8::timestamptz)
  returning id, created_at
`;

const INSERT_AUDIT_LOG_SQL = `
  insert into audit_log
    (actor_account_id, action, entity_type, entity_id, before, after, request_id, created_at)
  values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8::timestamptz)
`;

/**
 * T-203: transactional administrative review of one claim.
 *
 * The claim row is locked with `SELECT ... FOR UPDATE`, so concurrent reviews
 * are serialized and never overwrite each other silently. Within one
 * transaction the service:
 *   1. loads the claim and its evidence (with source tier/manual flags),
 *   2. checks the SOURCES.md confidence policy on the evidence the reviewer
 *      explicitly referenced (never inferring officiality from tier/URL alone),
 *   3. updates `claims` (value, confidence, verified_at/by, needs_review),
 *   4. appends an immutable `claim_history` row with exact old/new values and
 *      confidences, the mandatory reason and the reviewer from the trusted
 *      session context,
 *   5. appends an `audit_log` row (`action = claim.reviewed`, entity type
 *      `claim`) with safe before/after state and reviewed evidence/source ids,
 *   6. commits only after all three writes succeed; any failure rolls back.
 *
 * `needs_review` is never cleared automatically by a confidence change; it is
 * cleared only when the owner explicitly passes `clearNeedsReview`.
 */
export async function reviewClaim(
  client: DbClient,
  claimId: string,
  input: ClaimReviewInput,
  context: ClaimReviewContext,
): Promise<ClaimReviewResult> {
  if (!isValidClaimId(claimId)) {
    return { ok: false, error: "not_found" };
  }
  if (!isValidClaimId(context.reviewerAccountId)) {
    return { ok: false, error: "reviewer_not_found" };
  }
  // Enforce the decision/confidence invariant before opening any connection,
  // starting a transaction or issuing SQL: the service is its own boundary
  // and must not rely on the HTTP parser.
  const decisionCheck = checkClaimReviewDecision(input.decision, input.confidence);
  if (!decisionCheck.ok) {
    return { ok: false, error: decisionCheck.error };
  }
  const conn = await client.pool.connect();
  let committed = false;
  try {
    await conn.query("begin");

    const actorResult = await conn.query<{ display_name: string }>(
      "select display_name from accounts where id = $1",
      [context.reviewerAccountId],
    );
    const actor = actorResult.rows[0];
    if (!actor) {
      await conn.query("rollback");
      return { ok: false, error: "reviewer_not_found" };
    }

    const claimResult = await conn.query<LockedClaimRow>(
      `select ${CLAIM_COLUMNS},
              c.verified_at,
              c.verified_by,
              c.needs_review_reason,
              c.needs_review_change_event_id,
              c.needs_review_at
         from claims c
        where c.id = $1
        for update`,
      [claimId],
    );
    const locked = claimResult.rows[0];
    if (!locked) {
      await conn.query("rollback");
      return { ok: false, error: "not_found" };
    }

    const evidenceResult = await conn.query<ReviewEvidenceRow>(
      `select cs.id, cs.source_id, s.code as source_code, s.tier as source_tier
         from claim_sources cs
         join sources s on s.id = cs.source_id
        where cs.claim_id = $1
        order by cs.seen_at asc, cs.id asc`,
      [claimId],
    );
    const allEvidence: ClaimReviewEvidenceInfo[] = evidenceResult.rows.map((row) => ({
      id: row.id,
      sourceId: row.source_id,
      sourceTier: Number(row.source_tier),
      isManual: row.source_code === MANUAL_OWNER_OBSERVATION_CODE,
    }));
    const evidenceById = new Map(allEvidence.map((evidence) => [evidence.id, evidence]));

    const referencedEvidence: ClaimReviewEvidenceInfo[] = [];
    for (const evidenceId of input.evidenceIds) {
      const evidence = evidenceById.get(evidenceId);
      if (!evidence) {
        await conn.query("rollback");
        return { ok: false, error: "evidence_not_found" };
      }
      referencedEvidence.push(evidence);
    }

    const policy = checkClaimReviewPolicy(input.confidence, allEvidence, referencedEvidence, {
      criteriaConfirmed: input.criteriaConfirmed,
      independenceConfirmed: input.independenceConfirmed,
      noContradictionConfirmed: input.noContradictionConfirmed,
      gameChangeConfirmed: input.gameChangeConfirmed,
    });
    if (!policy.ok) {
      await conn.query("rollback");
      return { ok: false, error: policy.error };
    }

    const oldConfidence = normalizeConfidence(locked.confidence);
    const newConfidence = input.confidence;
    const oldValue = locked.value;
    const newValue = input.hasValue ? input.value : oldValue;
    const positive = CLAIM_POSITIVE_CONFIDENCES.includes(newConfidence);
    const oldNeedsReview = locked.needs_review === true;
    const newNeedsReview = input.clearNeedsReview ? false : oldNeedsReview;
    const newNeedsReviewReason = input.clearNeedsReview ? null : locked.needs_review_reason;
    const newNeedsReviewChangeEventId = input.clearNeedsReview
      ? null
      : locked.needs_review_change_event_id;
    const newNeedsReviewAt = input.clearNeedsReview
      ? null
      : locked.needs_review_at
        ? toIso(locked.needs_review_at)
        : null;
    const oldVerifiedAt = locked.verified_at ? toIso(locked.verified_at) : null;
    const nowIso = new Date().toISOString();
    const newVerifiedAt = positive ? nowIso : null;
    const newVerifiedBy = positive ? context.reviewerAccountId : null;
    const referencedSourceIds = [...new Set(referencedEvidence.map((item) => item.sourceId))];

    await conn.query(UPDATE_CLAIM_REVIEW_SQL, [
      claimId,
      JSON.stringify(newValue),
      newConfidence,
      newVerifiedAt,
      newVerifiedBy,
      newNeedsReview,
      newNeedsReviewReason,
      newNeedsReviewAt,
      newNeedsReviewChangeEventId,
      nowIso,
    ]);

    const historyInserted = await conn.query<{ id: string; created_at: TimestampValue }>(
      INSERT_CLAIM_HISTORY_SQL,
      [
        claimId,
        JSON.stringify(oldValue),
        JSON.stringify(newValue),
        oldConfidence,
        newConfidence,
        input.reason,
        context.reviewerAccountId,
        nowIso,
      ],
    );
    const historyRow = historyInserted.rows[0];
    if (!historyRow) {
      throw new Error("Claim history insert returned no row.");
    }

    const beforeState = {
      claimKey: locked.claim_key,
      value: oldValue,
      confidence: oldConfidence,
      verifiedAt: oldVerifiedAt,
      verifiedBy: locked.verified_by,
      needsReview: oldNeedsReview,
      needsReviewReason: locked.needs_review_reason,
      needsReviewAt: locked.needs_review_at ? toIso(locked.needs_review_at) : null,
    };
    const afterState = {
      claimKey: locked.claim_key,
      decision: input.decision,
      value: newValue,
      confidence: newConfidence,
      verifiedAt: newVerifiedAt,
      verifiedBy: newVerifiedBy,
      needsReview: newNeedsReview,
      needsReviewReason: newNeedsReviewReason,
      needsReviewAt: newNeedsReviewAt,
      clearNeedsReview: input.clearNeedsReview,
      reviewedEvidenceIds: [...input.evidenceIds],
      reviewedSourceIds: referencedSourceIds,
      confirmations: {
        criteriaConfirmed: input.criteriaConfirmed,
        independenceConfirmed: input.independenceConfirmed,
        noContradictionConfirmed: input.noContradictionConfirmed,
        gameChangeConfirmed: input.gameChangeConfirmed,
      },
      reason: input.reason,
      valueChanged: input.hasValue,
    };
    await conn.query(INSERT_AUDIT_LOG_SQL, [
      context.reviewerAccountId,
      CLAIM_REVIEW_ACTION,
      CLAIM_REVIEW_ENTITY_TYPE,
      claimId,
      JSON.stringify(beforeState),
      JSON.stringify(afterState),
      context.requestId,
      nowIso,
    ]);

    await conn.query("commit");
    committed = true;

    const claim = await getClaimReviewDetail(client, claimId);
    if (!claim) {
      throw new Error("Reviewed claim could not be read back.");
    }
    const history: ClaimHistoryRecord = {
      id: historyRow.id,
      claimId,
      oldValue,
      newValue,
      oldConfidence,
      newConfidence,
      reason: input.reason,
      changedBy: context.reviewerAccountId,
      changedByDisplayName: actor.display_name,
      changeEventId: null,
      createdAt: toIso(historyRow.created_at),
    };
    return { ok: true, claim, history };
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
 * Bounded, newest-first owner history of claim review decisions from
 * `claim_history` joined with the reviewer display name. Returns `null` when
 * the claim does not exist.
 */
export async function listClaimHistory(
  client: DbClient,
  claimId: string,
  query: ClaimHistoryQuery,
): Promise<ClaimHistoryPage | null> {
  if (!isValidClaimId(claimId)) {
    return null;
  }
  const exists = await client.pool.query<{ id: string }>("select id from claims where id = $1", [
    claimId,
  ]);
  if (exists.rows.length === 0) {
    return null;
  }
  const countResult = await client.pool.query<{ total: number }>(
    "select count(*)::int as total from claim_history where claim_id = $1",
    [claimId],
  );
  const total = Number(countResult.rows[0]?.total ?? 0);
  const rowsResult = await client.pool.query<ClaimHistoryRow>(
    `select h.id,
            h.claim_id,
            h.old_value,
            h.new_value,
            h.old_confidence,
            h.new_confidence,
            h.reason,
            h.changed_by,
            a.display_name as changed_by_display_name,
            h.change_event_id,
            h.created_at
       from claim_history h
       left join accounts a on a.id = h.changed_by
      where h.claim_id = $1
      order by h.created_at desc, h.id desc
      limit $2 offset $3`,
    [claimId, query.pageSize, (query.page - 1) * query.pageSize],
  );
  const totalPages = total === 0 ? 0 : Math.ceil(total / query.pageSize);
  return {
    generatedAt: new Date().toISOString(),
    claimId,
    query,
    total,
    totalPages,
    items: rowsResult.rows.map(mapHistoryRow),
  };
}

interface ReviewEvidenceDetailRow extends EvidenceRow {
  readonly source_code: string;
  readonly source_title: string;
  readonly source_tier: number;
  readonly source_is_active: boolean;
  readonly snapshot_ref_id: string | null;
  readonly snapshot_fetched_at: TimestampValue | null;
  readonly snapshot_url: string | null;
  readonly snapshot_http_status: number | null;
  readonly snapshot_content_hash: string | null;
  readonly snapshot_normalized_length: number | null;
}

/**
 * Safe owner review view of one claim: current confidence, `needs_review`
 * metadata and evidence enriched with source title/tier and a snapshot
 * summary. `fetch_config` and `raw_object_key` are never selected.
 */
export async function getClaimReviewDetail(
  client: DbClient,
  claimId: string,
): Promise<ClaimReviewDetail | null> {
  if (!isValidClaimId(claimId)) {
    return null;
  }
  const claimResult = await client.pool.query<LockedClaimRow>(
    `select ${CLAIM_COLUMNS},
            c.verified_at,
            c.verified_by,
            c.needs_review_reason,
            c.needs_review_change_event_id,
            c.needs_review_at
       from claims c
      where c.id = $1`,
    [claimId],
  );
  const row = claimResult.rows[0];
  if (!row) {
    return null;
  }
  const evidenceResult = await client.pool.query<ReviewEvidenceDetailRow>(
    `select cs.id,
            cs.claim_id,
            cs.source_id,
            cs.snapshot_id,
            cs.url,
            cs.quote,
            cs.locator,
            cs.seen_at,
            s.code as source_code,
            s.title as source_title,
            s.tier as source_tier,
            s.is_active as source_is_active,
            ss.id as snapshot_ref_id,
            ss.fetched_at as snapshot_fetched_at,
            ss.url as snapshot_url,
            ss.http_status as snapshot_http_status,
            ss.content_hash as snapshot_content_hash,
            length(ss.normalized_text)::int as snapshot_normalized_length
       from claim_sources cs
       join sources s on s.id = cs.source_id
       left join source_snapshots ss
         on ss.id = cs.snapshot_id and ss.source_id = cs.source_id
      where cs.claim_id = $1
      order by cs.seen_at asc, cs.id asc`,
    [claimId],
  );
  const evidence: ClaimEvidenceReviewRecord[] = evidenceResult.rows.map((evidenceRow) => {
    const snapshot: ClaimEvidenceSnapshotSummary | null =
      evidenceRow.snapshot_ref_id &&
      evidenceRow.snapshot_fetched_at !== null &&
      evidenceRow.snapshot_url !== null &&
      evidenceRow.snapshot_http_status !== null &&
      evidenceRow.snapshot_content_hash !== null
        ? {
            id: evidenceRow.snapshot_ref_id,
            fetchedAt: toIso(evidenceRow.snapshot_fetched_at),
            url: evidenceRow.snapshot_url,
            httpStatus: Number(evidenceRow.snapshot_http_status),
            contentHash: evidenceRow.snapshot_content_hash,
            normalizedTextLength:
              evidenceRow.snapshot_normalized_length === null
                ? null
                : Number(evidenceRow.snapshot_normalized_length),
          }
        : null;
    return {
      ...mapEvidenceRow(evidenceRow),
      sourceCode: evidenceRow.source_code,
      sourceTitle: evidenceRow.source_title,
      sourceTier: Number(evidenceRow.source_tier),
      sourceIsActive: evidenceRow.source_is_active === true,
      sourceIsManual: evidenceRow.source_code === MANUAL_OWNER_OBSERVATION_CODE,
      snapshot,
    };
  });
  return {
    ...mapClaimRow(row),
    verifiedAt: row.verified_at ? toIso(row.verified_at) : null,
    verifiedBy: row.verified_by,
    needsReviewReason: row.needs_review_reason,
    needsReviewAt: row.needs_review_at ? toIso(row.needs_review_at) : null,
    evidence,
  };
}
