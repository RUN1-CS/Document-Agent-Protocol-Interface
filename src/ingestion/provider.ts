// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { getSource } from "../sources/index.js";
import { PermanentIngestError } from "../util/errors.js";
import type { IngestInput } from "./ingest.js";

/**
 * Where do the PDF bytes come from for an already-known source id?
 *  - lazy / priority: the legacy MariaDB (read-only)
 *  - standalone:      the original stored in Postgres at upload time
 */
export async function loadForIngestion(
  sourceId: string,
): Promise<Omit<IngestInput, "force" | "storeOriginal">> {
  if (config.mode === "standalone") {
    const { rows } = await pool.query(
      `SELECT d.source_id, d.filename, d.document_type, d.metadata, d.source_updated_at, v.version, f.content
         FROM documents d
         JOIN document_versions v ON v.document_id = d.id AND v.status = 'active'
         JOIN document_files f ON f.document_version_id = v.id
        WHERE d.source_id = $1`,
      [sourceId],
    );
    const storedDocument = rows[0];
    if (!storedDocument)
      throw new PermanentIngestError(`No stored original for ${sourceId}`);
    return {
      sourceId: storedDocument.source_id,
      filename: storedDocument.filename,
      documentType: storedDocument.document_type,
      metadata: storedDocument.metadata,
      sourceUpdatedAt: storedDocument.source_updated_at,
      versionLabel: storedDocument.version,
      bytes: storedDocument.content,
    };
  }

  const documentSource = getSource();
  if (!documentSource) throw new Error("No source configured");
  const sourceDocument = await documentSource.fetch(sourceId);
  if (!sourceDocument) {
    throw new PermanentIngestError(
      `Record ${sourceId} not found in the source database`,
    );
  }
  return {
    sourceId: sourceDocument.sourceId,
    filename: sourceDocument.filename,
    documentType: sourceDocument.documentType,
    metadata: sourceDocument.metadata,
    sourceUpdatedAt: sourceDocument.updatedAt,
    versionLabel: sourceDocument.version,
    bytes: sourceDocument.bytes,
  };
}
