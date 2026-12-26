import { getDatabaseUrl } from "@stalcraft/db/client";
import { PgBoss } from "pg-boss";
import { loadRootEnv } from "@/lib/auth";

export const EXBO_ITEM_PREVIEW_QUEUE = "exbo_item_preview";
export const EXBO_ITEM_PREVIEW_QUEUE_OPTIONS = {
  retryLimit: 2,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 300,
  expireInSeconds: 1800,
  deleteAfterSeconds: 7 * 24 * 60 * 60,
};
 
export const EXBO_ITEM_APPLY_QUEUE = "exbo_item_apply";
export const EXBO_ITEM_APPLY_QUEUE_OPTIONS = {
  retryLimit: 2,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 300,
  expireInSeconds: 1800,
  deleteAfterSeconds: 7 * 24 * 60 * 60,
};


type ItemImportGlobal = typeof globalThis & {
  __stalcraftWebItemImportBoss?: Promise<PgBoss>;
};

/**
 * The web process only enqueues owner-requested preview jobs. It does not
 * consume the queue; the dedicated worker owns execution.
 */
export async function getItemImportBoss(): Promise<PgBoss> {
  const global = globalThis as ItemImportGlobal;
  if (!global.__stalcraftWebItemImportBoss) {
    loadRootEnv();
    const boss = new PgBoss({
      connectionString: getDatabaseUrl(),
      schema: process.env.WORKER_PG_BOSS_SCHEMA?.trim() || "pgboss",
      application_name: "stalcraft-web",
      max: 2,
    });
    boss.on("error", () => {
      console.error(JSON.stringify({ service: "stalcraft-web", event: "item_import_queue_error" }));
    });
    global.__stalcraftWebItemImportBoss = (async () => {
      try {
        await boss.start();
        await boss.createQueue(EXBO_ITEM_PREVIEW_QUEUE, EXBO_ITEM_PREVIEW_QUEUE_OPTIONS);
        await boss.createQueue(EXBO_ITEM_APPLY_QUEUE, EXBO_ITEM_APPLY_QUEUE_OPTIONS);
        return boss;
      } catch (error) {
        try {
          await boss.stop();
        } catch {
          // Keep the original initialization error.
        }
        delete global.__stalcraftWebItemImportBoss;
        throw error;
      }
    })();
  }
  return global.__stalcraftWebItemImportBoss;
}
