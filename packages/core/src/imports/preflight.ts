/**
 * T-204: read-only database reference checks for the claims importer.
 *
 * Preview must never write to the database, yet it should report the same
 * domain problems `createClaim` would hit (missing source, snapshot of a
 * different source, missing typed subject revision, manual observation rules).
 * This module only runs `SELECT` queries; `createClaim` remains the single
 * write path and re-validates everything transactionally during apply.
 */
import type { DbClient } from "@stalcraft/db/client";
import type { ClaimCreateInput, ClaimSubjectType } from "../claims/types.ts";
import { MANUAL_OWNER_OBSERVATION_CODE, MANUAL_OWNER_OBSERVATION_URL } from "../sources/types.ts";
import type { ClaimImportIssue } from "./types.ts";

/**
 * Minimal query executor accepted by the read-only preflight checks: either
 * the shared pool (Preview) or the dedicated apply connection.
 */
export type ClaimImportQueryExecutor = Pick<DbClient["pool"], "query">;

/**
 * Whitelisted mapping from the 12 typed subject references to their revision
 * tables. Table names are never derived from user input.
 */
export const CLAIM_IMPORT_SUBJECT_TABLES: Readonly<Record<ClaimSubjectType, string>> = {
  quest_revision_id: "quest_revisions",
  quest_step_revision_id: "quest_step_revisions",
  dialogue_option_revision_id: "dialogue_option_revisions",
  choice_consequence_revision_id: "choice_consequence_revisions",
  step_reward_revision_id: "step_reward_revisions",
  quest_edge_revision_id: "quest_edge_revisions",
  step_condition_revision_id: "step_condition_revisions",
  map_marker_revision_id: "map_marker_revisions",
  collectible_revision_id: "collectible_revisions",
  item_revision_id: "item_revisions",
  faction_revision_id: "faction_revisions",
  reward_campaign_revision_id: "reward_campaign_revisions",
};

/**
 * Resolves sources, snapshots and the typed subject revision of one validated
 * record and returns row-level issues with precise field paths. Never mutates
 * data: source activity is not required and inactive sources are never
 * activated (historical evidence stays valid, same rule as `createClaim`).
 */
export async function checkClaimImportRecordReferences(
  executor: ClaimImportQueryExecutor,
  claim: ClaimCreateInput,
): Promise<readonly ClaimImportIssue[]> {
  const issues: ClaimImportIssue[] = [];
  const pool = executor;

  const uniqueSourceIds = [...new Set(claim.evidence.map((item) => item.sourceId))];
  const sourceRows =
    uniqueSourceIds.length === 0
      ? []
      : (
          await pool.query<{ id: string; code: string }>(
            "select id, code from sources where id = any($1::uuid[])",
            [uniqueSourceIds],
          )
        ).rows;
  const sourceMap = new Map(sourceRows.map((row) => [row.id, row]));

  const uniqueSnapshotIds = [
    ...new Set(
      claim.evidence.flatMap((item) => (item.snapshotId === null ? [] : [item.snapshotId])),
    ),
  ];
  const snapshotRows =
    uniqueSnapshotIds.length === 0
      ? []
      : (
          await pool.query<{ id: string; source_id: string }>(
            "select id, source_id from source_snapshots where id = any($1::uuid[])",
            [uniqueSnapshotIds],
          )
        ).rows;
  const snapshotMap = new Map(snapshotRows.map((row) => [row.id, row]));

  claim.evidence.forEach((evidence, index) => {
    const prefix = `evidence[${index}]`;
    const source = sourceMap.get(evidence.sourceId);
    if (!source) {
      issues.push({
        path: `${prefix}.sourceId`,
        code: "source_not_found",
        message: "Source does not exist.",
      });
    } else if (source.code === MANUAL_OWNER_OBSERVATION_CODE) {
      if (evidence.url !== MANUAL_OWNER_OBSERVATION_URL) {
        issues.push({
          path: `${prefix}.url`,
          code: "manual_source_url_mismatch",
          message: `Manual owner observation evidence URL must be exactly ${MANUAL_OWNER_OBSERVATION_URL}.`,
        });
      } else if (!evidence.quote && !evidence.locator) {
        issues.push({
          path: `${prefix}.quote`,
          code: "manual_observation_description_required",
          message: "Manual owner observation evidence requires a non-empty quote or locator.",
        });
      }
    } else if (
      evidence.url === MANUAL_OWNER_OBSERVATION_URL ||
      evidence.url.toLowerCase().startsWith("manual:")
    ) {
      issues.push({
        path: `${prefix}.url`,
        code: "manual_url_requires_manual_source",
        message: "Manual observation URL is only allowed for the manual_owner_observation source.",
      });
    }

    if (evidence.snapshotId !== null) {
      const snapshot = snapshotMap.get(evidence.snapshotId);
      if (!snapshot) {
        issues.push({
          path: `${prefix}.snapshotId`,
          code: "snapshot_not_found",
          message: "Snapshot does not exist.",
        });
      } else if (snapshot.source_id !== evidence.sourceId) {
        issues.push({
          path: `${prefix}.snapshotId`,
          code: "snapshot_source_mismatch",
          message: "Snapshot belongs to a different source.",
        });
      }
    }
  });

  const table = CLAIM_IMPORT_SUBJECT_TABLES[claim.subject.type];
  if (!table) {
    issues.push({
      path: "subject.type",
      code: "invalid_subject_type",
      message: "Unsupported claim subject type.",
    });
    return issues;
  }
  const subjectResult = await pool.query(`select 1 from ${table} where id = $1`, [
    claim.subject.revisionId,
  ]);
  if (subjectResult.rows.length === 0) {
    issues.push({
      path: "subject.revisionId",
      code: "subject_not_found",
      message: "Subject revision does not exist.",
    });
  }
  return issues;
}
