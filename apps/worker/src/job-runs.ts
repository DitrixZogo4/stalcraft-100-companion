import type { DbClient } from "@stalcraft/db/client";
import { jobRuns } from "@stalcraft/db/schema";
import { desc, eq } from "drizzle-orm";
import { sanitizeErrorMessage } from "./errors.ts";

export type JobType = typeof jobRuns.$inferInsert.jobType;
export type JobRunStatus = typeof jobRuns.$inferInsert.status;

export interface StartJobRunInput {
  readonly jobType: JobType;
  readonly queueJobId: string;
  readonly monitorJobId?: string | null;
  readonly startedAt?: Date;
}

export interface StartedJobRun {
  readonly id: string;
  readonly startedAt: Date;
}

export interface CompleteJobRunInput {
  readonly id: string;
  readonly stats: Record<string, unknown>;
  readonly status?: "ok" | "skipped";
  readonly finishedAt?: Date;
}

export interface FailJobRunInput {
  readonly id: string;
  readonly error: unknown;
  readonly stats?: Record<string, unknown>;
  readonly finishedAt?: Date;
}

/**
 * Creates a `job_runs` row in the `running` state. Every queue delivery
 * attempt gets its own row, so retries of the same pg-boss job (same
 * `queue_job_id`) keep a complete attempt history.
 */
export async function startJobRun(
  client: DbClient,
  input: StartJobRunInput,
): Promise<StartedJobRun> {
  const startedAt = input.startedAt ?? new Date();
  const [row] = await client.db
    .insert(jobRuns)
    .values({
      jobType: input.jobType,
      monitorJobId: input.monitorJobId ?? null,
      queueJobId: input.queueJobId,
      startedAt,
      createdAt: startedAt,
      status: "running",
      stats: {},
    })
    .returning({ id: jobRuns.id });

  if (!row) {
    throw new Error("Failed to create a job_runs row.");
  }
  return { id: row.id, startedAt };
}

export async function completeJobRun(client: DbClient, input: CompleteJobRunInput): Promise<void> {
  const finishedAt = input.finishedAt ?? new Date();
  await client.db
    .update(jobRuns)
    .set({
      status: input.status ?? "ok",
      finishedAt,
      stats: input.stats,
      error: null,
    })
    .where(eq(jobRuns.id, input.id));
}

/**
 * Marks a run as failed and stores only a sanitized error description.
 * Returns the sanitized message that was persisted.
 */
export async function failJobRun(client: DbClient, input: FailJobRunInput): Promise<string> {
  const finishedAt = input.finishedAt ?? new Date();
  const safeError = sanitizeErrorMessage(input.error);
  await client.db
    .update(jobRuns)
    .set({
      status: "error",
      finishedAt,
      stats: input.stats ?? {},
      error: safeError,
    })
    .where(eq(jobRuns.id, input.id));
  return safeError;
}

export async function getJobRunsByQueueJobId(client: DbClient, queueJobId: string) {
  return client.db
    .select()
    .from(jobRuns)
    .where(eq(jobRuns.queueJobId, queueJobId))
    .orderBy(desc(jobRuns.startedAt));
}
