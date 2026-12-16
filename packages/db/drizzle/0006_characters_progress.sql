CREATE TABLE "character_choices" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"playthrough_id" uuid NOT NULL,
	"character_id" uuid NOT NULL,
	"dialogue_node_id" uuid NOT NULL,
	"dialogue_node_revision_id" uuid NOT NULL,
	"dialogue_option_id" uuid NOT NULL,
	"dialogue_option_revision_id" uuid NOT NULL,
	"game_version_id" uuid,
	"chosen_at" timestamp with time zone NOT NULL,
	"note" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "character_choices_playthrough_node_uq" UNIQUE("playthrough_id","dialogue_node_id")
);
--> statement-breakpoint
CREATE TABLE "character_collectibles" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"character_id" uuid NOT NULL,
	"collectible_id" uuid NOT NULL,
	"collected_count" integer DEFAULT 0 NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "character_collectibles_character_collectible_uq" UNIQUE("character_id","collectible_id")
);
--> statement-breakpoint
CREATE TABLE "character_factions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"character_id" uuid NOT NULL,
	"faction_id" uuid NOT NULL,
	"selected_at" timestamp with time zone NOT NULL,
	"locked_at" timestamp with time zone,
	"is_current" boolean DEFAULT true NOT NULL,
	"note" text,
	CONSTRAINT "character_factions_character_faction_selected_uq" UNIQUE("character_id","faction_id","selected_at")
);
--> statement-breakpoint
CREATE TABLE "character_markers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"character_id" uuid NOT NULL,
	"marker_id" uuid NOT NULL,
	"found" boolean DEFAULT false NOT NULL,
	"found_at" timestamp with time zone,
	CONSTRAINT "character_markers_character_marker_uq" UNIQUE("character_id","marker_id")
);
--> statement-breakpoint
CREATE TABLE "character_quest_status" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"character_id" uuid NOT NULL,
	"quest_id" uuid NOT NULL,
	"status" "quest_progress_status" DEFAULT 'not_started' NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"note" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "character_quest_status_character_quest_uq" UNIQUE("character_id","quest_id")
);
--> statement-breakpoint
CREATE TABLE "character_step_progress" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"character_id" uuid NOT NULL,
	"step_id" uuid NOT NULL,
	"status" "step_progress_status" DEFAULT 'not_started' NOT NULL,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "character_step_progress_character_step_uq" UNIQUE("character_id","step_id")
);
--> statement-breakpoint
CREATE TABLE "characters" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"account_id" uuid NOT NULL,
	"name" text NOT NULL,
	"side" character_side NOT NULL,
	"notes" text,
	"is_archived" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "checklist_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"checklist_id" uuid NOT NULL,
	"item_type" "checklist_item_type" NOT NULL,
	"quest_id" uuid,
	"step_id" uuid,
	"marker_id" uuid,
	"collectible_id" uuid,
	"campaign_id" uuid,
	"is_done" boolean DEFAULT false NOT NULL,
	"done_at" timestamp with time zone,
	"position" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "checklists" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"character_id" uuid NOT NULL,
	"guide_version_id" uuid,
	"scope" "checklist_scope" NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "playthroughs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"character_id" uuid NOT NULL,
	"guide_version_id" uuid,
	"title" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"is_active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "playthroughs_id_character_uq" UNIQUE("id","character_id")
);
--> statement-breakpoint
ALTER TABLE "character_choices" ADD CONSTRAINT "character_choices_playthrough_id_playthroughs_id_fk" FOREIGN KEY ("playthrough_id") REFERENCES "public"."playthroughs"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_choices" ADD CONSTRAINT "character_choices_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_choices" ADD CONSTRAINT "character_choices_dialogue_node_id_dialogue_nodes_id_fk" FOREIGN KEY ("dialogue_node_id") REFERENCES "public"."dialogue_nodes"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_choices" ADD CONSTRAINT "character_choices_dialogue_node_revision_id_dialogue_node_revisions_id_fk" FOREIGN KEY ("dialogue_node_revision_id") REFERENCES "public"."dialogue_node_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_choices" ADD CONSTRAINT "character_choices_dialogue_option_id_dialogue_options_id_fk" FOREIGN KEY ("dialogue_option_id") REFERENCES "public"."dialogue_options"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_choices" ADD CONSTRAINT "character_choices_dialogue_option_revision_id_dialogue_option_revisions_id_fk" FOREIGN KEY ("dialogue_option_revision_id") REFERENCES "public"."dialogue_option_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_choices" ADD CONSTRAINT "character_choices_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_choices" ADD CONSTRAINT "character_choices_option_node_fk" FOREIGN KEY ("dialogue_option_id","dialogue_node_id") REFERENCES "public"."dialogue_options"("id","node_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_choices" ADD CONSTRAINT "character_choices_option_revision_option_fk" FOREIGN KEY ("dialogue_option_revision_id","dialogue_option_id") REFERENCES "public"."dialogue_option_revisions"("id","option_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_choices" ADD CONSTRAINT "character_choices_node_revision_node_fk" FOREIGN KEY ("dialogue_node_revision_id","dialogue_node_id") REFERENCES "public"."dialogue_node_revisions"("id","node_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_choices" ADD CONSTRAINT "character_choices_playthrough_character_fk" FOREIGN KEY ("playthrough_id","character_id") REFERENCES "public"."playthroughs"("id","character_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_collectibles" ADD CONSTRAINT "character_collectibles_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_collectibles" ADD CONSTRAINT "character_collectibles_collectible_id_collectibles_id_fk" FOREIGN KEY ("collectible_id") REFERENCES "public"."collectibles"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_factions" ADD CONSTRAINT "character_factions_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_factions" ADD CONSTRAINT "character_factions_faction_id_factions_id_fk" FOREIGN KEY ("faction_id") REFERENCES "public"."factions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_markers" ADD CONSTRAINT "character_markers_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_markers" ADD CONSTRAINT "character_markers_marker_id_map_markers_id_fk" FOREIGN KEY ("marker_id") REFERENCES "public"."map_markers"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_quest_status" ADD CONSTRAINT "character_quest_status_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_quest_status" ADD CONSTRAINT "character_quest_status_quest_id_quests_id_fk" FOREIGN KEY ("quest_id") REFERENCES "public"."quests"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_step_progress" ADD CONSTRAINT "character_step_progress_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_step_progress" ADD CONSTRAINT "character_step_progress_step_id_quest_steps_id_fk" FOREIGN KEY ("step_id") REFERENCES "public"."quest_steps"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "characters" ADD CONSTRAINT "characters_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checklist_items" ADD CONSTRAINT "checklist_items_checklist_id_checklists_id_fk" FOREIGN KEY ("checklist_id") REFERENCES "public"."checklists"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checklist_items" ADD CONSTRAINT "checklist_items_quest_id_quests_id_fk" FOREIGN KEY ("quest_id") REFERENCES "public"."quests"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checklist_items" ADD CONSTRAINT "checklist_items_step_id_quest_steps_id_fk" FOREIGN KEY ("step_id") REFERENCES "public"."quest_steps"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checklist_items" ADD CONSTRAINT "checklist_items_marker_id_map_markers_id_fk" FOREIGN KEY ("marker_id") REFERENCES "public"."map_markers"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checklist_items" ADD CONSTRAINT "checklist_items_collectible_id_collectibles_id_fk" FOREIGN KEY ("collectible_id") REFERENCES "public"."collectibles"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checklist_items" ADD CONSTRAINT "checklist_items_campaign_id_reward_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."reward_campaigns"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checklists" ADD CONSTRAINT "checklists_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checklists" ADD CONSTRAINT "checklists_guide_version_id_guide_versions_id_fk" FOREIGN KEY ("guide_version_id") REFERENCES "public"."guide_versions"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "playthroughs" ADD CONSTRAINT "playthroughs_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "playthroughs" ADD CONSTRAINT "playthroughs_guide_version_id_guide_versions_id_fk" FOREIGN KEY ("guide_version_id") REFERENCES "public"."guide_versions"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "character_choices_character_idx" ON "character_choices" USING btree ("character_id");
--> statement-breakpoint
CREATE INDEX "character_choices_node_idx" ON "character_choices" USING btree ("dialogue_node_id");
--> statement-breakpoint
CREATE INDEX "character_choices_node_revision_idx" ON "character_choices" USING btree ("dialogue_node_revision_id");
--> statement-breakpoint
CREATE INDEX "character_choices_option_revision_idx" ON "character_choices" USING btree ("dialogue_option_revision_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "character_factions_current_uq" ON "character_factions" USING btree ("character_id") WHERE "character_factions"."is_current" = true;
--> statement-breakpoint
CREATE INDEX "character_factions_faction_idx" ON "character_factions" USING btree ("faction_id");
--> statement-breakpoint
CREATE INDEX "character_quest_status_character_status_idx" ON "character_quest_status" USING btree ("character_id","status");
--> statement-breakpoint
CREATE INDEX "characters_account_archived_idx" ON "characters" USING btree ("account_id","is_archived");
--> statement-breakpoint
CREATE UNIQUE INDEX "checklist_items_quest_uq" ON "checklist_items" USING btree ("checklist_id","quest_id") WHERE "checklist_items"."quest_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "checklist_items_step_uq" ON "checklist_items" USING btree ("checklist_id","step_id") WHERE "checklist_items"."step_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "checklist_items_marker_uq" ON "checklist_items" USING btree ("checklist_id","marker_id") WHERE "checklist_items"."marker_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "checklist_items_collectible_uq" ON "checklist_items" USING btree ("checklist_id","collectible_id") WHERE "checklist_items"."collectible_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "checklist_items_campaign_uq" ON "checklist_items" USING btree ("checklist_id","campaign_id") WHERE "checklist_items"."campaign_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "playthroughs_active_uq" ON "playthroughs" USING btree ("character_id") WHERE "playthroughs"."is_active" = true;
--> statement-breakpoint
CREATE INDEX "playthroughs_character_idx" ON "playthroughs" USING btree ("character_id");
