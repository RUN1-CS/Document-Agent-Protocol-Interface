// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { sleep } from "../util/misc.js";

export const PRIORITY = { eager: 10, manual: 50, onDemand: 100 } as const;
export type JobReason =
  | "on_demand"
  | "eager"
  | "reverify"
  | "cache_refresh"
  | "manual";

export interface Job {
  id: number;
  source_id: string;
  reason: JobReason;
  priority: number;
  force: boolean;
  status: "queued" | "running" | "done" | "failed";
  attempts: number;
  error: string | null;
  result: unknown;
}

/**
 * Enqueue a job. The partial unique index guarantees at most one queued/running job per document;
 * a second request just raises the priority of the existing one and returns its id.
 */
export async function enqueue(
  sourceId: string,
  jobOptions: { reason: JobReason; priority: number; force?: boolean },
): Promise<number> {
  const { rows } = await pool.query(
    `INSERT INTO ingestion_jobs (source_id, reason, priority, force)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (source_id) WHERE status IN ('queued', 'running')
     DO UPDATE SET priority = GREATEST(ingestion_jobs.priority, EXCLUDED.priority),
                   force = ingestion_jobs.force OR EXCLUDED.force
     RETURNING id`,
    [
      sourceId,
      jobOptions.reason,
      jobOptions.priority,
      jobOptions.force ?? false,
    ],
  );
  return rows[0].id as number;
}

export async function claimNext(): Promise<Job | null> {
  const { rows } = await pool.query(
    `UPDATE ingestion_jobs SET status = 'running', attempts = attempts + 1, locked_at = now()
      WHERE id = (SELECT id FROM ingestion_jobs
                   WHERE status = 'queued' AND run_after <= now()
                   ORDER BY priority DESC, created_at
                   LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING *`,
  );
  return (rows[0] as Job | undefined) ?? null;
}

export async function completeJob(
  jobId: number,
  result: unknown,
): Promise<void> {
  await pool.query(
    `UPDATE ingestion_jobs SET status = 'done', result = $2::jsonb, error = NULL, finished_at = now(), locked_at = NULL WHERE id = $1`,
    [jobId, JSON.stringify(result)],
  );
}

export async function failJob(
  job: Job,
  error: unknown,
  isPermanent: boolean,
): Promise<void> {
  const errorMessage = (
    error instanceof Error ? error.message : String(error)
  ).slice(0, 2000);
  if (isPermanent || job.attempts >= config.ingestion.maxAttempts) {
    await pool.query(
      `UPDATE ingestion_jobs SET status = 'failed', error = $2, finished_at = now(), locked_at = NULL WHERE id = $1`,
      [job.id, errorMessage],
    );
  } else {
    // exponential-ish back-off: 30s, 60s, 90s ...
    await pool.query(
      `UPDATE ingestion_jobs SET status = 'queued', error = $2, locked_at = NULL,
              run_after = now() + make_interval(secs => $3) WHERE id = $1`,
      [job.id, errorMessage, job.attempts * 30],
    );
  }
}

/** Crash recovery: jobs whose worker died mid-run go back to the queue (or fail if out of attempts). */
export async function reapStaleJobs(): Promise<number> {
  const updateResult = await pool.query(
    `UPDATE ingestion_jobs
        SET status = CASE WHEN attempts >= $2 THEN 'failed' ELSE 'queued' END,
            error = 'worker lost (lock timeout)', locked_at = NULL,
            finished_at = CASE WHEN attempts >= $2 THEN now() ELSE NULL END
      WHERE status = 'running' AND locked_at < now() - make_interval(secs => $1)`,
    [config.ingestion.lockTimeoutSec, config.ingestion.maxAttempts],
  );
  return updateResult.rowCount ?? 0;
}

export async function waitForJob(
  jobId: number,
  timeoutMs: number,
): Promise<Job | null> {
  const deadlineAt = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await pool.query(
      "SELECT * FROM ingestion_jobs WHERE id = $1",
      [jobId],
    );
    const currentJob = rows[0] as Job | undefined;
    if (!currentJob) return null;
    if (currentJob.status === "done" || currentJob.status === "failed")
      return currentJob;
    if (Date.now() >= deadlineAt) return currentJob;
    await sleep(500);
  }
}
