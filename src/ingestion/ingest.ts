// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import type { PoolClient } from "pg";
import { config } from "../config.js";
import { withTx, pool } from "../db/pool.js";
import { embedTexts } from "../embeddings/index.js";
import { chunkPages, type Chunk } from "../extraction/chunker.js";
import { extractPdf, type ExtractionResult } from "../extraction/pdf.js";
import { logger } from "../logger.js";
import { PermanentIngestError } from "../util/errors.js";
import { looksLikePdf, sha256Hex, toVector } from "../util/misc.js";

export interface IngestInput {
  sourceId: string;
  filename: string;
  documentType?: string | null;
  sourceUpdatedAt?: Date | null;
  versionLabel?: string | null;
  metadata?: Record<string, unknown>;
  bytes: Buffer;
  /** Re-extract and re-embed even if this exact version is already indexed. */
  force?: boolean;
  /** Standalone mode: keep the original PDF in Postgres (there is no legacy system to re-fetch from). */
  storeOriginal?: boolean;
}

export interface IngestResult {
  documentId: number;
  versionId: number;
  sha256: string;
  outcome: "indexed" | "reused" | "reactivated" | "reindexed";
  pages: number;
  chunks: number;
}

const INSERT_BATCH = 400;

async function insertChunks(
  transaction: PoolClient,
  documentId: number,
  versionId: number,
  chunks: Chunk[],
  vectors: number[][],
) {
  for (
    let batchStart = 0;
    batchStart < chunks.length;
    batchStart += INSERT_BATCH
  ) {
    const chunkBatch = chunks.slice(batchStart, batchStart + INSERT_BATCH);
    await transaction.query(
      `INSERT INTO document_chunks (document_version_id, document_id, is_active, page_number, chunk_index, content, embedding)
       SELECT $1, $2, TRUE, t.p, t.i, t.c, t.e::vector
         FROM unnest($3::int[], $4::int[], $5::text[], $6::text[]) AS t(p, i, c, e)`,
      [
        versionId,
        documentId,
        chunkBatch.map((chunk) => chunk.pageNumber),
        chunkBatch.map((chunk) => chunk.chunkIndex),
        chunkBatch.map((chunk) => chunk.content),
        vectors.slice(batchStart, batchStart + INSERT_BATCH).map(toVector),
      ],
    );
  }
}

/** Make `versionId` the only active version of the document (versions and chunk flags). */
async function activateVersion(
  transaction: PoolClient,
  documentId: number,
  versionId: number,
) {
  await transaction.query(
    `UPDATE document_versions SET status = 'superseded' WHERE document_id = $1 AND id <> $2 AND status = 'active'`,
    [documentId, versionId],
  );
  await transaction.query(
    `UPDATE document_versions SET status = 'active' WHERE id = $1 AND status <> 'active'`,
    [versionId],
  );
  await transaction.query(
    `UPDATE document_chunks SET is_active = (document_version_id = $2)
      WHERE document_id = $1 AND is_active <> (document_version_id = $2)`,
    [documentId, versionId],
  );
}

async function upsertCache(
  transaction: PoolClient,
  versionId: number,
  extraction: ExtractionResult,
) {
  await transaction.query(
    `INSERT INTO document_content_cache (document_version_id, extracted_text, extraction_method, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(days => $4))
     ON CONFLICT (document_version_id) DO UPDATE SET
       extracted_text = EXCLUDED.extracted_text, extraction_method = EXCLUDED.extraction_method,
       cached_at = now(), last_accessed_at = now(),
       expires_at = GREATEST(document_content_cache.expires_at, EXCLUDED.expires_at)`,
    [
      versionId,
      extraction.pages.map((page) => page.text).join("\f"),
      extraction.method,
      config.cache.minRetentionDays,
    ],
  );
}

/**
 * The single write path into the knowledge database.
 *
 *  1. SHA-256 the PDF; if this exact version is already indexed, reuse it (no extraction/embedding).
 *  2. Otherwise extract (OCR where needed) -> chunk -> embed, all OUTSIDE any transaction.
 *  3. Persist document, version, chunks and cache in ONE transaction under a per-document advisory lock,
 *     so an interrupted run never leaves a half-indexed version behind.
 */
