CREATE TABLE "collectible_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"collectible_id" uuid NOT NULL,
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
	"category" text,
	"description" text,
	"total_expected" integer,
	CONSTRAINT "collectible_revisions_collectible_revision_uq" UNIQUE("collectible_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "collectibles" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"code" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "collectibles_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "map_layers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"map_source_id" uuid NOT NULL,
	"code" text NOT NULL,
	"title" text NOT NULL,
	"layer_type" "layer_type" NOT NULL,
	"tile_config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"coordinate_system" jsonb NOT NULL,
	"is_visible_default" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"attribution_override" text,
	"created_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "map_layers_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "map_marker_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"marker_id" uuid NOT NULL,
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
	"marker_type" "marker_type" NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"x_norm" numeric(9, 6) NOT NULL,
	"y_norm" numeric(9, 6) NOT NULL,
	"region_code" text,
	"quest_id" uuid,
	"quest_step_id" uuid,
	"collectible_id" uuid,
	CONSTRAINT "map_marker_revisions_marker_revision_uq" UNIQUE("marker_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "map_markers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"layer_id" uuid NOT NULL,
	"marker_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "map_markers_layer_marker_key_uq" UNIQUE("layer_id","marker_key")
);
--> statement-breakpoint
CREATE TABLE "map_sources" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"title" text NOT NULL,
	"provider" text,
	"license_name" text NOT NULL,
	"license_url" text,
	"attribution_text" text NOT NULL,
	"attribution_url" text,
	"terms_url" text,
	"tile_url_template" text,
	"source_object_key" text,
	"coordinate_system" jsonb NOT NULL,
	"is_allowed" boolean DEFAULT false NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "collectible_revisions" ADD CONSTRAINT "collectible_revisions_collectible_id_collectibles_id_fk" FOREIGN KEY ("collectible_id") REFERENCES "public"."collectibles"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "collectible_revisions" ADD CONSTRAINT "collectible_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "collectible_revisions" ADD CONSTRAINT "collectible_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "collectible_revisions" ADD CONSTRAINT "collectible_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "collectible_revisions" ADD CONSTRAINT "collectible_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "collectible_revisions" ADD CONSTRAINT "collectible_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "map_layers" ADD CONSTRAINT "map_layers_map_source_id_map_sources_id_fk" FOREIGN KEY ("map_source_id") REFERENCES "public"."map_sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "map_marker_revisions" ADD CONSTRAINT "map_marker_revisions_marker_id_map_markers_id_fk" FOREIGN KEY ("marker_id") REFERENCES "public"."map_markers"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "map_marker_revisions" ADD CONSTRAINT "map_marker_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "map_marker_revisions" ADD CONSTRAINT "map_marker_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "map_marker_revisions" ADD CONSTRAINT "map_marker_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "map_marker_revisions" ADD CONSTRAINT "map_marker_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "map_marker_revisions" ADD CONSTRAINT "map_marker_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "map_marker_revisions" ADD CONSTRAINT "map_marker_revisions_quest_id_quests_id_fk" FOREIGN KEY ("quest_id") REFERENCES "public"."quests"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "map_marker_revisions" ADD CONSTRAINT "map_marker_revisions_quest_step_id_quest_steps_id_fk" FOREIGN KEY ("quest_step_id") REFERENCES "public"."quest_steps"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "map_marker_revisions" ADD CONSTRAINT "map_marker_revisions_collectible_id_collectibles_id_fk" FOREIGN KEY ("collectible_id") REFERENCES "public"."collectibles"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "map_markers" ADD CONSTRAINT "map_markers_layer_id_map_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "public"."map_layers"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "collectible_revisions_current_uq" ON "collectible_revisions" USING btree ("collectible_id") WHERE "collectible_revisions"."is_current" = true;
--> statement-breakpoint
CREATE INDEX "map_layers_map_source_idx" ON "map_layers" USING btree ("map_source_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "map_marker_revisions_current_uq" ON "map_marker_revisions" USING btree ("marker_id") WHERE "map_marker_revisions"."is_current" = true;
