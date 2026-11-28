// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { ToolError } from "../util/errors.js";
import type { DocRow } from "./documents.js";

export interface VersionText {
  versionId: number;
  version: string;
  status: string;
  sha256: string;
  pageCount: number;
  pages: string[];
  /** true when rebuilt from chunks because the full-text cache is gone (overlaps may repeat text) */
  approximate: boolean;
  cachedAt: Date | null;
  expiresAt: Date | null;
}

export async function loadVersionText(
  document: DocRow,
  versionId?: number,
): Promise<VersionText> {
  const { rows } =
    versionId !== undefined
      ? await pool.query(
          "SELECT * FROM document_versions WHERE id = $1 AND document_id = $2",
          [versionId, document.id],
        )
      : await pool.query(
          `SELECT * FROM document_versions WHERE document_id = $1 AND status = 'active'`,
          [document.id],
        );
  const versionRecord = rows[0];
  if (!versionRecord) {
    throw new ToolError(
      "NOT_FOUND",
      versionId !== undefined
        ? "Version not found for this document"
        : "Document has no active version",
      404,
    );
  }

  // Reading extends retention: repeated access keeps the text cache alive.
  const cache = await pool.query(
    `UPDATE document_content_cache
        SET last_accessed_at = now(), expires_at = GREATEST(expires_at, now() + make_interval(days => $2))
      WHERE document_version_id = $1
      RETURNING extracted_text, cached_at, expires_at`,
    [versionRecord.id, config.cache.minRetentionDays],
  );
  const versionMetadata = {
    versionId: versionRecord.id as number,
    version: versionRecord.version as string,
    status: versionRecord.status as string,
    sha256: versionRecord.sha256 as string,
    pageCount: versionRecord.page_count as number,
  };

  const cachedText = cache.rows[0];
  if (cachedText) {
    return {
      ...versionMetadata,
      pages: (cachedText.extracted_text as string).split("\f"),
      approximate: false,
      cachedAt: cachedText.cached_at,
      expiresAt: cachedText.expires_at,
    };
  }

  // Cache expired: chunks are permanent, so we can still serve (approximate) page text.
  const chunks = await pool.query(
    `SELECT page_number, content FROM document_chunks WHERE document_version_id = $1 ORDER BY chunk_index`,
    [versionRecord.id],
  );
  const pages: string[] = Array.from(
    { length: versionMetadata.pageCount },
    () => "",
  );
  for (const chunk of chunks.rows) {
    const pageIndex = (chunk.page_number as number) - 1;
    pages[pageIndex] = pages[pageIndex]
      ? `${pages[pageIndex]}\n${chunk.content}`
      : (chunk.content as string);
  }
  return {
    ...versionMetadata,
    pages,
    approximate: true,
    cachedAt: null,
    expiresAt: null,
  };
}
