// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

/**
 * Bulk-import a folder of PDFs into a STANDALONE knowledge base.
 *   docker compose run --rm api node dist/cli/import-dir.js /import [--type blueprint]
 * Re-running is safe: unchanged files are recognised by SHA-256 and reused.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";
import { migrate, assertEmbeddingDimension } from "../db/migrate.js";
import { pool } from "../db/pool.js";
import { ingestDocument } from "../ingestion/ingest.js";

async function* walk(directory: string): AsyncGenerator<string> {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(entryPath);
    else if (entry.name.toLowerCase().endsWith(".pdf")) yield entryPath;
  }
}

const commandLineArguments = process.argv.slice(2);
const typeOptionIndex = commandLineArguments.indexOf("--type");
const documentType =
  typeOptionIndex >= 0
    ? (commandLineArguments[typeOptionIndex + 1] ?? null)
    : null;
const rootDirectory =
  commandLineArguments.find(
    (argument, index) =>
      !argument.startsWith("--") && index !== typeOptionIndex + 1,
  ) ?? "/import";

if (config.mode !== "standalone") {
  console.error(
    `import-dir is for SOURCE_MODE=standalone (current: ${config.mode}). In lazy/priority mode documents come from the source DB.`,
  );
  process.exit(1);
}

await migrate();
await assertEmbeddingDimension();

const counts: Record<string, number> = {};
let failureCount = 0;
for await (const filePath of walk(rootDirectory)) {
  const relativePath = path
    .relative(rootDirectory, filePath)
    .split(path.sep)
    .join("/");
  try {
    const [fileBytes, fileStats] = await Promise.all([
      fs.readFile(filePath),
      fs.stat(filePath),
    ]);
    const ingestionResult = await ingestDocument({
      sourceId: relativePath,
      filename: path.basename(filePath),
      documentType,
      sourceUpdatedAt: fileStats.mtime,
      metadata: { path: relativePath },
      bytes: fileBytes,
      storeOriginal: true,
    });
    counts[ingestionResult.outcome] =
      (counts[ingestionResult.outcome] ?? 0) + 1;
    console.log(
      `${ingestionResult.outcome.padEnd(11)} ${relativePath} (${ingestionResult.pages} pages, ${ingestionResult.chunks} chunks)`,
    );
  } catch (error) {
    failureCount++;
    console.error(
      `FAILED      ${relativePath}: ${error instanceof Error ? error.message : error}`,
    );
  }
}
console.log("summary:", { ...counts, failed: failureCount });
await pool.end();
process.exit(failureCount ? 1 : 0);
