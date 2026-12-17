-- Down migration for 0016_reward_items_type_revision_check.sql
ALTER TABLE "reward_items" DROP CONSTRAINT IF EXISTS "reward_items_reward_type_non_item_chk";
