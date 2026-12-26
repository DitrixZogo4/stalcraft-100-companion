/**
 * @stalcraft/db — PostgreSQL 18 + Drizzle ORM.
 *
 * The only entry point for database access in the monorepo. UI code must not
 * connect to PostgreSQL directly; use repositories/services built on this package.
 */
export * from "./client.ts";
export * from "./schema/index.ts";
export * from "./data-quality.ts";
