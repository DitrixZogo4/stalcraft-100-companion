-- Down migration for 0013_source_snapshot_idempotency.sql
ALTER TABLE IF EXISTS "source_snapshots" DROP CONSTRAINT IF EXISTS "source_snapshots_idempotency_key_unique";
ALTER TABLE IF EXISTS "source_snapshots" DROP COLUMN IF EXISTS "idempotency_key";
