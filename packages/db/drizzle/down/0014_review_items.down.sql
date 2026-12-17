-- Down migration for 0014_review_items.sql
DROP INDEX IF EXISTS "change_events_snapshot_id_uq";
DROP TABLE IF EXISTS "review_items";
DROP TYPE IF EXISTS "review_item_status";
