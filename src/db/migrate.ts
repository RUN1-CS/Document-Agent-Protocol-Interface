// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { sha256Hex } from "../util/misc.js";
import { pool } from "./pool.js";

const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../migrations",
);
const LOCK_KEY = 727_001; // arbitrary advisory-lock id; serialises api + worker start-up

const renderMigration = (migrationSql: string) =>
  migrationSql
    .replaceAll("{{EMBEDDING_DIM}}", String(config.embeddings.dim))
    .replaceAll("{{FTS_CONFIG}}", config.search.ftsConfig);

export async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const applied = new Map<string, string>(
      (
        await client.query("SELECT name, checksum FROM schema_migrations")
      ).rows.map((migration) => [migration.name, migration.checksum]),
    );
    const migrationFiles = (await fs.readdir(MIGRATIONS_DIR))
      .filter((filename) => filename.endsWith(".sql"))
      .sort();
    for (const migrationFile of migrationFiles) {
      const migrationSql = renderMigration(
        await fs.readFile(path.join(MIGRATIONS_DIR, migrationFile), "utf8"),
      );
      const checksum = sha256Hex(migrationSql);
      const previouslyAppliedChecksum = applied.get(migrationFile);
      if (previouslyAppliedChecksum) {
        if (previouslyAppliedChecksum !== checksum) {
          throw new Error(
            `Migration ${migrationFile} was applied with different settings (EMBEDDING_DIM / FTS_CONFIG changed?). ` +
              "Changing these on an existing database needs a manual migration and a full reindex.",
          );
        }
        continue;
      }
      logger.info({ file: migrationFile }, "applying migration");
      try {
        await client.query("BEGIN");
        await client.query(migrationSql);
        await client.query(
          "INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)",
          [migrationFile, checksum],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    }
  } finally {
    await client
      .query("SELECT pg_advisory_unlock($1)", [LOCK_KEY])
      .catch(() => undefined);
    client.release();
  }
}

/** Fail fast if the vector column dimension and the configured embedding dimension disagree. */
export async function assertEmbeddingDimension(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT a.atttypmod AS dim FROM pg_attribute a
      WHERE a.attrelid = 'document_chunks'::regclass AND a.attname = 'embedding'`,
  );
  const databaseDimension = rows[0]?.dim as number | undefined;
  if (
    databaseDimension !== undefined &&
    databaseDimension !== config.embeddings.dim
  ) {
    throw new Error(
      `Database embedding column is vector(${databaseDimension}) but EMBEDDING_DIM=${config.embeddings.dim}. ` +
        "Use a model with the same dimension or recreate the schema and reindex.",
    );
  }
}
