-- Serialize dependency graph writes and reject cycles across active prerequisite/unlocks edges.
-- API checks provide a stable domain error; this trigger protects direct SQL and concurrent writers.
CREATE OR REPLACE FUNCTION "prevent_quest_dependency_cycle"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.archived_at IS NOT NULL OR NEW.relation NOT IN ('prerequisite', 'unlocks') THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('stalcraft.quest_dependency_graph'), 0);

  IF EXISTS (
    WITH RECURSIVE reachable(quest_id) AS (
      SELECT NEW.to_quest_id
      UNION
      SELECT qe.to_quest_id
        FROM quest_edges qe
        JOIN reachable r ON qe.from_quest_id = r.quest_id
       WHERE qe.archived_at IS NULL
         AND qe.relation IN ('prerequisite', 'unlocks')
         AND qe.id <> NEW.id
    )
    SELECT 1
      FROM reachable
     WHERE quest_id = NEW.from_quest_id
  ) THEN
    RAISE EXCEPTION 'active quest dependency cycle is not allowed'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'quest_edges_acyclic_trg';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "quest_edges_acyclic_trg"
  BEFORE INSERT OR UPDATE OF from_quest_id, to_quest_id, relation, archived_at
  ON "quest_edges"
  FOR EACH ROW
  EXECUTE FUNCTION "prevent_quest_dependency_cycle"();
