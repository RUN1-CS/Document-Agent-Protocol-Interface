// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { z } from "zod";
import { escapeLike } from "../util/misc.js";

const isoDate = z
  .string()
  .refine((dateValue) => !Number.isNaN(Date.parse(dateValue)), {
    message: "must be an ISO-8601 date or datetime",
  });

export const filtersSchema = z
  .object({
    document_type: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe('Exact document type(s), e.g. "blueprint"'),
    source_ids: z
      .array(z.string())
      .max(1000)
      .optional()
      .describe("Restrict to these source ids"),
    filename_contains: z
      .string()
      .max(200)
      .optional()
      .describe("Case-insensitive substring of the file name"),
    updated_after: isoDate
      .optional()
      .describe("Only documents whose source timestamp is >= this ISO date"),
    updated_before: isoDate
      .optional()
      .describe("Only documents whose source timestamp is <= this ISO date"),
    metadata: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("JSONB containment filter on document metadata"),
  })
  .describe("Metadata filters applied before ranking");

export type SearchFilters = z.infer<typeof filtersSchema>;

/**
 * SQL fragment (leading " AND ...") filtering the `documents` table aliased as `d`.
 * Placeholders start at $startIndex.
 */
export function buildFilters(
  filters: SearchFilters | undefined,
  startIndex: number,
): { sql: string; params: unknown[] } {
  const conditions: string[] = [];
  const parameters: unknown[] = [];
  const addParameter = (value: unknown) => {
    parameters.push(value);
    return `$${startIndex + parameters.length - 1}`;
  };
  if (filters) {
    if (filters.document_type !== undefined) {
      const documentTypes = Array.isArray(filters.document_type)
        ? filters.document_type
        : [filters.document_type];
      conditions.push(
        `d.document_type = ANY(${addParameter(documentTypes)}::text[])`,
      );
    }
    if (filters.source_ids?.length) {
      conditions.push(
        `d.source_id = ANY(${addParameter(filters.source_ids)}::text[])`,
      );
    }
    if (filters.filename_contains) {
      conditions.push(
        `d.filename ILIKE ${addParameter(`%${escapeLike(filters.filename_contains)}%`)}`,
      );
    }
    if (filters.updated_after) {
      conditions.push(
        `d.source_updated_at >= ${addParameter(new Date(filters.updated_after))}`,
      );
    }
    if (filters.updated_before) {
      conditions.push(
        `d.source_updated_at <= ${addParameter(new Date(filters.updated_before))}`,
      );
    }
    if (filters.metadata && Object.keys(filters.metadata).length > 0) {
      conditions.push(
        `d.metadata @> ${addParameter(JSON.stringify(filters.metadata))}::jsonb`,
      );
    }
  }
  return {
    sql: conditions.length ? ` AND ${conditions.join(" AND ")}` : "",
    params: parameters,
  };
}
