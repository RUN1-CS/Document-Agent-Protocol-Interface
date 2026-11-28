// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { pool } from "../db/pool.js";
import { reapStaleJobs } from "../ingestion/queue.js";
import { logger } from "../logger.js";

/**
 * Background housekeeping:
 *  - delete text-cache entries past their expires_at (>= 30 days after last use by default);
 *    chunks and embeddings are untouched, so search keeps working and the text can be rebuilt
 *  - recover jobs from crashed workers
 *  - prune old finished jobs
 */
export async function maintenanceOnce(): Promise<void> {
  const expiredCacheResult = await pool.query(
    "DELETE FROM document_content_cache WHERE expires_at < now()",
  );
  const requeuedJobCount = await reapStaleJobs();
  const prunedJobResult = await pool.query(
    `DELETE FROM ingestion_jobs WHERE status IN ('done', 'failed') AND finished_at < now() - interval '14 days'`,
  );
  if (
    (expiredCacheResult.rowCount ?? 0) +
      requeuedJobCount +
      (prunedJobResult.rowCount ?? 0) >
    0
  ) {
    logger.info(
      {
        expiredCache: expiredCacheResult.rowCount,
        requeuedJobs: requeuedJobCount,
        prunedJobs: prunedJobResult.rowCount,
      },
      "maintenance",
    );
  }
}
