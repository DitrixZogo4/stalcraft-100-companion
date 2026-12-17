CREATE TYPE "public"."review_item_status" AS ENUM('open', 'in_progress', 'resolved', 'rejected');--> statement-breakpoint
CREATE TABLE "review_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"change_event_id" uuid,
	"reason" text NOT NULL,
	"status" "review_item_status" DEFAULT 'open' NOT NULL,
	"assigned_to" uuid,
	"resolution_note" text,
	"created_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"claim_id" uuid,
	"quest_id" uuid,
	"quest_step_id" uuid,
	"quest_edge_id" uuid,
	"step_condition_id" uuid,
	"dialogue_option_id" uuid,
	"guide_id" uuid,
	"map_marker_id" uuid,
	"reward_campaign_id" uuid,
	CONSTRAINT "review_items_exactly_one_subject_chk" CHECK (num_nonnulls("review_items"."claim_id", "review_items"."quest_id", "review_items"."quest_step_id", "review_items"."quest_edge_id", "review_items"."step_condition_id", "review_items"."dialogue_option_id", "review_items"."guide_id", "review_items"."map_marker_id", "review_items"."reward_campaign_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_assigned_to_accounts_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_quest_id_quests_id_fk" FOREIGN KEY ("quest_id") REFERENCES "public"."quests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_quest_step_id_quest_steps_id_fk" FOREIGN KEY ("quest_step_id") REFERENCES "public"."quest_steps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_quest_edge_id_quest_edges_id_fk" FOREIGN KEY ("quest_edge_id") REFERENCES "public"."quest_edges"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_step_condition_id_step_conditions_id_fk" FOREIGN KEY ("step_condition_id") REFERENCES "public"."step_conditions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_dialogue_option_id_dialogue_options_id_fk" FOREIGN KEY ("dialogue_option_id") REFERENCES "public"."dialogue_options"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_guide_id_guides_id_fk" FOREIGN KEY ("guide_id") REFERENCES "public"."guides"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_map_marker_id_map_markers_id_fk" FOREIGN KEY ("map_marker_id") REFERENCES "public"."map_markers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_reward_campaign_id_reward_campaigns_id_fk" FOREIGN KEY ("reward_campaign_id") REFERENCES "public"."reward_campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "review_items_change_event_idx" ON "review_items" USING btree ("change_event_id");--> statement-breakpoint
CREATE INDEX "review_items_assigned_to_idx" ON "review_items" USING btree ("assigned_to");--> statement-breakpoint
CREATE INDEX "review_items_status_idx" ON "review_items" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_claim_event_uq" ON "review_items" USING btree ("claim_id","change_event_id") WHERE "review_items"."claim_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_quest_event_uq" ON "review_items" USING btree ("quest_id","change_event_id") WHERE "review_items"."quest_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_quest_step_event_uq" ON "review_items" USING btree ("quest_step_id","change_event_id") WHERE "review_items"."quest_step_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_quest_edge_event_uq" ON "review_items" USING btree ("quest_edge_id","change_event_id") WHERE "review_items"."quest_edge_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_step_condition_event_uq" ON "review_items" USING btree ("step_condition_id","change_event_id") WHERE "review_items"."step_condition_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_dialogue_option_event_uq" ON "review_items" USING btree ("dialogue_option_id","change_event_id") WHERE "review_items"."dialogue_option_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_guide_event_uq" ON "review_items" USING btree ("guide_id","change_event_id") WHERE "review_items"."guide_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_map_marker_event_uq" ON "review_items" USING btree ("map_marker_id","change_event_id") WHERE "review_items"."map_marker_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_reward_campaign_event_uq" ON "review_items" USING btree ("reward_campaign_id","change_event_id") WHERE "review_items"."reward_campaign_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "change_events_snapshot_id_uq" ON "change_events" USING btree ("snapshot_id");