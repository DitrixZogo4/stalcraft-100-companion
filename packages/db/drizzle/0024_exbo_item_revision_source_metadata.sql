-- Preserve source identity and the complete validated EXBO record on every item revision.
-- All fields are nullable so existing manually curated and historical revisions remain valid.
ALTER TABLE "item_revisions"
  ADD COLUMN "external_id" text,
  ADD COLUMN "realm" text,
  ADD COLUMN "category" text,
  ADD COLUMN "source_path" text,
  ADD COLUMN "upstream_commit_sha" text,
  ADD COLUMN "source_payload" jsonb;
--> statement-breakpoint
ALTER TABLE "item_revisions"
  ADD CONSTRAINT "item_revisions_realm_chk"
  CHECK ("realm" IS NULL OR "realm" IN ('global', 'ru'));
--> statement-breakpoint
ALTER TABLE "item_revisions"
  ADD CONSTRAINT "item_revisions_upstream_commit_sha_chk"
  CHECK ("upstream_commit_sha" IS NULL OR "upstream_commit_sha" ~ '^[a-f0-9]{40}$');
