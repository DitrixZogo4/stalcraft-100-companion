CREATE EXTENSION IF NOT EXISTS "citext";
--> statement-breakpoint
CREATE TYPE "public"."change_event_severity" AS ENUM('info', 'minor', 'major', 'critical');
--> statement-breakpoint
CREATE TYPE "public"."change_event_status" AS ENUM('new', 'triaged', 'processed', 'ignored');
--> statement-breakpoint
CREATE TYPE "public"."character_side" AS ENUM('stalker', 'bandit');
--> statement-breakpoint
CREATE TYPE "public"."checklist_item_type" AS ENUM('quest', 'quest_step', 'map_marker', 'collectible', 'reward_campaign');
--> statement-breakpoint
CREATE TYPE "public"."checklist_scope" AS ENUM('full', 'faction', 'collection', 'custom');
--> statement-breakpoint
CREATE TYPE "public"."condition_type" AS ENUM('has_item', 'choice_made', 'quest_done', 'faction', 'reputation', 'other');
--> statement-breakpoint
CREATE TYPE "public"."confidence" AS ENUM('verified_official', 'verified_multi', 'community', 'unconfirmed', 'disputed', 'outdated');
--> statement-breakpoint
CREATE TYPE "public"."consequence_type" AS ENUM('reward', 'reputation', 'quest_unlock', 'quest_block', 'dialogue_change', 'item', 'other');
--> statement-breakpoint
CREATE TYPE "public"."faction_side" AS ENUM('stalker', 'bandit', 'neutral');
--> statement-breakpoint
CREATE TYPE "public"."guide_item_type" AS ENUM('quest', 'quest_step', 'dialogue_option', 'map_marker', 'collectible', 'reward_campaign', 'note');
--> statement-breakpoint
CREATE TYPE "public"."guide_status" AS ENUM('draft', 'in_review', 'published', 'needs_review', 'outdated', 'archived');
--> statement-breakpoint
CREATE TYPE "public"."guide_type" AS ENUM('walkthrough', 'quest', 'faction', 'collectibles', 'promo', 'other');
--> statement-breakpoint
CREATE TYPE "public"."item_type" AS ENUM('weapon', 'armor', 'artifact', 'consumable', 'currency', 'cosmetic', 'collectible', 'other');
--> statement-breakpoint
CREATE TYPE "public"."layer_type" AS ENUM('base_map', 'region', 'underground', 'markers', 'heatmap', 'custom');
--> statement-breakpoint
CREATE TYPE "public"."marker_type" AS ENUM('stash', 'secret', 'collectible', 'npc', 'quest_point', 'promo', 'other');
--> statement-breakpoint
CREATE TYPE "public"."quest_edge_relation" AS ENUM('prerequisite', 'unlocks', 'excludes', 'alternative');
--> statement-breakpoint
CREATE TYPE "public"."quest_progress_status" AS ENUM('not_started', 'in_progress', 'done', 'skipped', 'blocked');
--> statement-breakpoint
CREATE TYPE "public"."quest_type" AS ENUM('main', 'side', 'faction', 'daily', 'event', 'collection', 'other');
--> statement-breakpoint
CREATE TYPE "public"."region_rule_mode" AS ENUM('allow', 'deny');
--> statement-breakpoint
CREATE TYPE "public"."reward_campaign_kind" AS ENUM('promo_code', 'giveaway', 'event_reward', 'login_bonus', 'twitch_drop', 'other');
--> statement-breakpoint
CREATE TYPE "public"."reward_claim_status" AS ENUM('claimed', 'used', 'missed', 'skipped');
--> statement-breakpoint
CREATE TYPE "public"."reward_rule_type" AS ENUM('once_per_account', 'once_per_character', 'new_characters_only', 'event_participation');
--> statement-breakpoint
CREATE TYPE "public"."reward_type" AS ENUM('item', 'currency', 'reputation', 'experience', 'cosmetic', 'access', 'other');
--> statement-breakpoint
CREATE TYPE "public"."side_scope" AS ENUM('any', 'stalker', 'bandit');
--> statement-breakpoint
CREATE TYPE "public"."source_type" AS ENUM('official_site', 'official_news', 'official_social', 'patch_notes', 'wiki', 'community_guide', 'video', 'owner_observation', 'other');
--> statement-breakpoint
CREATE TYPE "public"."step_progress_status" AS ENUM('not_started', 'done', 'skipped');
--> statement-breakpoint
CREATE TYPE "public"."step_type" AS ENUM('talk', 'visit', 'collect', 'kill', 'deliver', 'choose', 'use', 'other');
