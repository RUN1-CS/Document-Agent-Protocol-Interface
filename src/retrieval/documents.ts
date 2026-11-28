// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { ensureIndexed } from "../ingestion/ensure.js";
import { accessPolicy } from "../security/access.js";
import { getSource } from "../sources/index.js";
import { ToolError } from "../util/errors.js";

export interface DocRow {
  id: number;
  source_id: string;
  filename: string;
  document_type: string | null;
  sha256: string | null;
  source_updated_at: Date | null;
  last_synced_at: Date | null;
  last_accessed_at: Date | null;
  access_count: number;
  created_at: Date;
  metadata: Record<string, unknown>;
}

export interface DocRef {
  document_id?: number;
  source_id?: string;
}

export async function findDocument(
  documentReference: DocRef,
): Promise<DocRow | null> {
  const { rows } =
    documentReference.document_id !== undefined
      ? await pool.query("SELECT * FROM documents WHERE id = $1", [
          documentReference.document_id,
        ])
      : await pool.query("SELECT * FROM documents WHERE source_id = $1", [
          documentReference.source_id,
        ]);
  return (rows[0] as DocRow | undefined) ?? null;
}

/**
 * Resolve a document reference for a tool call.
 *
 * In lazy / priority mode this IS the lazy migration: an unknown (or changed) source document is
 * pulled from the legacy DB, indexed and only then returned. Pass ensure:false for read-only lookups.
 */
export async function resolveDocument(
  documentReference: DocRef,
  options: { actor: string | null; ensure?: boolean; needCache?: boolean },
): Promise<DocRow> {
  let document = await findDocument(documentReference);
  const sourceId = document?.source_id ?? documentReference.source_id;
  const source = getSource();

  if (options.ensure !== false && sourceId) {
    if (!document) {
      if (!source) throw new ToolError("NOT_FOUND", "Document not found", 404);
      // Cheap existence check against the legacy catalog before queueing any work.
      if (!(await source.getMetadata(sourceId))) {
        throw new ToolError(
          "NOT_FOUND",
          `No document ${sourceId} in the source database`,
          404,
        );
      }
    }
    if (document || source) {
      const indexingState = await ensureIndexed(sourceId, {
        needCache: options.needCache,
        checkStale: config.mode !== "standalone",
      });
      if (indexingState.state === "indexing") {
        throw new ToolError(
          "INDEXING",
          "The document is being indexed. Retry shortly.",
          202,
          { retry_after_seconds: 10, job_id: indexingState.jobId },
        );
      }
      if (indexingState.state === "failed") {
        throw new ToolError(
          "INDEXING_FAILED",
          `Indexing failed: ${indexingState.error}`,
          502,
          { job_id: indexingState.jobId },
        );
      }
      document = await findDocument(
        documentReference.document_id !== undefined
          ? documentReference
          : { source_id: sourceId },
      );
    }
  }

  if (!document) throw new ToolError("NOT_FOUND", "Document not found", 404);
  if (
    !(await accessPolicy.canRead(options.actor, {
      id: document.id,
      source_id: document.source_id,
      document_type: document.document_type,
    }))
  ) {
    throw new ToolError(
      "FORBIDDEN",
      "You do not have access to this document",
      403,
    );
  }
  return document;
}
