-- T-203: append-only audit trail for administrative actions (DATA_MODEL.md
-- `audit_log`). The table was intentionally deferred from earlier stages; this
-- is the minimal forward migration required to record claim review decisions
-- atomically with `claims` and `claim_history`. Existing migrations 0000-0019
-- are not modified.
CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"actor_account_id" uuid,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid,
	"before" jsonb,
	"after" jsonb,
	"request_id" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_account_id_accounts_id_fk" FOREIGN KEY ("actor_account_id") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_entity_created_idx" ON "audit_log" USING btree ("entity_type","entity_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
-- Reuse the generic append-only guard function created by 0009: audit_log rows
-- can only be inserted; UPDATE and DELETE are rejected by the trigger.
CREATE TRIGGER "audit_log_append_only_trg" BEFORE UPDATE OR DELETE ON "audit_log" FOR EACH ROW EXECUTE FUNCTION "prevent_mutation_append_only"();
