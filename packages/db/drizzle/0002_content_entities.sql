CREATE TABLE "choice_consequence_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"choice_consequence_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"game_version_id" uuid,
	"confidence" "confidence" DEFAULT 'unconfirmed' NOT NULL,
	"source_id" uuid NOT NULL,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"change_summary" text,
	"change_event_id" uuid,
	"created_by" uuid,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"consequence_type" "consequence_type" NOT NULL,
	"target_quest_revision_id" uuid,
	"target_step_revision_id" uuid,
	"target_item_revision_id" uuid,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"description" text NOT NULL,
	"is_positive" boolean,
	CONSTRAINT "choice_consequence_revisions_consequence_revision_uq" UNIQUE("choice_consequence_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "choice_consequences" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"option_id" uuid NOT NULL,
	"consequence_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "choice_consequences_option_key_uq" UNIQUE("option_id","consequence_key")
);
--> statement-breakpoint
CREATE TABLE "dialogue_node_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"node_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"game_version_id" uuid,
	"confidence" "confidence" DEFAULT 'unconfirmed' NOT NULL,
	"source_id" uuid NOT NULL,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"change_summary" text,
	"change_event_id" uuid,
	"created_by" uuid,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"speaker" text NOT NULL,
	"npc_name" text,
	"text" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "dialogue_node_revisions_node_revision_uq" UNIQUE("node_id","revision_no"),
	CONSTRAINT "dialogue_node_revisions_id_node_uq" UNIQUE("id","node_id")
);
--> statement-breakpoint
CREATE TABLE "dialogue_nodes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"dialogue_id" uuid NOT NULL,
	"quest_id" uuid,
	"step_id" uuid,
	"node_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "dialogue_nodes_dialogue_node_key_uq" UNIQUE("dialogue_id","node_key")
);
--> statement-breakpoint
CREATE TABLE "dialogue_option_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"option_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"game_version_id" uuid,
	"confidence" "confidence" DEFAULT 'unconfirmed' NOT NULL,
	"source_id" uuid NOT NULL,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"change_summary" text,
	"change_event_id" uuid,
	"created_by" uuid,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"text" text NOT NULL,
	"position" integer NOT NULL,
	"next_node_id" uuid,
	"requirement" jsonb,
	"is_recommended" boolean DEFAULT false NOT NULL,
	"recommendation_reason" text,
	CONSTRAINT "dialogue_option_revisions_option_revision_uq" UNIQUE("option_id","revision_no"),
	CONSTRAINT "dialogue_option_revisions_id_option_uq" UNIQUE("id","option_id")
);
--> statement-breakpoint
CREATE TABLE "dialogue_options" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"node_id" uuid NOT NULL,
	"option_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "dialogue_options_node_option_key_uq" UNIQUE("node_id","option_key"),
	CONSTRAINT "dialogue_options_id_node_uq" UNIQUE("id","node_id")
);
--> statement-breakpoint
CREATE TABLE "faction_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"faction_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"game_version_id" uuid,
	"confidence" "confidence" DEFAULT 'unconfirmed' NOT NULL,
	"source_id" uuid NOT NULL,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"change_summary" text,
	"change_event_id" uuid,
	"created_by" uuid,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"name" text NOT NULL,
	"side" "faction_side",
	"description" text,
	CONSTRAINT "faction_revisions_faction_revision_uq" UNIQUE("faction_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "factions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"code" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "factions_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "item_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"item_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"game_version_id" uuid,
	"confidence" "confidence" DEFAULT 'unconfirmed' NOT NULL,
	"source_id" uuid NOT NULL,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"change_summary" text,
	"change_event_id" uuid,
	"created_by" uuid,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"name" text NOT NULL,
	"item_type" "item_type",
	"icon_object_key" text,
	"description" text,
	CONSTRAINT "item_revisions_item_revision_uq" UNIQUE("item_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"slug" text,
	"created_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "items_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "quest_edge_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"quest_edge_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"game_version_id" uuid,
	"confidence" "confidence" DEFAULT 'unconfirmed' NOT NULL,
	"source_id" uuid NOT NULL,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"change_summary" text,
	"change_event_id" uuid,
	"created_by" uuid,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"condition" jsonb,
	CONSTRAINT "quest_edge_revisions_edge_revision_uq" UNIQUE("quest_edge_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "quest_edges" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"from_quest_id" uuid NOT NULL,
	"to_quest_id" uuid NOT NULL,
	"relation" "quest_edge_relation" NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "quest_edges_from_to_relation_uq" UNIQUE("from_quest_id","to_quest_id","relation")
);
--> statement-breakpoint
CREATE TABLE "quest_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"quest_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"game_version_id" uuid,
	"confidence" "confidence" DEFAULT 'unconfirmed' NOT NULL,
	"source_id" uuid NOT NULL,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"change_summary" text,
	"change_event_id" uuid,
	"created_by" uuid,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"title" text NOT NULL,
	"summary" text,
	"level_hint" text,
	CONSTRAINT "quest_revisions_quest_revision_uq" UNIQUE("quest_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "quest_step_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"quest_step_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"game_version_id" uuid,
	"confidence" "confidence" DEFAULT 'unconfirmed' NOT NULL,
	"source_id" uuid NOT NULL,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"change_summary" text,
	"change_event_id" uuid,
	"created_by" uuid,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"step_type" "step_type" NOT NULL,
	CONSTRAINT "quest_step_revisions_step_revision_uq" UNIQUE("quest_step_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "quest_steps" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"quest_id" uuid NOT NULL,
	"step_key" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "quest_steps_quest_step_key_uq" UNIQUE("quest_id","step_key"),
	CONSTRAINT "quest_steps_quest_position_uq" UNIQUE("quest_id","position")
);
--> statement-breakpoint
CREATE TABLE "quests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"slug" text NOT NULL,
	"quest_type" "quest_type" NOT NULL,
	"side_scope" "side_scope" DEFAULT 'any' NOT NULL,
	"faction_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "quests_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "step_condition_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"step_condition_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"game_version_id" uuid,
	"confidence" "confidence" DEFAULT 'unconfirmed' NOT NULL,
	"source_id" uuid NOT NULL,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"change_summary" text,
	"change_event_id" uuid,
	"created_by" uuid,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"condition_type" "condition_type" NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"description" text,
	CONSTRAINT "step_condition_revisions_condition_revision_uq" UNIQUE("step_condition_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "step_conditions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"step_id" uuid NOT NULL,
	"condition_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "step_conditions_step_key_uq" UNIQUE("step_id","condition_key")
);
--> statement-breakpoint
CREATE TABLE "step_reward_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"step_reward_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"game_version_id" uuid,
	"confidence" "confidence" DEFAULT 'unconfirmed' NOT NULL,
	"source_id" uuid NOT NULL,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"change_summary" text,
	"change_event_id" uuid,
	"created_by" uuid,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"item_revision_id" uuid,
	"reward_type" "reward_type" NOT NULL,
	"amount" numeric,
	"note" text,
	"is_optimal" boolean DEFAULT false NOT NULL,
	CONSTRAINT "step_reward_revisions_reward_revision_uq" UNIQUE("step_reward_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "step_rewards" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"step_id" uuid NOT NULL,
	"reward_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "step_rewards_step_key_uq" UNIQUE("step_id","reward_key")
);
--> statement-breakpoint
ALTER TABLE "choice_consequence_revisions" ADD CONSTRAINT "choice_consequence_revisions_choice_consequence_id_choice_consequences_id_fk" FOREIGN KEY ("choice_consequence_id") REFERENCES "public"."choice_consequences"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "choice_consequence_revisions" ADD CONSTRAINT "choice_consequence_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "choice_consequence_revisions" ADD CONSTRAINT "choice_consequence_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "choice_consequence_revisions" ADD CONSTRAINT "choice_consequence_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "choice_consequence_revisions" ADD CONSTRAINT "choice_consequence_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "choice_consequence_revisions" ADD CONSTRAINT "choice_consequence_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "choice_consequence_revisions" ADD CONSTRAINT "choice_consequence_revisions_target_quest_revision_id_quest_revisions_id_fk" FOREIGN KEY ("target_quest_revision_id") REFERENCES "public"."quest_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "choice_consequence_revisions" ADD CONSTRAINT "choice_consequence_revisions_target_step_revision_id_quest_step_revisions_id_fk" FOREIGN KEY ("target_step_revision_id") REFERENCES "public"."quest_step_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "choice_consequence_revisions" ADD CONSTRAINT "choice_consequence_revisions_target_item_revision_id_item_revisions_id_fk" FOREIGN KEY ("target_item_revision_id") REFERENCES "public"."item_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "choice_consequences" ADD CONSTRAINT "choice_consequences_option_id_dialogue_options_id_fk" FOREIGN KEY ("option_id") REFERENCES "public"."dialogue_options"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_node_revisions" ADD CONSTRAINT "dialogue_node_revisions_node_id_dialogue_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."dialogue_nodes"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_node_revisions" ADD CONSTRAINT "dialogue_node_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_node_revisions" ADD CONSTRAINT "dialogue_node_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_node_revisions" ADD CONSTRAINT "dialogue_node_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_node_revisions" ADD CONSTRAINT "dialogue_node_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_node_revisions" ADD CONSTRAINT "dialogue_node_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_nodes" ADD CONSTRAINT "dialogue_nodes_quest_id_quests_id_fk" FOREIGN KEY ("quest_id") REFERENCES "public"."quests"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_nodes" ADD CONSTRAINT "dialogue_nodes_step_id_quest_steps_id_fk" FOREIGN KEY ("step_id") REFERENCES "public"."quest_steps"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_option_revisions" ADD CONSTRAINT "dialogue_option_revisions_option_id_dialogue_options_id_fk" FOREIGN KEY ("option_id") REFERENCES "public"."dialogue_options"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_option_revisions" ADD CONSTRAINT "dialogue_option_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_option_revisions" ADD CONSTRAINT "dialogue_option_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_option_revisions" ADD CONSTRAINT "dialogue_option_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_option_revisions" ADD CONSTRAINT "dialogue_option_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_option_revisions" ADD CONSTRAINT "dialogue_option_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_option_revisions" ADD CONSTRAINT "dialogue_option_revisions_next_node_id_dialogue_nodes_id_fk" FOREIGN KEY ("next_node_id") REFERENCES "public"."dialogue_nodes"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dialogue_options" ADD CONSTRAINT "dialogue_options_node_id_dialogue_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."dialogue_nodes"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "faction_revisions" ADD CONSTRAINT "faction_revisions_faction_id_factions_id_fk" FOREIGN KEY ("faction_id") REFERENCES "public"."factions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "faction_revisions" ADD CONSTRAINT "faction_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "faction_revisions" ADD CONSTRAINT "faction_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "faction_revisions" ADD CONSTRAINT "faction_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "faction_revisions" ADD CONSTRAINT "faction_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "faction_revisions" ADD CONSTRAINT "faction_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "item_revisions" ADD CONSTRAINT "item_revisions_item_id_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."items"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "item_revisions" ADD CONSTRAINT "item_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "item_revisions" ADD CONSTRAINT "item_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "item_revisions" ADD CONSTRAINT "item_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "item_revisions" ADD CONSTRAINT "item_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "item_revisions" ADD CONSTRAINT "item_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_edge_revisions" ADD CONSTRAINT "quest_edge_revisions_quest_edge_id_quest_edges_id_fk" FOREIGN KEY ("quest_edge_id") REFERENCES "public"."quest_edges"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_edge_revisions" ADD CONSTRAINT "quest_edge_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_edge_revisions" ADD CONSTRAINT "quest_edge_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_edge_revisions" ADD CONSTRAINT "quest_edge_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_edge_revisions" ADD CONSTRAINT "quest_edge_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_edge_revisions" ADD CONSTRAINT "quest_edge_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_edges" ADD CONSTRAINT "quest_edges_from_quest_id_quests_id_fk" FOREIGN KEY ("from_quest_id") REFERENCES "public"."quests"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_edges" ADD CONSTRAINT "quest_edges_to_quest_id_quests_id_fk" FOREIGN KEY ("to_quest_id") REFERENCES "public"."quests"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_revisions" ADD CONSTRAINT "quest_revisions_quest_id_quests_id_fk" FOREIGN KEY ("quest_id") REFERENCES "public"."quests"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_revisions" ADD CONSTRAINT "quest_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_revisions" ADD CONSTRAINT "quest_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_revisions" ADD CONSTRAINT "quest_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_revisions" ADD CONSTRAINT "quest_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_revisions" ADD CONSTRAINT "quest_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_step_revisions" ADD CONSTRAINT "quest_step_revisions_quest_step_id_quest_steps_id_fk" FOREIGN KEY ("quest_step_id") REFERENCES "public"."quest_steps"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_step_revisions" ADD CONSTRAINT "quest_step_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_step_revisions" ADD CONSTRAINT "quest_step_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_step_revisions" ADD CONSTRAINT "quest_step_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_step_revisions" ADD CONSTRAINT "quest_step_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_step_revisions" ADD CONSTRAINT "quest_step_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quest_steps" ADD CONSTRAINT "quest_steps_quest_id_quests_id_fk" FOREIGN KEY ("quest_id") REFERENCES "public"."quests"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "quests" ADD CONSTRAINT "quests_faction_id_factions_id_fk" FOREIGN KEY ("faction_id") REFERENCES "public"."factions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_condition_revisions" ADD CONSTRAINT "step_condition_revisions_step_condition_id_step_conditions_id_fk" FOREIGN KEY ("step_condition_id") REFERENCES "public"."step_conditions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_condition_revisions" ADD CONSTRAINT "step_condition_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_condition_revisions" ADD CONSTRAINT "step_condition_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_condition_revisions" ADD CONSTRAINT "step_condition_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_condition_revisions" ADD CONSTRAINT "step_condition_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_condition_revisions" ADD CONSTRAINT "step_condition_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_conditions" ADD CONSTRAINT "step_conditions_step_id_quest_steps_id_fk" FOREIGN KEY ("step_id") REFERENCES "public"."quest_steps"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_reward_revisions" ADD CONSTRAINT "step_reward_revisions_step_reward_id_step_rewards_id_fk" FOREIGN KEY ("step_reward_id") REFERENCES "public"."step_rewards"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_reward_revisions" ADD CONSTRAINT "step_reward_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_reward_revisions" ADD CONSTRAINT "step_reward_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_reward_revisions" ADD CONSTRAINT "step_reward_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_reward_revisions" ADD CONSTRAINT "step_reward_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_reward_revisions" ADD CONSTRAINT "step_reward_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_reward_revisions" ADD CONSTRAINT "step_reward_revisions_item_revision_id_item_revisions_id_fk" FOREIGN KEY ("item_revision_id") REFERENCES "public"."item_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "step_rewards" ADD CONSTRAINT "step_rewards_step_id_quest_steps_id_fk" FOREIGN KEY ("step_id") REFERENCES "public"."quest_steps"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "choice_consequence_revisions_current_uq" ON "choice_consequence_revisions" USING btree ("choice_consequence_id") WHERE "choice_consequence_revisions"."is_current" = true;
--> statement-breakpoint
CREATE UNIQUE INDEX "dialogue_node_revisions_current_uq" ON "dialogue_node_revisions" USING btree ("node_id") WHERE "dialogue_node_revisions"."is_current" = true;
--> statement-breakpoint
CREATE INDEX "dialogue_nodes_quest_idx" ON "dialogue_nodes" USING btree ("quest_id");
--> statement-breakpoint
CREATE INDEX "dialogue_nodes_step_idx" ON "dialogue_nodes" USING btree ("step_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "dialogue_option_revisions_current_uq" ON "dialogue_option_revisions" USING btree ("option_id") WHERE "dialogue_option_revisions"."is_current" = true;
--> statement-breakpoint
CREATE UNIQUE INDEX "faction_revisions_current_uq" ON "faction_revisions" USING btree ("faction_id") WHERE "faction_revisions"."is_current" = true;
--> statement-breakpoint
CREATE UNIQUE INDEX "item_revisions_current_uq" ON "item_revisions" USING btree ("item_id") WHERE "item_revisions"."is_current" = true;
--> statement-breakpoint
CREATE UNIQUE INDEX "quest_edge_revisions_current_uq" ON "quest_edge_revisions" USING btree ("quest_edge_id") WHERE "quest_edge_revisions"."is_current" = true;
--> statement-breakpoint
CREATE UNIQUE INDEX "quest_revisions_current_uq" ON "quest_revisions" USING btree ("quest_id") WHERE "quest_revisions"."is_current" = true;
--> statement-breakpoint
CREATE UNIQUE INDEX "quest_step_revisions_current_uq" ON "quest_step_revisions" USING btree ("quest_step_id") WHERE "quest_step_revisions"."is_current" = true;
--> statement-breakpoint
CREATE UNIQUE INDEX "step_condition_revisions_current_uq" ON "step_condition_revisions" USING btree ("step_condition_id") WHERE "step_condition_revisions"."is_current" = true;
--> statement-breakpoint
CREATE UNIQUE INDEX "step_reward_revisions_current_uq" ON "step_reward_revisions" USING btree ("step_reward_id") WHERE "step_reward_revisions"."is_current" = true;
