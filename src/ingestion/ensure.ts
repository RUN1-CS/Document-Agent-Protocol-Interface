// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { logger } from "../logger.js";
import { getSource } from "../sources/index.js";
import { enqueue, PRIORITY, waitForJob, type JobReason } from "./queue.js";

export interface EnsureResult {
  state: "indexed" | "indexing" | "failed";
  jobId?: number;
  error?: string;
}

async function isStale(document: {
  source_id: string;
  source_updated_at: Date | null;
  last_synced_at: Date | null;
}): Promise<boolean> {
  const source = getSource();
  if (!source) return false;
  try {
    if (source.hasUpdatedColumn) {
      const sourceMetadata = await source.getMetadata(document.source_id);
      return (
        !!sourceMetadata?.updatedAt &&
        (!document.source_updated_at ||
          sourceMetadata.updatedAt > document.source_updated_at)
      );
    }
    const reverifyAfterHours = config.ingestion.reverifyAfterHours;
    if (reverifyAfterHours > 0) {
      return (
        !document.last_synced_at ||
        Date.now() - document.last_synced_at.getTime() >
          reverifyAfterHours * 3_600_000
      );
    }
  } catch (error) {
    // Legacy DB unreachable: keep serving what we already have.
    logger.warn(
      { err: error, sourceId: document.source_id },
      "staleness check failed; serving indexed version",
    );
  }
  return false;
}

/**
 * On-demand / lazy migration entry point.
 *  - not indexed yet            -> enqueue a high-priority job and (optionally) wait for it
 *  - indexed but changed at src -> re-ingest (new SHA-256 => new version)
 *  - indexed, text cache gone   -> rebuild the cache (embeddings are reused)
 *  - otherwise                  -> nothing to do
 */
export async function ensureIndexed(
  sourceId: string,
  options: {
    wait?: boolean;
    waitMs?: number;
    needCache?: boolean;
    checkStale?: boolean;
  } = {},
): Promise<EnsureResult> {
  const { rows } = await pool.query(
    `SELECT d.id, d.source_id, d.source_updated_at, d.last_synced_at,
            av.id AS active_version_id,
            EXISTS (SELECT 1 FROM document_content_cache c WHERE c.document_version_id = av.id) AS has_cache
       FROM documents d
       LEFT JOIN document_versions av ON av.document_id = d.id AND av.status = 'active'
      WHERE d.source_id = $1`,
    [sourceId],
  );
  const document = rows[0];

  let jobReason: JobReason | null = null;
  if (!document || !document.active_version_id) jobReason = "on_demand";
  else if (
    options.checkStale !== false &&
    config.mode !== "standalone" &&
    (await isStale(document))
  ) {
    jobReason = "reverify";
  } else if (options.needCache && !document.has_cache)
    jobReason = "cache_refresh";

  if (!jobReason) return { state: "indexed" };

  const jobId = await enqueue(sourceId, {
    reason: jobReason,
    priority: PRIORITY.onDemand,
  });
  if (options.wait === false) return { state: "indexing", jobId };

  const completedJob = await waitForJob(
    jobId,
    options.waitMs ?? config.ingestion.onDemandWaitMs,
  );
  if (
    !completedJob ||
    completedJob.status === "queued" ||
    completedJob.status === "running"
  ) {
    return { state: "indexing", jobId };
  }
  if (completedJob.status === "done") return { state: "indexed", jobId };
  return {
    state: "failed",
    jobId,
    error: completedJob.error ?? "unknown error",
  };
}
