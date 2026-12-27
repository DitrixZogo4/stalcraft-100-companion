DROP TRIGGER IF EXISTS "quest_edges_acyclic_trg" ON "quest_edges";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "prevent_quest_dependency_cycle"();
