// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { z } from "zod";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { logger } from "../logger.js";
import { accessPolicy } from "../security/access.js";
import { getSource } from "../sources/index.js";
import { loadVersionText } from "../retrieval/content.js";
import {
  findDocument,
  resolveDocument,
  type DocRef,
} from "../retrieval/documents.js";
import { filtersSchema } from "../retrieval/filters.js";
import { searchPassages } from "../retrieval/search.js";
import { findSimilarDocuments } from "../retrieval/similar.js";
import { ToolError } from "../util/errors.js";
import { diffDocuments } from "../util/diff.js";

export interface ToolContext {
  actor: string | null;
  touched: Set<number>;
  resultCount?: number;
}

interface AnyTool {
  name: string;
  description: string;
  schema: z.ZodType;
  handler: (toolArguments: any, toolContext: ToolContext) => Promise<unknown>;
}

function defineTool<S extends z.ZodType>(toolDefinition: {
  name: string;
  description: string;
  schema: S;
  handler: (
    toolArguments: z.output<S>,
    toolContext: ToolContext,
  ) => Promise<unknown>;
}): AnyTool {
  return toolDefinition as unknown as AnyTool;
}

// ---- shared schema pieces ------------------------------------------------------------------------
const referenceShape = {
  document_id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Internal document id (as returned by search results)"),
  source_id: z
    .string()
    .min(1)
    .optional()
    .describe("Document identifier in the original system"),
};
const hasDocumentReference = (reference: {
  document_id?: number;
  source_id?: string;
}) => reference.document_id !== undefined || reference.source_id !== undefined;
const DOCUMENT_REFERENCE_MESSAGE = {
  message: "Provide document_id or source_id",
};
const versionReferenceShape = {
  version_id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("A specific version id (default: the active version)"),
};

const citation = (
  document: {
    id?: number;
    documentId?: number;
    source_id?: string;
    sourceId?: string;
    filename: string;
  },
  page?: number,
) => ({
  document_id: document.documentId ?? document.id,
  source_id: document.sourceId ?? document.source_id,
  filename: document.filename,
  ...(page !== undefined ? { page } : {}),
});

const toIsoString = (date: Date | null | undefined) =>
  date ? date.toISOString() : null;