export async function ingestDocument(
  input: IngestInput,
): Promise<IngestResult> {
  if (input.bytes.length === 0)
    throw new PermanentIngestError("Document is empty");
  if (input.bytes.length > config.ingestion.maxPdfBytes)
    throw new PermanentIngestError("Document exceeds MAX_PDF_MB");
  if (!looksLikePdf(input.bytes))
    throw new PermanentIngestError("Document is not a PDF");

  const sha256 = sha256Hex(input.bytes);
  const model = config.embeddings.model;

  const { rows } = await pool.query(
    `SELECT v.id, v.embedding_model,
            EXISTS (SELECT 1 FROM document_content_cache c WHERE c.document_version_id = v.id) AS has_cache
       FROM documents d JOIN document_versions v ON v.document_id = d.id
      WHERE d.source_id = $1 AND v.sha256 = $2`,
    [input.sourceId, sha256],
  );
  const existingVersion = rows[0] as
    | { id: number; embedding_model: string; has_cache: boolean }
    | undefined;
  const requiresFullIndex =
    !existingVersion ||
    !!input.force ||
    existingVersion.embedding_model !== model;

  let extraction: ExtractionResult | undefined;
  let chunks: Chunk[] | undefined;
  let vectors: number[][] | undefined;

  if (requiresFullIndex || !existingVersion?.has_cache)
    extraction = await extractPdf(input.bytes);
  if (requiresFullIndex && extraction) {
    chunks = chunkPages(extraction.pages, config.chunking);
    // Filename + page give the embedding context (blueprint identifiers often live in the file name).
    vectors = await embedTexts(
      chunks.map(
        (chunk) =>
          `${input.filename} (page ${chunk.pageNumber})\n${chunk.content}`,
      ),
      "document",
    );
    if (chunks.length === 0)
      logger.warn(
        { sourceId: input.sourceId },
        "document has no extractable text",
      );
  }

  return withTx(async (transaction) => {
    await transaction.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      input.sourceId,
    ]);

    const documentResult = await transaction.query(
      `INSERT INTO documents (source_id, filename, document_type, sha256, source_updated_at, last_synced_at, metadata)
       VALUES ($1, $2, $3, $4, $5, now(), $6::jsonb)
       ON CONFLICT (source_id) DO UPDATE SET
         filename = EXCLUDED.filename,
         document_type = COALESCE(EXCLUDED.document_type, documents.document_type),
         sha256 = EXCLUDED.sha256,
         source_updated_at = COALESCE(EXCLUDED.source_updated_at, documents.source_updated_at),
         last_synced_at = now(), updated_at = now(), metadata = EXCLUDED.metadata
       RETURNING id`,
      [
        input.sourceId,
        input.filename,
        input.documentType ?? null,
        sha256,
        input.sourceUpdatedAt ?? null,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    const documentId = documentResult.rows[0].id as number;

    const versionResult = await transaction.query(
      `SELECT id, status, embedding_model FROM document_versions WHERE document_id = $1 AND sha256 = $2 FOR UPDATE`,
      [documentId, sha256],
    );
    const existingVersionRecord = versionResult.rows[0] as
      | { id: number; status: string; embedding_model: string }
      | undefined;

    let versionId: number;
    let outcome: IngestResult["outcome"];
    let chunkCount: number;
    let pages: number;
    const requireExtractedData = () => {
      if (!extraction || !chunks || !vectors)
        throw new Error("Document state changed during ingestion; retrying");
      return { extraction, chunks, vectors };
    };

    if (!existingVersionRecord) {
      const extractedData = requireExtractedData();
      await transaction.query(
        `UPDATE document_versions SET status = 'superseded' WHERE document_id = $1 AND status = 'active'`,
        [documentId],
      );
      await transaction.query(
        `UPDATE document_chunks SET is_active = FALSE WHERE document_id = $1 AND is_active`,
        [documentId],
      );
      const versionLabel =
        input.versionLabel ??
        String(
          (
            await transaction.query(
              "SELECT count(*) + 1 AS n FROM document_versions WHERE document_id = $1",
              [documentId],
            )
          ).rows[0].n,
        );
      const insertedVersion = await transaction.query(
        `INSERT INTO document_versions (document_id, sha256, version, status, page_count, byte_size, extraction_method, embedding_model)
         VALUES ($1, $2, $3, 'active', $4, $5, $6, $7) RETURNING id`,
        [
          documentId,
          sha256,
          versionLabel,
          extractedData.extraction.pages.length,
          input.bytes.length,
          extractedData.extraction.method,
          model,
        ],
      );
      versionId = insertedVersion.rows[0].id;
      await insertChunks(
        transaction,
        documentId,
        versionId,
        extractedData.chunks,
        extractedData.vectors,
      );
      await upsertCache(transaction, versionId, extractedData.extraction);
      outcome = "indexed";
      chunkCount = extractedData.chunks.length;
      pages = extractedData.extraction.pages.length;
    } else {
      versionId = existingVersionRecord.id;
      const shouldReindex =
        !!input.force || existingVersionRecord.embedding_model !== model;
      if (shouldReindex) {
        const extractedData = requireExtractedData();
        await transaction.query(
          "DELETE FROM document_chunks WHERE document_version_id = $1",
          [versionId],
        );
        await transaction.query(
          `UPDATE document_versions SET page_count = $2, extraction_method = $3, embedding_model = $4, indexed_at = now() WHERE id = $1`,
          [
            versionId,
            extractedData.extraction.pages.length,
            extractedData.extraction.method,
            model,
          ],
        );
        await activateVersion(transaction, documentId, versionId);
        await insertChunks(
          transaction,
          documentId,
          versionId,
          extractedData.chunks,
          extractedData.vectors,
        );
        await upsertCache(transaction, versionId, extractedData.extraction);
        outcome = "reindexed";
        chunkCount = extractedData.chunks.length;
        pages = extractedData.extraction.pages.length;
      } else {
        if (existingVersionRecord.status !== "active") {
          await activateVersion(transaction, documentId, versionId);
          outcome = "reactivated";
        } else {
          outcome = "reused";
        }
        if (extraction) await upsertCache(transaction, versionId, extraction); // cache had expired: refresh text only
        const versionInfo = await transaction.query(
          `SELECT v.page_count, (SELECT count(*) FROM document_chunks c WHERE c.document_version_id = v.id) AS n
             FROM document_versions v WHERE v.id = $1`,
          [versionId],
        );
        chunkCount = versionInfo.rows[0].n;
        pages = versionInfo.rows[0].page_count;
      }
    }

    if (input.storeOriginal) {
      await transaction.query(
        `INSERT INTO document_files (document_version_id, content) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [versionId, input.bytes],
      );
    }
    return {
      documentId,
      versionId,
      sha256,
      outcome,
      pages,
      chunks: chunkCount,
    };
  });
}
