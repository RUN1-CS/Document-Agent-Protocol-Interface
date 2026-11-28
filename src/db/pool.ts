// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import pg from "pg";
import { config } from "../config.js";
import { logger } from "../logger.js";

// BIGINT -> number (ids and counts stay far below 2^53)
pg.types.setTypeParser(pg.types.builtins.INT8, (value: string) =>
  Number(value),
);

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolMax,
});
pool.on("error", (error) =>
  logger.error({ err: error }, "idle postgres client error"),
);

export type Db = pg.PoolClient | pg.Pool;

export async function withTx<T>(
  operation: (transaction: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
