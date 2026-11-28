// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { enqueue, PRIORITY } from "../ingestion/queue.js";
import { logger } from "../logger.js";
import { getSource } from "../sources/index.js";

const PAGE = 2000;

/**
 * PRIORITY mode: eagerly index "active" documents, defined by the configured timestamp column.
 *
 * Every tick we walk the source newest-first within PRIORITY_WINDOW_DAYS (0 = no window) and enqueue
 *  - documents we have never indexed, and
 *  - documents whose timestamp moved past what we synced (changed at the source),
 * capped by PRIORITY_BATCH_SIZE minus what is already waiting, so the queue never balloons.
 * Documents outside the window are still indexed lazily when someone asks for them.
 */
export async function eagerSyncOnce(): Promise<{
  scanned: number;
  enqueued: number;
}> {
  const source = getSource();
  if (!source || config.mode !== "priority") return { scanned: 0, enqueued: 0 };
  const priorityConfig = config.priority;

  const queuedJobCount = (
    await pool.query(
      `SELECT count(*)::int AS n FROM ingestion_jobs WHERE status = 'queued' AND reason = 'eager'`,
    )
  ).rows[0].n as number;
  let remainingQueueCapacity = priorityConfig.batchSize - queuedJobCount;
  if (remainingQueueCapacity <= 0) return { scanned: 0, enqueued: 0 };

  const updatedSince =
    priorityConfig.windowDays > 0
      ? new Date(Date.now() - priorityConfig.windowDays * 86_400_000)
      : new Date(0);
  let offset = 0;
  let scanned = 0;
  let enqueued = 0;

  while (remainingQueueCapacity > 0) {
    const sourceRecords = await source.listUpdatedSince(
      updatedSince,
      offset,
      PAGE,
    );
    if (sourceRecords.length === 0) break;
    scanned += sourceRecords.length;
    const sourceIds = sourceRecords.map((record) => record.sourceId);

    const indexedSources = new Map<
      string,
      { updatedAt: Date | null; hasActiveVersion: boolean }
    >();
    const indexedSourceRows = await pool.query(
      `SELECT d.source_id, d.source_updated_at,
              EXISTS (SELECT 1 FROM document_versions v WHERE v.document_id = d.id AND v.status = 'active') AS has_active
         FROM documents d WHERE d.source_id = ANY($1::text[])`,
      [sourceIds],
    );
    for (const row of indexedSourceRows.rows) {
      indexedSources.set(row.source_id, {
        updatedAt: row.source_updated_at,
        hasActiveVersion: row.has_active,
      });
    }

    // Do not hammer documents that keep failing (corrupt PDF, missing file, ...).
    const recentlyFailedSourceIds = new Set<string>(
      (
        await pool.query(
          `SELECT DISTINCT source_id FROM ingestion_jobs
            WHERE source_id = ANY($1::text[]) AND status = 'failed'
              AND finished_at > now() - make_interval(mins => $2)`,
          [sourceIds, priorityConfig.failureBackoffMin],
        )
      ).rows.map((row) => row.source_id as string),
    );

    for (const sourceRecord of sourceRecords) {
      if (remainingQueueCapacity <= 0) break;
      if (recentlyFailedSourceIds.has(sourceRecord.sourceId)) continue;
      const indexedSource = indexedSources.get(sourceRecord.sourceId);
      const isMissing = !indexedSource || !indexedSource.hasActiveVersion;
      const hasChanged =
        !!indexedSource &&
        priorityConfig.recheckChanged &&
        (!indexedSource.updatedAt ||
          sourceRecord.updatedAt > indexedSource.updatedAt);
      if (!isMissing && !hasChanged) continue;
      await enqueue(sourceRecord.sourceId, {
        reason: "eager",
        priority: PRIORITY.eager,
      });
      remainingQueueCapacity--;
      enqueued++;
    }
    if (sourceRecords.length < PAGE) break;
    offset += PAGE;
  }

  if (enqueued > 0) {
    logger.info(
      { scanned, enqueued, windowDays: priorityConfig.windowDays },
      "eager sync enqueued documents",
    );
  }
  return { scanned, enqueued };
}