// ---- tools ---------------------------------------------------------------------------------------
const tools: AnyTool[] = [
  defineTool({
    name: "search_documents",
    description:
      "Search indexed PDF documents by metadata and content. Hybrid mode combines exact keyword matching " +
      "(identifiers, project numbers, material specs) with semantic similarity (natural-language questions). " +
      "Returns ranked passages with page references. Documents that are not indexed yet cannot appear in " +
      "`results`; catalog filename matches are listed in `unindexed_matches` and are indexed on demand when you " +
      "call get_document_content / get_document_page with their source_id.",
    schema: z.object({
      query: z
        .string()
        .min(1)
        .max(2000)
        .describe("Keywords, identifiers or a natural-language question"),
      mode: z.enum(["hybrid", "lexical", "semantic"]).default("hybrid"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(10)
        .describe("Maximum passages to return"),
      max_per_document: z
        .number()
        .int()
        .min(1)
        .max(10)
        .default(3)
        .describe("Cap passages from a single document"),
      filters: filtersSchema.optional(),
      include_unindexed: z
        .boolean()
        .default(true)
        .describe(
          "Also list filename matches from the source catalog that are not indexed yet",
        ),
    }),
    async handler(toolArguments, toolContext) {
      const { passages, warnings } = await searchPassages({
        query: toolArguments.query,
        mode: toolArguments.mode,
        limit: toolArguments.limit,
        maxPerDocument: toolArguments.max_per_document,
        filters: toolArguments.filters,
      });
      const allowed = new Set(
        await accessPolicy.filterDocumentIds(toolContext.actor, [
          ...new Set(passages.map((passage) => passage.documentId)),
        ]),
      );
      const visible = passages.filter((passage) =>
        allowed.has(passage.documentId),
      );
      visible.forEach((passage) => toolContext.touched.add(passage.documentId));
      toolContext.resultCount = visible.length;

      let unindexed: {
        source_id: string;
        filename: string;
        document_type: string | null;
        updated_at: string | null;
      }[] = [];
      const source = getSource();
      if (toolArguments.include_unindexed && source) {
        try {
          const catalogEntries = await source.searchCatalog(
            toolArguments.query,
            10,
          );
          if (catalogEntries.length) {
            const indexedSources = await pool.query(
              `SELECT d.source_id FROM documents d JOIN document_versions v ON v.document_id = d.id AND v.status = 'active'
                WHERE d.source_id = ANY($1::text[])`,
              [catalogEntries.map((entry) => entry.sourceId)],
            );
            const indexedSourceIds = new Set(
              indexedSources.rows.map((row) => row.source_id as string),
            );
            unindexed = catalogEntries
              .filter((entry) => !indexedSourceIds.has(entry.sourceId))
              .map((entry) => ({
                source_id: entry.sourceId,
                filename: entry.filename,
                document_type: entry.documentType,
                updated_at: toIsoString(entry.updatedAt),
              }));
          }
        } catch (error) {
          logger.warn({ err: error }, "catalog lookup failed");
          warnings.push(
            "Source catalog lookup failed; only indexed documents were searched.",
          );
        }
      }

      return {
        results: visible.map((passage, index) => ({
          rank: index + 1,
          score: Number(passage.score.toFixed(5)),
          matched_by: passage.matchedBy,
          passage: {
            text: passage.content,
            page: passage.page,
            chunk_index: passage.chunkIndex,
          },
          document: {
            document_id: passage.documentId,
            source_id: passage.sourceId,
            filename: passage.filename,
            document_type: passage.documentType,
            version_id: passage.versionId,
          },
          citation: citation(passage, passage.page),
        })),
        unindexed_matches: unindexed,
        warnings,
        coverage:
          config.mode === "standalone"
            ? "All documents in this knowledge base are indexed."
            : "Only already-indexed documents are searched. Use unindexed_matches or get_document_content(source_id) to index more on demand.",
      };
    },
  }),

  defineTool({
    name: "search_similar_documents",
    description:
      "Find documents conceptually similar to a reference document (give document_id or source_id) or to a free-text " +
      'description. Useful for "find blueprints like this one". A reference document that is not indexed yet is indexed on demand.',
    schema: z
      .object({
        ...referenceShape,
        text: z
          .string()
          .min(1)
          .max(4000)
          .optional()
          .describe("Describe the kind of document instead of naming one"),
        limit: z.number().int().min(1).max(25).default(10),
        filters: filtersSchema.optional(),
      })
      .refine(
        (reference) =>
          hasDocumentReference(reference) || reference.text !== undefined,
        { message: "Provide document_id, source_id or text" },
      ),
    async handler(toolArguments, toolContext) {
      let documentId: number | undefined;
      if (hasDocumentReference(toolArguments)) {
        const document = await resolveDocument(toolArguments, {
          actor: toolContext.actor,
        });
        documentId = document.id;
        toolContext.touched.add(document.id);
      }
      const similarDocuments = await findSimilarDocuments({
        documentId,
        text: documentId === undefined ? toolArguments.text : undefined,
        limit: toolArguments.limit,
        filters: toolArguments.filters,
      });
      const allowed = new Set(
        await accessPolicy.filterDocumentIds(
          toolContext.actor,
          similarDocuments.map((document) => document.documentId),
        ),
      );
      const visible = similarDocuments.filter((document) =>
        allowed.has(document.documentId),
      );
      visible.forEach((document) =>
        toolContext.touched.add(document.documentId),
      );
      toolContext.resultCount = visible.length;
      return {
        results: visible.map((document, index) => ({
          rank: index + 1,
          similarity: Number(document.similarity.toFixed(4)),
          matching_chunks: document.matchingChunks,
          document: {
            document_id: document.documentId,
            source_id: document.sourceId,
            filename: document.filename,
            document_type: document.documentType,
          },
          best_passage: {
            text: document.bestPassage.text,
            page: document.bestPassage.page,
          },
          citation: citation(document, document.bestPassage.page),
        })),
      };
    },
  }),

  defineTool({
    name: "get_document_metadata",
    description:
      "Get a document's attributes and version history. Does not trigger indexing: for a document that exists in the " +
      "source system but is not indexed yet it returns the source record with indexed=false.",
    schema: z
      .object(referenceShape)
      .refine(hasDocumentReference, DOCUMENT_REFERENCE_MESSAGE),
    async handler(toolArguments, toolContext) {
      let document;
      try {
        document = await resolveDocument(toolArguments, {
          actor: toolContext.actor,
          ensure: false,
        });
      } catch (error) {
        const source = getSource();
        if (
          error instanceof ToolError &&
          error.code === "NOT_FOUND" &&
          source &&
          toolArguments.source_id
        ) {
          const sourceMetadata = await source.getMetadata(
            toolArguments.source_id,
          );
          if (sourceMetadata) {
            return {
              indexed: false,
              source_record: {
                source_id: sourceMetadata.sourceId,
                filename: sourceMetadata.filename,
                document_type: sourceMetadata.documentType,
                updated_at: toIsoString(sourceMetadata.updatedAt),
                version: sourceMetadata.version,
                metadata: sourceMetadata.metadata,
              },
            };
          }
        }
        throw error;
      }
      toolContext.touched.add(document.id);
      const versions = await pool.query(
        `SELECT v.id, v.version, v.status, v.sha256, v.page_count, v.byte_size, v.extraction_method, v.indexed_at,
                (SELECT count(*) FROM document_chunks c WHERE c.document_version_id = v.id) AS chunks
           FROM document_versions v WHERE v.document_id = $1 ORDER BY v.id DESC`,
        [document.id],
      );
      return {
        indexed: versions.rows.some(
          (versionRecord) => versionRecord.status === "active",
        ),
        document: {
          document_id: document.id,
          source_id: document.source_id,
          filename: document.filename,
          document_type: document.document_type,
          sha256: document.sha256,
          source_updated_at: toIsoString(document.source_updated_at),
          created_at: toIsoString(document.created_at),
          access_count: document.access_count,
          metadata: document.metadata,
        },
        versions: versions.rows.map((versionRecord) => ({
          version_id: versionRecord.id,
          version: versionRecord.version,
          status: versionRecord.status,
          sha256: versionRecord.sha256,
          pages: versionRecord.page_count,
          bytes: versionRecord.byte_size,
          extraction_method: versionRecord.extraction_method,
          indexed_at: toIsoString(versionRecord.indexed_at),
          chunks: versionRecord.chunks,
        })),
      };
    },
  }),

  defineTool({
    name: "get_document_content",
    description:
      "Retrieve the extracted text of a document (active version by default), with [page N] markers. Triggers on-demand " +
      "indexing when the document is not indexed yet. Text is returned in slices: pass next_offset as offset to continue. " +
      "Prefer search_documents + get_document_page when you only need specific passages.",
    schema: z
      .object({
        ...referenceShape,
        ...versionReferenceShape,
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Character offset to start from"),
        max_chars: z.number().int().min(500).max(100000).default(20000),
      })
      .refine(hasDocumentReference, DOCUMENT_REFERENCE_MESSAGE),
    async handler(toolArguments, toolContext) {
      const document = await resolveDocument(toolArguments, {
        actor: toolContext.actor,
        needCache: toolArguments.version_id === undefined,
      });
      toolContext.touched.add(document.id);
      const versionText = await loadVersionText(
        document,
        toolArguments.version_id,
      );
      const fullText = versionText.pages
        .map((pageText, pageIndex) => `[page ${pageIndex + 1}]\n${pageText}`)
        .join("\n\n");
      const text = fullText.slice(
        toolArguments.offset,
        toolArguments.offset + toolArguments.max_chars,
      );
      const endOffset = toolArguments.offset + text.length;
      toolContext.resultCount = 1;
      return {
        document: citation(document),
        version: {
          version_id: versionText.versionId,
          version: versionText.version,
          status: versionText.status,
        },
        page_count: versionText.pageCount,
        approximate: versionText.approximate,
        total_chars: fullText.length,
        offset: toolArguments.offset,
        next_offset: endOffset < fullText.length ? endOffset : null,
        text,
      };
    },
  }),

  defineTool({
    name: "get_document_page",
    description:
      "Retrieve the text of one page of a document. Triggers on-demand indexing when needed.",
    schema: z
      .object({
        ...referenceShape,
        ...versionReferenceShape,
        page: z.number().int().min(1).describe("1-based page number"),
      })
      .refine(hasDocumentReference, DOCUMENT_REFERENCE_MESSAGE),
    async handler(toolArguments, toolContext) {
      const document = await resolveDocument(toolArguments, {
        actor: toolContext.actor,
        needCache: toolArguments.version_id === undefined,
      });
      toolContext.touched.add(document.id);
      const versionText = await loadVersionText(
        document,
        toolArguments.version_id,
      );
      if (toolArguments.page > versionText.pages.length) {
        throw new ToolError(
          "INVALID_ARGUMENT",
          `Page ${toolArguments.page} is out of range; the document has ${versionText.pages.length} pages`,
        );
      }
      toolContext.resultCount = 1;
      return {
        citation: citation(document, toolArguments.page),
        version: {
          version_id: versionText.versionId,
          version: versionText.version,
          status: versionText.status,
        },
        page: toolArguments.page,
        page_count: versionText.pages.length,
        approximate: versionText.approximate,
        text: versionText.pages[toolArguments.page - 1],
      };
    },
  }),

  defineTool({
    name: "compare_documents",
    description:
      "Compare two documents, or two versions of one document, page by page. Returns changed pages and the removed/added " +
      "lines. Older versions are only comparable while their text cache is retained (min. 30 days after last access).",
    schema: z.object({
      a: z
        .object({ ...referenceShape, ...versionReferenceShape })
        .refine(hasDocumentReference, DOCUMENT_REFERENCE_MESSAGE),
      b: z
        .object({ ...referenceShape, ...versionReferenceShape })
        .refine(hasDocumentReference, DOCUMENT_REFERENCE_MESSAGE),
      max_hunks: z.number().int().min(1).max(200).default(40),
    }),
    async handler(toolArguments, toolContext) {
      const loadDocumentVersion = async (documentReference: {
        document_id?: number;
        source_id?: string;
        version_id?: number;
      }) => {
        const document = await resolveDocument(documentReference as DocRef, {
          actor: toolContext.actor,
          needCache: documentReference.version_id === undefined,
        });
        toolContext.touched.add(document.id);
        return {
          document,
          versionText: await loadVersionText(
            document,
            documentReference.version_id,
          ),
        };
      };
      const originalDocument = await loadDocumentVersion(toolArguments.a);
      const revisedDocument = await loadDocumentVersion(toolArguments.b);
      if (
        originalDocument.versionText.versionId ===
        revisedDocument.versionText.versionId
      ) {
        throw new ToolError(
          "INVALID_ARGUMENT",
          "Both sides resolve to the same version",
        );
      }
      const documentDiff = diffDocuments(
        originalDocument.versionText.pages,
        revisedDocument.versionText.pages,
        toolArguments.max_hunks,
      );
      toolContext.resultCount = documentDiff.changedPages.length;
      const describeDocumentVersion = (
        loadedDocument: typeof originalDocument,
      ) => ({
        ...citation(loadedDocument.document),
        version_id: loadedDocument.versionText.versionId,
        version: loadedDocument.versionText.version,
        status: loadedDocument.versionText.status,
        approximate: loadedDocument.versionText.approximate,
      });
      return {
        a: describeDocumentVersion(originalDocument),
        b: describeDocumentVersion(revisedDocument),
        summary: {
          pages_a: documentDiff.pagesA,
          pages_b: documentDiff.pagesB,
          identical_pages: documentDiff.identicalPages,
          changed_pages: documentDiff.changedPages,
          line_similarity: Number(documentDiff.similarity.toFixed(4)),
        },
        changes: documentDiff.hunks,
        truncated: documentDiff.truncated,
      };
    },
  }),

  defineTool({
    name: "get_document_status",
    description:
      "Check indexing and cache status of a document: not_indexed | queued | indexing | indexed | failed, its versions, chunk " +
      "count, text-cache expiry, and whether the source record changed since indexing. Never triggers indexing.",
    schema: z
      .object(referenceShape)
      .refine(hasDocumentReference, DOCUMENT_REFERENCE_MESSAGE),
    async handler(toolArguments, toolContext) {
      const document = await findDocument(toolArguments);
      const sourceId = document?.source_id ?? toolArguments.source_id;
      if (
        document &&
        !(await accessPolicy.canRead(toolContext.actor, {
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
      if (!document && (config.mode === "standalone" || !sourceId)) {
        throw new ToolError("NOT_FOUND", "Document not found", 404);
      }

      const latestJob = sourceId
        ? (
            await pool.query(
              `SELECT id, status, reason, attempts, error, created_at, finished_at FROM ingestion_jobs WHERE source_id = $1 ORDER BY id DESC LIMIT 1`,
              [sourceId],
            )
          ).rows[0]
        : undefined;

      let activeVersion: Record<string, unknown> | undefined;
      let cacheStatus: Record<string, unknown> = { cached: false };
      if (document) {
        toolContext.touched.add(document.id);
        const activeVersionResult = await pool.query(
          `SELECT v.id, v.version, v.page_count, v.indexed_at, v.embedding_model,
                  (SELECT count(*) FROM document_chunks c WHERE c.document_version_id = v.id) AS chunks,
                  c.cached_at, c.last_accessed_at, c.expires_at
             FROM document_versions v LEFT JOIN document_content_cache c ON c.document_version_id = v.id
            WHERE v.document_id = $1 AND v.status = 'active'`,
          [document.id],
        );
        const activeVersionRow = activeVersionResult.rows[0];
        if (activeVersionRow) {
          activeVersion = {
            version_id: activeVersionRow.id,
            version: activeVersionRow.version,
            pages: activeVersionRow.page_count,
            chunks: activeVersionRow.chunks,
            indexed_at: toIsoString(activeVersionRow.indexed_at),
            embedding_model: activeVersionRow.embedding_model,
          };
          cacheStatus = activeVersionRow.cached_at
            ? {
                cached: true,
                cached_at: toIsoString(activeVersionRow.cached_at),
                last_accessed_at: toIsoString(
                  activeVersionRow.last_accessed_at,
                ),
                expires_at: toIsoString(activeVersionRow.expires_at),
              }
            : {
                cached: false,
                note: "Text cache expired; it is rebuilt on the next content request. Search is unaffected.",
              };
        }
      }

      let indexingState: string;
      if (latestJob?.status === "running") indexingState = "indexing";
      else if (latestJob?.status === "queued") indexingState = "queued";
      else if (activeVersion) indexingState = "indexed";
      else if (latestJob?.status === "failed") indexingState = "failed";
      else indexingState = "not_indexed";

      let sourceStatus: Record<string, unknown> | undefined;
      const documentSource = getSource();
      if (documentSource && sourceId) {
        try {
          const sourceMetadata = await documentSource.getMetadata(sourceId);
          sourceStatus = {
            exists: !!sourceMetadata,
            updated_at: toIsoString(sourceMetadata?.updatedAt),
            changed_since_indexed: !!(
              sourceMetadata?.updatedAt &&
              document &&
              (!document.source_updated_at ||
                sourceMetadata.updatedAt > document.source_updated_at)
            ),
          };
        } catch (error) {
          logger.warn({ err: error }, "source status lookup failed");
          sourceStatus = { error: "source database unreachable" };
        }
      }
      return {
        state: indexingState,
        document_id: document?.id ?? null,
        source_id: sourceId,
        active_version: activeVersion ?? null,
        cache: cacheStatus,
        last_job: latestJob
          ? {
              status: latestJob.status,
              reason: latestJob.reason,
              attempts: latestJob.attempts,
              error: latestJob.error,
              created_at: toIsoString(latestJob.created_at),
              finished_at: toIsoString(latestJob.finished_at),
            }
          : null,
        source: sourceStatus ?? null,
        mode: config.mode,
      };
    },
  }),
];

// ---- registry --------------------------------------------------------------------------------------
const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));

export function toolManifest(format: "anthropic" | "openai" = "anthropic") {
  return tools.map((tool) => {
    const { $schema: _schemaMetadata, ...schema } = z.toJSONSchema(
      tool.schema,
      {
        io: "input",
      },
    ) as Record<string, unknown>;
    return format === "openai"
      ? {
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: schema,
          },
        }
      : {
          name: tool.name,
          description: tool.description,
          input_schema: schema,
        };
  });
}

export async function runTool(
  name: string,
  rawArguments: unknown,
  actor: string | null,
): Promise<unknown> {
  const tool = toolsByName.get(name);
  if (!tool) throw new ToolError("UNKNOWN_TOOL", `Unknown tool "${name}"`, 404);
  const parsedArguments = tool.schema.safeParse(rawArguments ?? {});
  if (!parsedArguments.success) {
    throw new ToolError(
      "INVALID_ARGUMENT",
      parsedArguments.error.issues
        .map(
          (issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`,
        )
        .join("; "),
    );
  }
  const toolContext: ToolContext = { actor, touched: new Set() };
  const startedAt = Date.now();
  let errorMessage: string | null = null;
  try {
    const toolResult = await tool.handler(parsedArguments.data, toolContext);
    if (toolContext.touched.size > 0) {
      pool
        .query(
          `UPDATE documents SET access_count = access_count + 1, last_accessed_at = now() WHERE id = ANY($1::bigint[])`,
          [[...toolContext.touched]],
        )
        .catch((error) =>
          logger.warn({ err: error }, "usage statistics update failed"),
        );
    }
    return toolResult;
  } catch (error) {
    errorMessage =
      error instanceof Error
        ? `${(error as ToolError).code ?? "ERROR"}: ${error.message}`
        : String(error);
    throw error;
  } finally {
    pool
      .query(
        `INSERT INTO audit_log (actor, tool, args, document_ids, result_count, duration_ms, error)
         VALUES ($1, $2, $3::jsonb, $4::bigint[], $5, $6, $7)`,
        [
          actor,
          name,
          JSON.stringify(rawArguments ?? {}),
          [...toolContext.touched],
          toolContext.resultCount ?? null,
          Date.now() - startedAt,
          errorMessage,
        ],
      )
      .catch((error) => logger.warn({ err: error }, "audit log write failed"));
  }
}
