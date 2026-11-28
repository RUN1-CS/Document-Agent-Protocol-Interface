// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { logger } from "../logger.js";
import { PermanentIngestError } from "../util/errors.js";
import { ingestDocument } from "./ingest.js";
import { loadForIngestion } from "./provider.js";
import { claimNext, completeJob, failJob, type Job } from "./queue.js";

export async function processJob(job: Job): Promise<void> {
  const startedAt = Date.now();
  try {
    const ingestionInput = await loadForIngestion(job.source_id);
    const ingestionResult = await ingestDocument({
      ...ingestionInput,
      force: job.force,
    });
    await completeJob(job.id, ingestionResult);
    logger.info(
      {
        jobId: job.id,
        sourceId: job.source_id,
        reason: job.reason,
        ms: Date.now() - startedAt,
        ...ingestionResult,
      },
      "job done",
    );
  } catch (error) {
    const isPermanentFailure = error instanceof PermanentIngestError;
    await failJob(job, error, isPermanentFailure);
    logger.warn(
      {
        err: error,
        jobId: job.id,
        sourceId: job.source_id,
        attempt: job.attempts,
        permanent: isPermanentFailure,
      },
      "job failed",
    );
  }
}

/** Claim + process one job; returns false when the queue is empty. */
export async function runOnce(): Promise<boolean> {
  const job = await claimNext();
  if (!job) return false;
  await processJob(job);
  return true;
}
