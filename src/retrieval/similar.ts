// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { pool, withTx } from "../db/pool.js";
import { config } from "../config.js";
import { embedQuery } from "../embeddings/index.js";
import { ToolError } from "../util/errors.js";
import { toVector } from "../util/misc.js";
import { buildFilters, type SearchFilters } from "./filters.js";

export interface SimilarDocument {
  documentId: number;
  sourceId: string;
  filename: string;
  documentType: string | null;
  similarity: number;
  matchingChunks: number;
  bestPassage: { page: number; text: string };
}

/**
 * Documents conceptually close to a reference document (its mean chunk embedding) or to free text.
 * Ranking is by the best-matching chunk per document.
 */
export async function findSimilarDocuments(options: {
  documentId?: number;
  text?: string;
  limit: number;
  filters?: SearchFilters;
}): Promise<SimilarDocument[]> {
  let embeddingVector: string;
  if (options.documentId !== undefined) {
    const { rows } = await pool.query(
      `SELECT avg(embedding)::text AS v FROM document_chunks WHERE document_id = $1 AND is_active`,
      [options.documentId],
    );
    if (!rows[0]?.v) {
      throw new ToolError(
        "NOT_INDEXED",
        "The reference document has no indexed content to compare against",
        409,
      );
    }
    embeddingVector = rows[0].v as string;
  } else if (options.text) {
    embeddingVector = toVector(await embedQuery(options.text));
  } else {
    throw new ToolError(
      "INVALID_ARGUMENT",
      "Provide a reference document or text",
    );
  }

  const filterConditions = buildFilters(options.filters, 4);
  const candidateLimit = Math.max(100, options.limit * 25);
  const rows = await withTx(async (transaction) => {
    await transaction.query(
      `SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true), set_config('hnsw.ef_search', $1, true)`,
      [String(config.search.hnswEfSearch)],
    );
    const queryResult = await transaction.query(
      `WITH ranked AS MATERIALIZED (
         SELECT c.document_id, c.page_number, c.content, d.source_id, d.filename, d.document_type,
                c.embedding <=> $1::vector AS distance
           FROM document_chunks c JOIN documents d ON d.id = c.document_id
          WHERE c.is_active AND ($3::bigint IS NULL OR c.document_id <> $3)${filterConditions.sql}
          ORDER BY c.embedding <=> $1::vector LIMIT $2)
       SELECT * FROM ranked ORDER BY distance`,
      [
        embeddingVector,
        candidateLimit,
        options.documentId ?? null,
        ...filterConditions.params,
      ],
    );
    return queryResult.rows as {
      document_id: number;
      page_number: number;
      content: string;
      source_id: string;
      filename: string;
      document_type: string | null;
      distance: number;
    }[];
  });

  const documentsById = new Map<number, SimilarDocument>();
  for (const row of rows) {
    const existingDocument = documentsById.get(row.document_id);
    if (existingDocument) {
      existingDocument.matchingChunks++;
      continue;
    }
    documentsById.set(row.document_id, {
      documentId: row.document_id,
      sourceId: row.source_id,
      filename: row.filename,
      documentType: row.document_type,
      similarity: 1 - row.distance,
      matchingChunks: 1,
      bestPassage: { page: row.page_number, text: row.content },
    });
  }
  return [...documentsById.values()].slice(0, options.limit);
}
