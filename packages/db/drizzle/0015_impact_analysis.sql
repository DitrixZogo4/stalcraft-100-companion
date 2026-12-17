CREATE TYPE "public"."impact_outcome" AS ENUM('needs_review', 'recorded');--> statement-breakpoint
CREATE TYPE "public"."impact_subject_type" AS ENUM('claim', 'guide', 'quest', 'quest_step', 'quest_edge', 'step_condition', 'step_reward', 'dialogue_option', 'choice_consequence', 'map_marker', 'collectible', 'item', 'faction', 'reward_campaign');--> statement-breakpoint
CREATE TYPE "public"."revision_kind" AS ENUM('faction', 'item', 'quest', 'quest_step', 'quest_edge', 'step_condition', 'step_reward', 'dialogue_node', 'dialogue_option', 'choice_consequence', 'map_marker', 'collectible', 'reward_campaign', 'guide_version');--> statement-breakpoint
CREATE TABLE "impact_analyses" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"change_event_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"snapshot_id" uuid NOT NULL,
	"previous_snapshot_id" uuid,
	"analyzed_at" timestamp with time zone NOT NULL,
	"claims_count" integer DEFAULT 0 NOT NULL,
	"entities_count" integer DEFAULT 0 NOT NULL,
	"guides_count" integer DEFAULT 0 NOT NULL,
	"review_items_created" integer DEFAULT 0 NOT NULL,
	"review_items_existing" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "impact_analyses_change_event_uq" UNIQUE("change_event_id")
);
--> statement-breakpoint
CREATE TABLE "impact_item_review_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"impact_item_id" uuid NOT NULL,
	"review_item_id" uuid NOT NULL,
	CONSTRAINT "impact_item_review_items_pair_uq" UNIQUE("impact_item_id","review_item_id")
);
--> statement-breakpoint
CREATE TABLE "impact_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"analysis_id" uuid NOT NULL,
	"change_event_id" uuid NOT NULL,
	"subject_type" "impact_subject_type" NOT NULL,
	"subject_id" uuid NOT NULL,
	"claim_id" uuid,
	"reason" text NOT NULL,
	"result" "impact_outcome" NOT NULL,
	"analyzed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "impact_items_event_subject_uq" UNIQUE("change_event_id","subject_type","subject_id")
);
--> statement-breakpoint
ALTER TABLE "guide_versions" ADD COLUMN "source_id" uuid;--> statement-breakpoint
-- Existing guide versions predate provenance tracking; attribute them to the
-- internal manual observation source (seeded in 0010) so the column can be
-- NOT NULL without rewriting any content_snapshot or content_hash.
UPDATE "guide_versions"
   SET "source_id" = (SELECT "id" FROM "sources" WHERE "code" = 'manual_owner_observation')
 WHERE "source_id" IS NULL;--> statement-breakpoint
ALTER TABLE "guide_versions" ALTER COLUMN "source_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "guide_versions" ADD COLUMN "change_event_id" uuid;--> statement-breakpoint
ALTER TABLE "guide_versions" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "claims" ADD COLUMN "needs_review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "claims" ADD COLUMN "needs_review_reason" text;--> statement-breakpoint
ALTER TABLE "claims" ADD COLUMN "needs_review_change_event_id" uuid;--> statement-breakpoint
ALTER TABLE "claims" ADD COLUMN "needs_review_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "review_items" ADD COLUMN "resolution_revision_type" "revision_kind";--> statement-breakpoint
ALTER TABLE "review_items" ADD COLUMN "resolution_revision_id" uuid;--> statement-breakpoint
ALTER TABLE "impact_analyses" ADD CONSTRAINT "impact_analyses_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impact_analyses" ADD CONSTRAINT "impact_analyses_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impact_analyses" ADD CONSTRAINT "impact_analyses_snapshot_id_source_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."source_snapshots"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impact_analyses" ADD CONSTRAINT "impact_analyses_previous_snapshot_id_source_snapshots_id_fk" FOREIGN KEY ("previous_snapshot_id") REFERENCES "public"."source_snapshots"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impact_item_review_items" ADD CONSTRAINT "impact_item_review_items_impact_item_id_impact_items_id_fk" FOREIGN KEY ("impact_item_id") REFERENCES "public"."impact_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impact_item_review_items" ADD CONSTRAINT "impact_item_review_items_review_item_id_review_items_id_fk" FOREIGN KEY ("review_item_id") REFERENCES "public"."review_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impact_items" ADD CONSTRAINT "impact_items_analysis_id_impact_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."impact_analyses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impact_items" ADD CONSTRAINT "impact_items_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impact_items" ADD CONSTRAINT "impact_items_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "impact_analyses_source_idx" ON "impact_analyses" USING btree ("source_id");--> statement-breakpoint
CREATE INDEX "impact_item_review_items_review_item_idx" ON "impact_item_review_items" USING btree ("review_item_id");--> statement-breakpoint
CREATE INDEX "impact_items_analysis_idx" ON "impact_items" USING btree ("analysis_id");--> statement-breakpoint
CREATE INDEX "impact_items_subject_idx" ON "impact_items" USING btree ("subject_type","subject_id");--> statement-breakpoint
CREATE INDEX "impact_items_claim_idx" ON "impact_items" USING btree ("claim_id");--> statement-breakpoint
ALTER TABLE "guide_versions" ADD CONSTRAINT "guide_versions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guide_versions" ADD CONSTRAINT "guide_versions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guide_versions" ADD CONSTRAINT "guide_versions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_needs_review_change_event_id_change_events_id_fk" FOREIGN KEY ("needs_review_change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "guide_versions_source_idx" ON "guide_versions" USING btree ("source_id");--> statement-breakpoint
CREATE INDEX "claims_needs_review_idx" ON "claims" USING btree ("needs_review");--> statement-breakpoint
CREATE INDEX "claims_needs_review_change_event_idx" ON "claims" USING btree ("needs_review_change_event_id");--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_resolution_revision_chk" CHECK (("review_items"."resolution_revision_type" IS NULL) = ("review_items"."resolution_revision_id" IS NULL));--> statement-breakpoint
CREATE OR REPLACE FUNCTION "enforce_guide_version_immutability"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Any version that was ever published keeps immutable history even after
    -- its status moves to needs_review / outdated / archived.
    IF OLD.published_at IS NOT NULL OR OLD.status = 'published' THEN
      RAISE EXCEPTION 'published guide version cannot be deleted' USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.guide_id IS DISTINCT FROM OLD.guide_id
     OR NEW.version_no IS DISTINCT FROM OLD.version_no
     OR NEW.game_version_id IS DISTINCT FROM OLD.game_version_id
     OR NEW.content_snapshot IS DISTINCT FROM OLD.content_snapshot
     OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
     OR NEW.published_at IS DISTINCT FROM OLD.published_at
     OR NEW.published_by IS DISTINCT FROM OLD.published_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.source_id IS DISTINCT FROM OLD.source_id
     OR NEW.change_event_id IS DISTINCT FROM OLD.change_event_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'guide version content and identity are immutable' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status = 'published' THEN
    IF NEW.status NOT IN ('needs_review', 'outdated', 'archived') THEN
      RAISE EXCEPTION 'published guide version status can only change to needs_review, outdated or archived' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;