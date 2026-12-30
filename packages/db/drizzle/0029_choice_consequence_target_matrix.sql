-- T-307: enforce the delegated consequence_type -> direct target matrix.
-- The audit is deliberately fail-closed: this migration never rewrites append-only
-- historical revisions. If legacy rows do not match, the migration stops and
-- reports the per-type counts so they can be reviewed before retrying.
DO $$
DECLARE
  v_invalid_summary text;
BEGIN
  SELECT string_agg(format('%s=%s', consequence_type, invalid_count), ', ' ORDER BY consequence_type)
    INTO v_invalid_summary
    FROM (
      SELECT consequence_type::text AS consequence_type, count(*)::bigint AS invalid_count
        FROM choice_consequence_revisions
       WHERE NOT (
         (
           consequence_type IN ('reward', 'reputation', 'dialogue_change', 'other')
           AND target_quest_revision_id IS NULL
           AND target_step_revision_id IS NULL
           AND target_item_revision_id IS NULL
         )
         OR
         (
           consequence_type IN ('quest_unlock', 'quest_block')
           AND target_quest_revision_id IS NOT NULL
           AND target_step_revision_id IS NULL
           AND target_item_revision_id IS NULL
         )
         OR
         (
           consequence_type = 'item'
           AND target_quest_revision_id IS NULL
           AND target_step_revision_id IS NULL
           AND target_item_revision_id IS NOT NULL
         )
       )
       GROUP BY consequence_type
    ) AS invalid_rows;

  IF v_invalid_summary IS NOT NULL THEN
    RAISE EXCEPTION 'T-307 target matrix migration blocked by existing consequence rows: %', v_invalid_summary
      USING ERRCODE = 'check_violation',
            HINT = 'No data was changed. Review the listed immutable revisions and decide an explicit grandfathering or new-revision strategy before retrying.';
  END IF;
END;
$$;
--> statement-breakpoint
ALTER TABLE "choice_consequence_revisions"
  ADD CONSTRAINT "choice_consequence_revisions_target_matrix_chk"
  CHECK (
    (
      "consequence_type" IN ('reward', 'reputation', 'dialogue_change', 'other')
      AND "target_quest_revision_id" IS NULL
      AND "target_step_revision_id" IS NULL
      AND "target_item_revision_id" IS NULL
    )
    OR
    (
      "consequence_type" IN ('quest_unlock', 'quest_block')
      AND "target_quest_revision_id" IS NOT NULL
      AND "target_step_revision_id" IS NULL
      AND "target_item_revision_id" IS NULL
    )
    OR
    (
      "consequence_type" = 'item'
      AND "target_quest_revision_id" IS NULL
      AND "target_step_revision_id" IS NULL
      AND "target_item_revision_id" IS NOT NULL
    )
  );
