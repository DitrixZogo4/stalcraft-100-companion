ALTER TABLE "source_snapshots" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "source_snapshots" WHERE "idempotency_key" IS NULL) THEN
    -- Existing snapshots are append-only (BEFORE UPDATE trigger); the trigger is
    -- disabled only for this deterministic legacy backfill and re-enabled right after.
    ALTER TABLE "source_snapshots" DISABLE TRIGGER "source_snapshots_append_only_trg";
    UPDATE "source_snapshots" SET "idempotency_key" = 'legacy:' || "id"::text WHERE "idempotency_key" IS NULL;
    ALTER TABLE "source_snapshots" ENABLE TRIGGER "source_snapshots_append_only_trg";
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "source_snapshots" ALTER COLUMN "idempotency_key" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "source_snapshots" ADD CONSTRAINT "source_snapshots_idempotency_key_unique" UNIQUE("idempotency_key");
