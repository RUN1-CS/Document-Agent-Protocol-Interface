// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { config } from "../config.js";
import { pool, withTx } from "../db/pool.js";
import { embedQuery } from "../embeddings/index.js";
import { ToolError } from "../util/errors.js";
import { toVector } from "../util/misc.js";
import { buildFilters, type SearchFilters } from "./filters.js";
import { reciprocalRankFusion } from "./rrf.js";

export type SearchMode = "hybrid" | "lexical" | "semantic";

export interface Passage {
  chunkId: number;
  documentId: number;
  sourceId: string;
  filename: string;
  documentType: string | null;
  versionId: number;
  page: number;
  chunkIndex: number;
  content: string;
  score: number;
  matchedBy: string[];
  raw: { lexical?: number; semantic?: number };
}

interface SearchRow {
  id: number;
  document_id: number;
  document_version_id: number;
  page_number: number;
  chunk_index: number;
  content: string;
  source_id: string;
  filename: string;
  document_type: string | null;
  score: number;
}

const SEARCH_COLUMNS = `c.id, c.document_id, c.document_version_id, c.page_number, c.chunk_index, c.content,
              d.source_id, d.filename, d.document_type`;

async function lexicalSearch(
  query: string,
  candidateLimit: number,
  filters?: SearchFilters,
): Promise<SearchRow[]> {
  const filterConditions = buildFilters(filters, 3);
  const textSearchConfig = config.search.ftsConfig; // validated against /^[a-z_]+$/ in config.ts
  const textSearchQuery = `websearch_to_tsquery('${textSearchConfig}'::regconfig, $1)`;
  const { rows } = await pool.query(
    `SELECT ${SEARCH_COLUMNS}, ts_rank_cd(c.tsv, ${textSearchQuery}, 32) AS score
       FROM document_chunks c JOIN documents d ON d.id = c.document_id
      WHERE c.is_active AND c.tsv @@ ${textSearchQuery}${filterConditions.sql}
      ORDER BY score DESC LIMIT $2`,
    [query, candidateLimit, ...filterConditions.params],
  );
  return rows as SearchRow[];
}

async function semanticSearch(
  embeddingVector: number[],
  candidateLimit: number,
  filters?: SearchFilters,
): Promise<SearchRow[]> {
  const filterConditions = buildFilters(filters, 3);
  return withTx(async (transaction) => {
    // Iterative scans keep recall up when metadata filters discard many HNSW candidates (pgvector >= 0.8).
    await transaction.query(
      `SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true), set_config('hnsw.ef_search', $1, true)`,
      [String(config.search.hnswEfSearch)],
    );
    // MATERIALIZED + outer ORDER BY: relaxed_order may emit slightly unordered rows.
    const { rows } = await transaction.query(
      `WITH ranked AS MATERIALIZED (
         SELECT ${SEARCH_COLUMNS}, 1 - (c.embedding <=> $1::vector) AS score, c.embedding <=> $1::vector AS distance
           FROM document_chunks c JOIN documents d ON d.id = c.document_id
          WHERE c.is_active${filterConditions.sql}
          ORDER BY c.embedding <=> $1::vector LIMIT $2)
       SELECT * FROM ranked ORDER BY distance`,
      [toVector(embeddingVector), candidateLimit, ...filterConditions.params],
    );
    return rows as SearchRow[];
  });
}

export async function searchPassages(options: {
  query: string;
  mode: SearchMode;
  limit: number;
  maxPerDocument: number;
  filters?: SearchFilters;
}): Promise<{ passages: Passage[]; warnings: string[] }> {
  const warnings: string[] = [];
  const candidateLimit = Math.max(config.search.candidates, options.limit * 4);

  let semanticRows: SearchRow[] = [];
  let lexicalRows: SearchRow[] = [];
  const searchTasks: Promise<void>[] = [];

  if (options.mode !== "semantic") {
    searchTasks.push(
      lexicalSearch(options.query, candidateLimit, options.filters).then(
        (rows) => void (lexicalRows = rows),
      ),
    );
  }
  if (options.mode !== "lexical") {
    searchTasks.push(
      embedQuery(options.query)
        .then((embeddingVector) =>
          semanticSearch(embeddingVector, candidateLimit, options.filters),
        )
        .then((rows) => void (semanticRows = rows))
        .catch((error) => {
          if (options.mode === "semantic") {
            throw new ToolError(
              "EMBEDDING_UNAVAILABLE",
              `Semantic search unavailable: ${error instanceof Error ? error.message : error}`,
              503,
            );
          }
          warnings.push(
            "Semantic retrieval unavailable (embedding provider error); results are lexical only.",
          );
        }),
    );
  }
  await Promise.all(searchTasks);

  const rowsByChunkId = new Map<number, SearchRow>();
  for (const row of [...semanticRows, ...lexicalRows]) {
    if (!rowsByChunkId.has(row.id)) rowsByChunkId.set(row.id, row);
  }
  const lexicalScores = new Map(lexicalRows.map((row) => [row.id, row.score]));
  const semanticScores = new Map(
    semanticRows.map((row) => [row.id, row.score]),
  );

  const fusedRankings = reciprocalRankFusion(
    {
      lexical: lexicalRows.map((row) => ({ id: row.id })),
      semantic: semanticRows.map((row) => ({ id: row.id })),
    },
    config.search.rrfK,
  );

  const passageCountByDocument = new Map<number, number>();
  const passages: Passage[] = [];
  for (const fusedResult of fusedRankings) {
    const row = rowsByChunkId.get(fusedResult.id)!;
    const documentPassageCount =
      passageCountByDocument.get(row.document_id) ?? 0;
    if (documentPassageCount >= options.maxPerDocument) continue;
    passageCountByDocument.set(row.document_id, documentPassageCount + 1);
    passages.push({
      chunkId: row.id,
      documentId: row.document_id,
      sourceId: row.source_id,
      filename: row.filename,
      documentType: row.document_type,
      versionId: row.document_version_id,
      page: row.page_number,
      chunkIndex: row.chunk_index,
      content: row.content,
      score: fusedResult.score,
      matchedBy: fusedResult.matchedBy,
      raw: {
        lexical: lexicalScores.get(fusedResult.id),
        semantic: semanticScores.get(fusedResult.id),
      },
    });
    if (passages.length >= options.limit) break;
  }
  return { passages, warnings };
}
