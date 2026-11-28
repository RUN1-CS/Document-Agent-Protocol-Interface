// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { config } from "./config.js";
import { assertEmbeddingDimension, migrate } from "./db/migrate.js";
import { pool } from "./db/pool.js";
import { probeEmbeddings } from "./embeddings/index.js";
import { eagerSyncOnce } from "./indexing/eager.js";
import { maintenanceOnce } from "./indexing/maintenance.js";
import { runOnce } from "./ingestion/process.js";
import { logger } from "./logger.js";
import { closeSource } from "./sources/index.js";
import { sleep } from "./util/misc.js";

if (config.migrateOnStart) await migrate();
await assertEmbeddingDimension();
await probeEmbeddings();

let stopping = false;

const workerLoops = Array.from(
  { length: config.ingestion.workerConcurrency },
  async (_, workerIndex) => {
    while (!stopping) {
      try {
        if (!(await runOnce())) await sleep(1000);
      } catch (error) {
        logger.error({ err: error, worker: workerIndex }, "worker loop error");
        await sleep(3000);
      }
    }
  },
);

/** Run a scheduled task now and then at the given interval, never overlapping itself. */
function scheduleInterval(
  taskName: string,
  intervalSeconds: number,
  task: () => Promise<unknown>,
): NodeJS.Timeout {
  let running = false;
  const runScheduledTask = async () => {
    if (running || stopping) return;
    running = true;
    try {
      await task();
    } catch (error) {
      logger.error({ err: error, task: taskName }, "scheduled task failed");
    } finally {
      running = false;
    }
  };
  void runScheduledTask();
  return setInterval(runScheduledTask, intervalSeconds * 1000);
}

const scheduledTasks = [
  scheduleInterval(
    "maintenance",
    config.cache.maintenanceIntervalSec,
    maintenanceOnce,
  ),
];
if (config.mode === "priority") {
  scheduledTasks.push(
    scheduleInterval(
      "eager-sync",
      config.priority.syncIntervalSec,
      eagerSyncOnce,
    ),
  );
}

logger.info(
  {
    mode: config.mode,
    concurrency: config.ingestion.workerConcurrency,
    eager:
      config.mode === "priority"
        ? {
            column: config.source?.updatedColumn,
            windowDays: config.priority.windowDays,
          }
        : undefined,
  },
  "worker ready",
);

const shutdown = async () => {
  stopping = true;
  scheduledTasks.forEach(clearInterval);
  await Promise.allSettled(workerLoops);
  await closeSource();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
