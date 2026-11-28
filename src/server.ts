// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import multipart from "@fastify/multipart";
import Fastify, { type FastifyRequest } from "fastify";
import { config } from "./config.js";
import { assertEmbeddingDimension, migrate } from "./db/migrate.js";
import { pool } from "./db/pool.js";
import { probeEmbeddings } from "./embeddings/index.js";
import { ingestDocument } from "./ingestion/ingest.js";
import { enqueue, PRIORITY } from "./ingestion/queue.js";
import { logger } from "./logger.js";
import { closeSource } from "./sources/index.js";
import { runTool, toolManifest } from "./tools/index.js";
import { PermanentIngestError, ToolError } from "./util/errors.js";
import { looksLikePdf, safeEqual, sha256Hex } from "./util/misc.js";

const app = Fastify({ loggerInstance: logger, bodyLimit: 5 * 1024 * 1024 });
await app.register(multipart, {
  limits: { fileSize: config.ingestion.maxPdfBytes, files: 1 },
});

const actorOf = (request: FastifyRequest): string | null => {
  const userIdHeader = request.headers["x-user-id"];
  return typeof userIdHeader === "string" && userIdHeader.trim()
    ? userIdHeader.trim().slice(0, 200)
    : null;
};

// ---- auth (shared bearer key; /health stays open for container health checks) --------------------
app.addHook("onRequest", async (request, reply) => {
  if (!config.apiKey || request.url === "/health") return;
  const authorizationHeader = request.headers.authorization ?? "";
  if (
    !authorizationHeader.startsWith("Bearer ") ||
    !safeEqual(authorizationHeader.slice(7), config.apiKey)
  ) {
    return reply.code(401).send({
      error: {
        code: "UNAUTHORIZED",
        message: "Missing or invalid bearer token",
      },
    });
  }
});

app.setErrorHandler((error: any, request, reply) => {
  if (error instanceof ToolError) {
    return reply.code(error.httpStatus).send({
      error: { code: error.code, message: error.message, ...error.details },
    });
  }
  if (error instanceof PermanentIngestError) {
    return reply.code(422).send({
      error: { code: "UNPROCESSABLE_DOCUMENT", message: error.message },
    });
  }
  if (typeof error.statusCode === "number" && error.statusCode < 500) {
    return reply.code(error.statusCode).send({
      error: { code: error.code ?? "BAD_REQUEST", message: error.message },
    });
  }
  request.log.error({ err: error }, "unhandled error");
  return reply
    .code(500)
    .send({ error: { code: "INTERNAL", message: "Internal error" } });
});

// ---- operational ----------------------------------------------------------------------------------
app.get("/health", async () => {
  await pool.query("SELECT 1");
  return { status: "ok" };
});

app.get("/status", async () => {
  const querySingleRow = async (sql: string) =>
    (await pool.query(sql)).rows[0] as Record<string, number>;
  const documentCounts = await querySingleRow(
    `SELECT count(*)::int AS documents FROM documents`,
  );
  const indexedVersionCounts = await querySingleRow(
    `SELECT count(*)::int AS indexed FROM document_versions WHERE status = 'active'`,
  );
  const activeChunkCounts = await querySingleRow(
    `SELECT count(*)::int AS chunks FROM document_chunks WHERE is_active`,
  );
  const cachedTextCounts = await querySingleRow(
    `SELECT count(*)::int AS cached FROM document_content_cache WHERE expires_at >= now()`,
  );
  const jobCounts = (
    await pool.query(
      `SELECT status, count(*)::int AS n FROM ingestion_jobs GROUP BY status`,
    )
  ).rows;
  return {
    mode: config.mode,
    priority:
      config.mode === "priority"
        ? {
            column: config.source?.updatedColumn,
            window_days: config.priority.windowDays,
          }
        : undefined,
    embedding: {
      provider: config.embeddings.provider,
      model: config.embeddings.model,
      dim: config.embeddings.dim,
    },
    ...documentCounts,
    indexed_documents: indexedVersionCounts.indexed,
    active_chunks: activeChunkCounts.chunks,
    cached_texts: cachedTextCounts.cached,
    jobs: Object.fromEntries(
      jobCounts.map((jobCount) => [jobCount.status, jobCount.n]),
    ),
  };
});

