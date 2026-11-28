// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

export interface SourceRecordMeta {
  sourceId: string;
  filename: string;
  documentType: string | null;
  updatedAt: Date | null;
  version: string | null;
  metadata: Record<string, unknown>;
}

export interface SourceDocument extends SourceRecordMeta {
  bytes: Buffer;
}

/** Read-only view of the legacy system. The legacy database is never written to. */
export interface DocumentSource {
  readonly kind: string;
  /** True when a timestamp column is configured (cheap change detection). */
  readonly hasUpdatedColumn: boolean;
  getMetadata(sourceId: string): Promise<SourceRecordMeta | null>;
  /** Returns null when the record is missing or has no readable PDF. */
  fetch(sourceId: string): Promise<SourceDocument | null>;
  /** Filename / id lookup in the legacy catalog, for documents that are not indexed yet. */
  searchCatalog(text: string, limit: number): Promise<SourceRecordMeta[]>;
  /** Ids + timestamps with updated >= since, newest first (priority mode). */
  listUpdatedSince(
    since: Date,
    offset: number,
    limit: number,
  ): Promise<{ sourceId: string; updatedAt: Date }[]>;
  close(): Promise<void>;
}
