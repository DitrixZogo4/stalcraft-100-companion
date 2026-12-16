-- Down migration for 0003_map_collectibles.sql
DROP TABLE IF EXISTS "map_marker_revisions";
DROP TABLE IF EXISTS "map_markers";
DROP TABLE IF EXISTS "map_layers";
DROP TABLE IF EXISTS "map_sources";
DROP TABLE IF EXISTS "collectible_revisions";
DROP TABLE IF EXISTS "collectibles";
