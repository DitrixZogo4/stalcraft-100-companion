-- A dialogue option can be recommended only when the exact option semantics
-- have a verified claim (official or multi-source) with append-only evidence.
-- New revisions that only mark an unchanged option as recommended are allowed:
-- the claim can reference the preceding immutable revision with identical
-- text/position/next-node/requirement semantics.

CREATE OR REPLACE FUNCTION "enforce_dialogue_recommendation_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_option_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'dialogue_option_revisions' THEN
    IF NEW.is_current = true AND NEW.is_recommended = true THEN
      -- Lock the exact verified supporting claim until this recommendation
      -- commits. A concurrent UPDATE of that claim must then run its own guard
      -- after this insert commits, or win first and make this SELECT return no row.
      PERFORM c.id
        FROM claims c
        JOIN dialogue_option_revisions supporting
          ON supporting.id = c.dialogue_option_revision_id
       WHERE supporting.option_id = NEW.option_id
         AND supporting.text = NEW.text
         AND supporting.position = NEW.position
         AND supporting.next_node_id IS NOT DISTINCT FROM NEW.next_node_id
         AND supporting.requirement IS NOT DISTINCT FROM NEW.requirement
         AND c.value = jsonb_build_object(
           'text', supporting.text,
           'position', supporting.position,
           'nextNodeId', supporting.next_node_id,
           'requirement', supporting.requirement
         )
         AND c.confidence IN ('verified_official', 'verified_multi')
         AND EXISTS (
           SELECT 1
             FROM claim_sources cs
            WHERE cs.claim_id = c.id
         )
       ORDER BY c.id
       LIMIT 1
       FOR UPDATE OF c;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'dialogue option recommendation requires a verified claim with evidence for identical option content'
          USING ERRCODE = 'check_violation',
                CONSTRAINT = 'dialogue_option_recommendation_evidence_trg';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'claims' THEN
    FOR v_option_id IN
      SELECT DISTINCT r.option_id
        FROM dialogue_option_revisions r
       WHERE r.id IN (OLD.dialogue_option_revision_id, NEW.dialogue_option_revision_id)
         AND r.option_id IS NOT NULL
       ORDER BY r.option_id
    LOOP
      IF EXISTS (
        SELECT 1
          FROM dialogue_option_revisions recommended
         WHERE recommended.option_id = v_option_id
           AND recommended.is_current = true
           AND recommended.is_recommended = true
           AND NOT EXISTS (
             SELECT 1
               FROM dialogue_option_revisions supporting
               JOIN claims c ON c.dialogue_option_revision_id = supporting.id
              WHERE supporting.option_id = recommended.option_id
                AND supporting.text = recommended.text
                AND supporting.position = recommended.position
                AND supporting.next_node_id IS NOT DISTINCT FROM recommended.next_node_id
                AND supporting.requirement IS NOT DISTINCT FROM recommended.requirement
                AND c.value = jsonb_build_object(
                  'text', supporting.text,
                  'position', supporting.position,
                  'nextNodeId', supporting.next_node_id,
                  'requirement', supporting.requirement
                )
                AND c.confidence IN ('verified_official', 'verified_multi')
                AND EXISTS (
                  SELECT 1
                    FROM claim_sources cs
                   WHERE cs.claim_id = c.id
                )
           )
      ) THEN
        RAISE EXCEPTION 'claim confidence cannot invalidate the evidence supporting a current dialogue recommendation'
          USING ERRCODE = 'check_violation',
                CONSTRAINT = 'dialogue_option_recommendation_evidence_trg';
      END IF;
    END LOOP;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "dialogue_option_recommendation_evidence_trg"
  BEFORE INSERT OR UPDATE OF option_id, text, position, next_node_id, requirement, is_current, is_recommended
  ON "dialogue_option_revisions"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_dialogue_recommendation_evidence"();
--> statement-breakpoint
CREATE TRIGGER "claims_dialogue_recommendation_evidence_trg"
  AFTER UPDATE OF confidence, dialogue_option_revision_id, value
  ON "claims"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_dialogue_recommendation_evidence"();
