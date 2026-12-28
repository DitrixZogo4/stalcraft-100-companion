DROP TRIGGER IF EXISTS "claims_dialogue_recommendation_evidence_trg" ON "claims";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "dialogue_option_recommendation_evidence_trg" ON "dialogue_option_revisions";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "enforce_dialogue_recommendation_evidence"();