// ---- agent tools ----------------------------------------------------------------------------------
app.get("/tools", async (request) => {
  const format =
    (request.query as { format?: string }).format === "openai"
      ? "openai"
      : "anthropic";
  return { tools: toolManifest(format) };
});

app.post<{ Params: { name: string } }>("/tools/:name", async (request) => {
  return {
    result: await runTool(request.params.name, request.body, actorOf(request)),
  };
});

// ---- indexing -------------------------------------------------------------------------------------
app.post("/index", async (request, reply) => {
  const requestBody = (request.body ?? {}) as {
    source_id?: unknown;
    force?: unknown;
  };
  if (typeof requestBody.source_id !== "string" || !requestBody.source_id) {
    throw new ToolError("INVALID_ARGUMENT", "source_id is required");
  }
  const jobId = await enqueue(requestBody.source_id, {
    reason: "manual",
    priority: PRIORITY.manual,
    force: requestBody.force === true,
  });
  return reply.code(202).send({ job_id: jobId });
});

// Standalone mode: the PDF is uploaded here and stored in Postgres.
app.post("/documents", async (request, reply) => {
  if (config.mode !== "standalone") {
    throw new ToolError(
      "NOT_SUPPORTED",
      `Uploads are only available when SOURCE_MODE=standalone (current: ${config.mode})`,
      409,
    );
  }
  let uploadedFile: { name: string; bytes: Buffer } | undefined;
  const formFields: Record<string, string> = {};
  for await (const part of request.parts()) {
    if (part.type === "file")
      uploadedFile = { name: part.filename, bytes: await part.toBuffer() };
    else formFields[part.fieldname] = String(part.value ?? "");
  }
  if (!uploadedFile)
    throw new ToolError(
      "INVALID_ARGUMENT",
      'Send multipart/form-data with a "file" part',
    );
  if (!looksLikePdf(uploadedFile.bytes)) {
    throw new ToolError(
      "UNSUPPORTED_MEDIA_TYPE",
      "Only PDF files are accepted",
      415,
    );
  }

  let metadata: Record<string, unknown> = {};
  if (formFields.metadata) {
    try {
      metadata = JSON.parse(formFields.metadata);
    } catch {
      throw new ToolError("INVALID_ARGUMENT", "metadata must be a JSON object");
    }
  }
  const updatedAt = formFields.updated_at
    ? new Date(formFields.updated_at)
    : new Date();
  if (Number.isNaN(updatedAt.getTime()))
    throw new ToolError("INVALID_ARGUMENT", "updated_at must be an ISO date");

  const sourceId =
    formFields.source_id?.trim() ||
    `upload:${sha256Hex(uploadedFile.bytes).slice(0, 16)}`;
  const ingestionResult = await ingestDocument({
    sourceId,
    filename: formFields.filename?.trim() || uploadedFile.name || sourceId,
    documentType: formFields.document_type?.trim() || null,
    versionLabel: formFields.version?.trim() || null,
    sourceUpdatedAt: updatedAt,
    metadata,
    bytes: uploadedFile.bytes,
    storeOriginal: true,
  });
  return reply.code(201).send({ source_id: sourceId, ...ingestionResult });
});

// ---- start ----------------------------------------------------------------------------------------
if (config.migrateOnStart) await migrate();
await assertEmbeddingDimension();
await probeEmbeddings();
await app.listen({ host: "0.0.0.0", port: config.port });
logger.info({ mode: config.mode }, "api ready");

const shutdown = async () => {
  await app.close();
  await closeSource();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
