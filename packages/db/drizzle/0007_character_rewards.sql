CREATE TABLE "character_event_participations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"character_id" uuid NOT NULL,
	"event_code" text NOT NULL,
	"participated_at" timestamp with time zone NOT NULL,
	"source_id" uuid,
	"note" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "character_event_participations_character_event_uq" UNIQUE("character_id","event_code")
);
--> statement-breakpoint
CREATE TABLE "character_reward_claims" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"character_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"campaign_revision_id" uuid NOT NULL,
	"status" "reward_claim_status" DEFAULT 'claimed' NOT NULL,
	"claimed_at" timestamp with time zone,
	"used_at" timestamp with time zone,
	"missed_at" timestamp with time zone,
	"skipped_at" timestamp with time zone,
	"note" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "character_reward_claims_character_campaign_uq" UNIQUE("character_id","campaign_id")
);
--> statement-breakpoint
ALTER TABLE "character_event_participations" ADD CONSTRAINT "character_event_participations_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_event_participations" ADD CONSTRAINT "character_event_participations_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_reward_claims" ADD CONSTRAINT "character_reward_claims_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_reward_claims" ADD CONSTRAINT "character_reward_claims_campaign_id_reward_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."reward_campaigns"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_reward_claims" ADD CONSTRAINT "character_reward_claims_campaign_revision_id_reward_campaign_revisions_id_fk" FOREIGN KEY ("campaign_revision_id") REFERENCES "public"."reward_campaign_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "character_reward_claims" ADD CONSTRAINT "character_reward_claims_revision_campaign_fk" FOREIGN KEY ("campaign_revision_id","campaign_id") REFERENCES "public"."reward_campaign_revisions"("id","campaign_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "character_event_participations_event_code_idx" ON "character_event_participations" USING btree ("event_code");
