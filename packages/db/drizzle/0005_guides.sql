CREATE TABLE "guide_version_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"guide_version_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"item_type" "guide_item_type" NOT NULL,
	"quest_revision_id" uuid,
	"quest_step_revision_id" uuid,
	"dialogue_option_revision_id" uuid,
	"map_marker_revision_id" uuid,
	"collectible_revision_id" uuid,
	"reward_campaign_revision_id" uuid,
	"note" text,
	CONSTRAINT "guide_version_items_version_position_uq" UNIQUE("guide_version_id","position")
);
--> statement-breakpoint
CREATE TABLE "guide_versions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"guide_id" uuid NOT NULL,
	"version_no" integer NOT NULL,
	"game_version_id" uuid,
	"status" "guide_status" NOT NULL,
	"change_summary" text,
	"content_snapshot" jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"published_at" timestamp with time zone,
	"published_by" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "guide_versions_guide_version_uq" UNIQUE("guide_id","version_no")
);
--> statement-breakpoint
CREATE TABLE "guides" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"guide_type" "guide_type" NOT NULL,
	"faction_id" uuid,
	"side_scope" "side_scope" DEFAULT 'any' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "guides_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
ALTER TABLE "guide_version_items" ADD CONSTRAINT "guide_version_items_guide_version_id_guide_versions_id_fk" FOREIGN KEY ("guide_version_id") REFERENCES "public"."guide_versions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "guide_version_items" ADD CONSTRAINT "guide_version_items_quest_revision_id_quest_revisions_id_fk" FOREIGN KEY ("quest_revision_id") REFERENCES "public"."quest_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "guide_version_items" ADD CONSTRAINT "guide_version_items_quest_step_revision_id_quest_step_revisions_id_fk" FOREIGN KEY ("quest_step_revision_id") REFERENCES "public"."quest_step_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "guide_version_items" ADD CONSTRAINT "guide_version_items_dialogue_option_revision_id_dialogue_option_revisions_id_fk" FOREIGN KEY ("dialogue_option_revision_id") REFERENCES "public"."dialogue_option_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "guide_version_items" ADD CONSTRAINT "guide_version_items_map_marker_revision_id_map_marker_revisions_id_fk" FOREIGN KEY ("map_marker_revision_id") REFERENCES "public"."map_marker_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "guide_version_items" ADD CONSTRAINT "guide_version_items_collectible_revision_id_collectible_revisions_id_fk" FOREIGN KEY ("collectible_revision_id") REFERENCES "public"."collectible_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "guide_version_items" ADD CONSTRAINT "guide_version_items_reward_campaign_revision_id_reward_campaign_revisions_id_fk" FOREIGN KEY ("reward_campaign_revision_id") REFERENCES "public"."reward_campaign_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "guide_versions" ADD CONSTRAINT "guide_versions_guide_id_guides_id_fk" FOREIGN KEY ("guide_id") REFERENCES "public"."guides"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "guide_versions" ADD CONSTRAINT "guide_versions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "guide_versions" ADD CONSTRAINT "guide_versions_published_by_accounts_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "guides" ADD CONSTRAINT "guides_faction_id_factions_id_fk" FOREIGN KEY ("faction_id") REFERENCES "public"."factions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "guide_version_items_quest_revision_idx" ON "guide_version_items" USING btree ("quest_revision_id");
--> statement-breakpoint
CREATE INDEX "guide_version_items_quest_step_revision_idx" ON "guide_version_items" USING btree ("quest_step_revision_id");
--> statement-breakpoint
CREATE INDEX "guide_version_items_dialogue_option_revision_idx" ON "guide_version_items" USING btree ("dialogue_option_revision_id");
--> statement-breakpoint
CREATE INDEX "guide_version_items_map_marker_revision_idx" ON "guide_version_items" USING btree ("map_marker_revision_id");
--> statement-breakpoint
CREATE INDEX "guide_version_items_collectible_revision_idx" ON "guide_version_items" USING btree ("collectible_revision_id");
--> statement-breakpoint
CREATE INDEX "guide_version_items_reward_campaign_revision_idx" ON "guide_version_items" USING btree ("reward_campaign_revision_id");
--> statement-breakpoint
CREATE INDEX "guide_versions_guide_version_desc_idx" ON "guide_versions" USING btree ("guide_id","version_no" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX "guide_versions_status_idx" ON "guide_versions" USING btree ("status");
