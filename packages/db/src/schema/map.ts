import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { accounts, changeEvents, gameVersions, sources } from "./core.ts";
import { questSteps, quests } from "./content.ts";
import { confidenceEnum, layerTypeEnum, markerTypeEnum } from "./enums.ts";

const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull();
const archivedAt = () => timestamp("archived_at", { withTimezone: true });

export const mapSources = pgTable("map_sources", {
  id: id(),
  title: text("title").notNull(),
  provider: text("provider"),
  licenseName: text("license_name").notNull(),
  licenseUrl: text("license_url"),
  attributionText: text("attribution_text").notNull(),
  attributionUrl: text("attribution_url"),
  termsUrl: text("terms_url"),
  tileUrlTemplate: text("tile_url_template"),
  sourceObjectKey: text("source_object_key"),
  coordinateSystem: jsonb("coordinate_system").notNull(),
  isAllowed: boolean("is_allowed").notNull().default(false),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const mapLayers = pgTable(
  "map_layers",
  {
    id: id(),
    mapSourceId: uuid("map_source_id")
      .notNull()
      .references(() => mapSources.id, { onDelete: "restrict" }),
    code: text("code").notNull().unique(),
    title: text("title").notNull(),
    layerType: layerTypeEnum("layer_type").notNull(),
    tileConfig: jsonb("tile_config").notNull().default({}),
    coordinateSystem: jsonb("coordinate_system").notNull(),
    isVisibleDefault: boolean("is_visible_default").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    attributionOverride: text("attribution_override"),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [index("map_layers_map_source_idx").on(t.mapSourceId)],
);

export const mapMarkers = pgTable(
  "map_markers",
  {
    id: id(),
    layerId: uuid("layer_id")
      .notNull()
      .references(() => mapLayers.id, { onDelete: "restrict" }),
    markerKey: text("marker_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("map_markers_layer_marker_key_uq").on(t.layerId, t.markerKey)],
);

export const collectibles = pgTable("collectibles", {
  id: id(),
  code: text("code").notNull().unique(),
  createdAt: createdAt(),
  archivedAt: archivedAt(),
});

export const collectibleRevisions = pgTable(
  "collectible_revisions",
  {
    id: id(),
    collectibleId: uuid("collectible_id")
      .notNull()
      .references(() => collectibles.id, { onDelete: "restrict" }),
    revisionNo: integer("revision_no").notNull(),
    gameVersionId: uuid("game_version_id").references(() => gameVersions.id, {
      onDelete: "restrict",
    }),
    confidence: confidenceEnum("confidence").notNull().default("unconfirmed"),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "restrict" }),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verifiedBy: uuid("verified_by").references(() => accounts.id, { onDelete: "set null" }),
    changeSummary: text("change_summary"),
    changeEventId: uuid("change_event_id").references(() => changeEvents.id, {
      onDelete: "set null",
    }),
    createdBy: uuid("created_by").references(() => accounts.id, { onDelete: "set null" }),
    isCurrent: boolean("is_current").notNull().default(true),
    createdAt: createdAt(),
    title: text("title").notNull(),
    category: text("category"),
    description: text("description"),
    totalExpected: integer("total_expected"),
  },
  (t) => [
    unique("collectible_revisions_collectible_revision_uq").on(t.collectibleId, t.revisionNo),
    uniqueIndex("collectible_revisions_current_uq")
      .on(t.collectibleId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const mapMarkerRevisions = pgTable(
  "map_marker_revisions",
  {
    id: id(),
    markerId: uuid("marker_id")
      .notNull()
      .references(() => mapMarkers.id, { onDelete: "restrict" }),
    revisionNo: integer("revision_no").notNull(),
    gameVersionId: uuid("game_version_id").references(() => gameVersions.id, {
      onDelete: "restrict",
    }),
    confidence: confidenceEnum("confidence").notNull().default("unconfirmed"),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "restrict" }),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verifiedBy: uuid("verified_by").references(() => accounts.id, { onDelete: "set null" }),
    changeSummary: text("change_summary"),
    changeEventId: uuid("change_event_id").references(() => changeEvents.id, {
      onDelete: "set null",
    }),
    createdBy: uuid("created_by").references(() => accounts.id, { onDelete: "set null" }),
    isCurrent: boolean("is_current").notNull().default(true),
    createdAt: createdAt(),
    markerType: markerTypeEnum("marker_type").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    xNorm: numeric("x_norm", { precision: 9, scale: 6 }).notNull(),
    yNorm: numeric("y_norm", { precision: 9, scale: 6 }).notNull(),
    regionCode: text("region_code"),
    questId: uuid("quest_id").references(() => quests.id, { onDelete: "restrict" }),
    questStepId: uuid("quest_step_id").references(() => questSteps.id, { onDelete: "restrict" }),
    collectibleId: uuid("collectible_id").references(() => collectibles.id, {
      onDelete: "restrict",
    }),
  },
  (t) => [
    unique("map_marker_revisions_marker_revision_uq").on(t.markerId, t.revisionNo),
    uniqueIndex("map_marker_revisions_current_uq")
      .on(t.markerId)
      .where(sql`${t.isCurrent} = true`),
  ],
);
