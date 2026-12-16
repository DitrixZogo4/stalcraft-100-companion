CREATE TABLE "account_reward_claims" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"account_id" uuid NOT NULL,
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
	CONSTRAINT "account_reward_claims_account_campaign_uq" UNIQUE("account_id","campaign_id")
);
--> statement-breakpoint
CREATE TABLE "promo_codes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"campaign_revision_id" uuid NOT NULL,
	"code" text NOT NULL,
	"code_normalized" text NOT NULL,
	"redeem_url" text,
	"note" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "promo_codes_revision_code_normalized_uq" UNIQUE("campaign_revision_id","code_normalized")
);
--> statement-breakpoint
CREATE TABLE "reward_campaign_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"campaign_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"game_version_id" uuid,
	"title" text NOT NULL,
	"description" text,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"source_id" uuid NOT NULL,
	"confidence" "confidence" DEFAULT 'unconfirmed' NOT NULL,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"change_summary" text,
	"change_event_id" uuid,
	"published_at" timestamp with time zone,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "reward_campaign_revisions_id_campaign_uq" UNIQUE("id","campaign_id"),
	CONSTRAINT "reward_campaign_revisions_campaign_revision_uq" UNIQUE("campaign_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "reward_campaign_revocations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"campaign_id" uuid NOT NULL,
	"revoked_at" timestamp with time zone NOT NULL,
	"reason" text,
	"source_id" uuid,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reward_campaigns" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"slug" text NOT NULL,
	"kind" "reward_campaign_kind" NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "reward_campaigns_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "reward_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"campaign_revision_id" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"reward_type" "reward_type" NOT NULL,
	"item_revision_id" uuid,
	"amount" numeric,
	"note" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reward_region_rules" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"campaign_revision_id" uuid NOT NULL,
	"mode" "region_rule_mode" NOT NULL,
	"country_code" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "reward_region_rules_revision_mode_country_uq" UNIQUE("campaign_revision_id","mode","country_code")
);
--> statement-breakpoint
CREATE TABLE "reward_rules" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"campaign_revision_id" uuid NOT NULL,
	"rule_type" "reward_rule_type" NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"description" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account_reward_claims" ADD CONSTRAINT "account_reward_claims_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_reward_claims" ADD CONSTRAINT "account_reward_claims_campaign_id_reward_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."reward_campaigns"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_reward_claims" ADD CONSTRAINT "account_reward_claims_campaign_revision_id_reward_campaign_revisions_id_fk" FOREIGN KEY ("campaign_revision_id") REFERENCES "public"."reward_campaign_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_reward_claims" ADD CONSTRAINT "account_reward_claims_revision_campaign_fk" FOREIGN KEY ("campaign_revision_id","campaign_id") REFERENCES "public"."reward_campaign_revisions"("id","campaign_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "promo_codes" ADD CONSTRAINT "promo_codes_campaign_revision_id_reward_campaign_revisions_id_fk" FOREIGN KEY ("campaign_revision_id") REFERENCES "public"."reward_campaign_revisions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reward_campaign_revisions" ADD CONSTRAINT "reward_campaign_revisions_campaign_id_reward_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."reward_campaigns"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reward_campaign_revisions" ADD CONSTRAINT "reward_campaign_revisions_game_version_id_game_versions_id_fk" FOREIGN KEY ("game_version_id") REFERENCES "public"."game_versions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reward_campaign_revisions" ADD CONSTRAINT "reward_campaign_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reward_campaign_revisions" ADD CONSTRAINT "reward_campaign_revisions_verified_by_accounts_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reward_campaign_revisions" ADD CONSTRAINT "reward_campaign_revisions_change_event_id_change_events_id_fk" FOREIGN KEY ("change_event_id") REFERENCES "public"."change_events"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reward_campaign_revisions" ADD CONSTRAINT "reward_campaign_revisions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reward_campaign_revocations" ADD CONSTRAINT "reward_campaign_revocations_campaign_id_reward_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."reward_campaigns"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reward_campaign_revocations" ADD CONSTRAINT "reward_campaign_revocations_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reward_items" ADD CONSTRAINT "reward_items_campaign_revision_id_reward_campaign_revisions_id_fk" FOREIGN KEY ("campaign_revision_id") REFERENCES "public"."reward_campaign_revisions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reward_items" ADD CONSTRAINT "reward_items_item_revision_id_item_revisions_id_fk" FOREIGN KEY ("item_revision_id") REFERENCES "public"."item_revisions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reward_region_rules" ADD CONSTRAINT "reward_region_rules_campaign_revision_id_reward_campaign_revisions_id_fk" FOREIGN KEY ("campaign_revision_id") REFERENCES "public"."reward_campaign_revisions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reward_rules" ADD CONSTRAINT "reward_rules_campaign_revision_id_reward_campaign_revisions_id_fk" FOREIGN KEY ("campaign_revision_id") REFERENCES "public"."reward_campaign_revisions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "reward_campaign_revisions_current_uq" ON "reward_campaign_revisions" USING btree ("campaign_id") WHERE "reward_campaign_revisions"."is_current" = true;
--> statement-breakpoint
CREATE INDEX "reward_campaign_revocations_campaign_revoked_idx" ON "reward_campaign_revocations" USING btree ("campaign_id","revoked_at");
--> statement-breakpoint
CREATE INDEX "reward_items_campaign_revision_idx" ON "reward_items" USING btree ("campaign_revision_id");
--> statement-breakpoint
CREATE INDEX "reward_region_rules_campaign_revision_idx" ON "reward_region_rules" USING btree ("campaign_revision_id");
--> statement-breakpoint
CREATE INDEX "reward_rules_revision_rule_type_idx" ON "reward_rules" USING btree ("campaign_revision_id","rule_type");
