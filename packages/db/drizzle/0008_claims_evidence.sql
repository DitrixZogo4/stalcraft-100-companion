CREATE TABLE "claim_history" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"claim_id" uuid NOT NULL,
	"old_value" jsonb,
	"new_value" jsonb,
	"old_confidence" "confidence",
	"new_confidence" "confidence",
	"reason" text,
	"changed_by" uuid,
	"change_event_id" uuid,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "claim_sources" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"claim_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"snapshot_id" uuid,
	"url" text NOT NULL,
	"quote" text,
	"locator" text,
	"seen_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "claims" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"claim_key" text NOT NULL,
	"value" jsonb NOT NULL,
	"confidence" "confidence" DEFAULT 'unconfirmed' NOT NULL,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"game_version_id" uuid,
	"notes" text,
	"quest_revision_id" uuid,
	"quest_step_revision_id" uuid,
	"dialogue_option_revision_id" uuid,
	"choice_consequence_revision_id" uuid,
	"step_reward_revision_id" uuid,
	"quest_edge_revision_id" uuid,
	"step_condition_revision_id" uuid,
	"map_marker_revision_id" uuid,
	"collectible_revision_id" uuid,
	"item_revision_id" uuid,
	"faction_revision_id" uuid,
	"reward_campaign_revision_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "claim_history" ADD CONSTRAINT "claim_history_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claim_history" ADD CONSTRAINT "claim_history_changed_by_accounts_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claim_history" ADD CONSTRAINT "claim_history_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claim_sources" ADD CONSTRAINT "claim_sources_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claim_sources" ADD CONSTRAINT "claim_sources_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claim_sources" ADD CONSTRAINT "claim_sources_snapshot_same_source_fk" FOREIGN KEY ("snapshot_id","source_id") REFERENCES "public"."source_snapshots"("id","source_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_quest_revision_id_quest_revisions_id_fk" FOREIGN KEY ("quest_revision_id") REFERENCES "public"."quest_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_quest_step_revision_id_quest_step_revisions_id_fk" FOREIGN KEY ("quest_step_revision_id") REFERENCES "public"."quest_step_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_dialogue_option_revision_id_dialogue_option_revisions_id_fk" FOREIGN KEY ("dialogue_option_revision_id") REFERENCES "public"."dialogue_option_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_choice_consequence_revision_id_choice_consequence_revisions_id_fk" FOREIGN KEY ("choice_consequence_revision_id") REFERENCES "public"."choice_consequence_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_step_reward_revision_id_step_reward_revisions_id_fk" FOREIGN KEY ("step_reward_revision_id") REFERENCES "public"."step_reward_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_quest_edge_revision_id_quest_edge_revisions_id_fk" FOREIGN KEY ("quest_edge_revision_id") REFERENCES "public"."quest_edge_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_step_condition_revision_id_step_condition_revisions_id_fk" FOREIGN KEY ("step_condition_revision_id") REFERENCES "public"."step_condition_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_map_marker_revision_id_map_marker_revisions_id_fk" FOREIGN KEY ("map_marker_revision_id") REFERENCES "public"."map_marker_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_collectible_revision_id_collectible_revisions_id_fk" FOREIGN KEY ("collectible_revision_id") REFERENCES "public"."collectible_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_item_revision_id_item_revisions_id_fk" FOREIGN KEY ("item_revision_id") REFERENCES "public"."item_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_faction_revision_id_faction_revisions_id_fk" FOREIGN KEY ("faction_revision_id") REFERENCES "public"."faction_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_reward_campaign_revision_id_reward_campaign_revisions_id_fk" FOREIGN KEY ("reward_campaign_revision_id") REFERENCES "public"."reward_campaign_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "claim_history_claim_created_idx" ON "claim_history" USING btree ("claim_id","created_at");
--> statement-breakpoint
CREATE INDEX "claim_sources_claim_source_idx" ON "claim_sources" USING btree ("claim_id","source_id");
--> statement-breakpoint
CREATE INDEX "claims_quest_revision_idx" ON "claims" USING btree ("quest_revision_id");
--> statement-breakpoint
CREATE INDEX "claims_quest_step_revision_idx" ON "claims" USING btree ("quest_step_revision_id");
--> statement-breakpoint
CREATE INDEX "claims_dialogue_option_revision_idx" ON "claims" USING btree ("dialogue_option_revision_id");
--> statement-breakpoint
CREATE INDEX "claims_choice_consequence_revision_idx" ON "claims" USING btree ("choice_consequence_revision_id");
--> statement-breakpoint
CREATE INDEX "claims_step_reward_revision_idx" ON "claims" USING btree ("step_reward_revision_id");
--> statement-breakpoint
CREATE INDEX "claims_quest_edge_revision_idx" ON "claims" USING btree ("quest_edge_revision_id");
--> statement-breakpoint
CREATE INDEX "claims_step_condition_revision_idx" ON "claims" USING btree ("step_condition_revision_id");
--> statement-breakpoint
CREATE INDEX "claims_map_marker_revision_idx" ON "claims" USING btree ("map_marker_revision_id");
--> statement-breakpoint
CREATE INDEX "claims_collectible_revision_idx" ON "claims" USING btree ("collectible_revision_id");
--> statement-breakpoint
CREATE INDEX "claims_item_revision_idx" ON "claims" USING btree ("item_revision_id");
--> statement-breakpoint
CREATE INDEX "claims_faction_revision_idx" ON "claims" USING btree ("faction_revision_id");
--> statement-breakpoint
CREATE INDEX "claims_reward_campaign_revision_idx" ON "claims" USING btree ("reward_campaign_revision_id");
--> statement-breakpoint
CREATE INDEX "claims_confidence_idx" ON "claims" USING btree ("confidence");
