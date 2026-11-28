// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { z } from "zod";

const truthyValues = new Set(["1", "true", "yes", "on"]);
const booleanFromEnvironment = (defaultValue: boolean) =>
  z
    .string()
    .optional()
    .transform((value) =>
      value === undefined
        ? defaultValue
        : truthyValues.has(value.trim().toLowerCase()),
    );
const integerFromEnvironment = (defaultValue: number, minimum = 0) =>
  z.coerce.number().int().min(minimum).default(defaultValue);

const environmentSchema = z.object({
  PORT: integerFromEnvironment(3000, 1),
  LOG_LEVEL: z.string().default("info"),
  API_KEY: z.string().optional(),
  DATABASE_URL: z
    .string()
    .default("postgres://docintel:docintel@localhost:5432/docintel"),
  DB_POOL_MAX: integerFromEnvironment(10, 1),
  MIGRATE_ON_START: booleanFromEnvironment(true),

  // ---- the three operating modes -------------------------------------------------------------
  SOURCE_MODE: z.enum(["standalone", "lazy", "priority"]).default("standalone"),

  // ---- legacy MariaDB source (lazy + priority) -----------------------------------------------
  SOURCE_DB_HOST: z.string().optional(),
  SOURCE_DB_PORT: integerFromEnvironment(3306, 1),
  SOURCE_DB_USER: z.string().optional(),
  SOURCE_DB_PASSWORD: z.string().default(""),
  SOURCE_DB_NAME: z.string().optional(),
  SOURCE_DB_TIMEZONE: z.string().default("Z"),
  SOURCE_TABLE: z.string().optional(),
  SOURCE_ID_COLUMN: z.string().default("id"),
  SOURCE_FILENAME_COLUMN: z.string().default("filename"),
  SOURCE_TYPE_COLUMN: z.string().optional(),
  SOURCE_UPDATED_COLUMN: z.string().optional(),
  SOURCE_VERSION_COLUMN: z.string().optional(),
  SOURCE_CONTENT_KIND: z.enum(["blob", "file"]).default("blob"),
  SOURCE_BLOB_COLUMN: z.string().optional(),
  SOURCE_PATH_COLUMN: z.string().optional(),
  SOURCE_FILES_ROOT: z.string().default("/source-files"),
  SOURCE_METADATA_COLUMNS: z.string().optional(),
  SOURCE_FILTER: z.string().optional(),

  // ---- priority mode ---------------------------------------------------------------------------
  PRIORITY_WINDOW_DAYS: integerFromEnvironment(90),
  PRIORITY_SYNC_INTERVAL_SEC: integerFromEnvironment(300, 5),
  PRIORITY_BATCH_SIZE: integerFromEnvironment(200, 1),
  PRIORITY_RECHECK_CHANGED: booleanFromEnvironment(true),
  PRIORITY_FAILURE_BACKOFF_MIN: integerFromEnvironment(360),

  // ---- ingestion ---------------------------------------------------------------------------------
  WORKER_CONCURRENCY: integerFromEnvironment(2, 1),
  JOB_MAX_ATTEMPTS: integerFromEnvironment(3, 1),
  JOB_LOCK_TIMEOUT_SEC: integerFromEnvironment(1800, 30),
  ON_DEMAND_WAIT_MS: integerFromEnvironment(120000),
  REVERIFY_AFTER_HOURS: integerFromEnvironment(0),
  MAX_PDF_MB: integerFromEnvironment(200, 1),

  // ---- extraction / OCR ---------------------------------------------------------------------------
  EXTRACTION_TIMEOUT_SEC: integerFromEnvironment(300, 5),
  OCR_ENABLED: booleanFromEnvironment(true),
  OCR_LANGUAGES: z.string().default("eng"),
  OCR_MIN_CHARS_PER_PAGE: integerFromEnvironment(30),
  OCR_LONG_SIDE_PX: integerFromEnvironment(3500, 500),
  OCR_TIMEOUT_SEC: integerFromEnvironment(180, 5),

  // ---- chunking -------------------------------------------------------------------------------------
  CHUNK_TARGET_CHARS: integerFromEnvironment(1200, 200),
  CHUNK_OVERLAP_CHARS: integerFromEnvironment(150),

  // ---- embeddings -----------------------------------------------------------------------------------
  EMBEDDING_PROVIDER: z.enum(["ollama", "openai"]).default("ollama"),
  EMBEDDING_BASE_URL: z.string().optional(),
  EMBEDDING_MODEL: z.string().default("nomic-embed-text"),
  EMBEDDING_DIM: integerFromEnvironment(768, 1),
  EMBEDDING_API_KEY: z.string().optional(),
  EMBEDDING_BATCH_SIZE: integerFromEnvironment(16, 1),
  EMBEDDING_TIMEOUT_SEC: integerFromEnvironment(120, 5),
  EMBEDDING_DOCUMENT_PREFIX: z.string().default(""),
  EMBEDDING_QUERY_PREFIX: z.string().default(""),
  EMBEDDING_SEND_DIMENSIONS: booleanFromEnvironment(false),

  // ---- text cache + search -----------------------------------------------------------------------
  CACHE_MIN_RETENTION_DAYS: integerFromEnvironment(30, 1),
  MAINTENANCE_INTERVAL_SEC: integerFromEnvironment(3600, 10),
  FTS_CONFIG: z.string().default("simple"),
  RRF_K: integerFromEnvironment(60, 1),
  SEARCH_CANDIDATES: integerFromEnvironment(60, 10),
  HNSW_EF_SEARCH: integerFromEnvironment(100, 10),
});

const rawEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([, value]) => value !== undefined && value.trim() !== "",
  ),
);
const environmentValidation = environmentSchema.safeParse(rawEnvironment);
if (!environmentValidation.success) {
  console.error("Invalid configuration:");
  for (const issue of environmentValidation.error.issues) {
    console.error(`  - ${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(1);
}
const environmentSettings = environmentValidation.data;

const configurationProblems: string[] = [];
const sqlIdentifierPattern = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const validateSqlIdentifier = (
  key: string,
  value: string | undefined,
): string => {
  if (!value || !sqlIdentifierPattern.test(value)) {
    configurationProblems.push(
      `${key} must be a plain SQL identifier (got "${value ?? ""}")`,
    );
  }
  return value ?? "";
};
const validateOptionalSqlIdentifier = (
  key: string,
  value: string | undefined,
): string | undefined =>
  value === undefined ? undefined : validateSqlIdentifier(key, value);

if (!/^[a-z_]+$/.test(environmentSettings.FTS_CONFIG)) {
  configurationProblems.push(
    "FTS_CONFIG must be a lowercase text search configuration name",
  );
}
if (
  environmentSettings.CHUNK_OVERLAP_CHARS >=
  environmentSettings.CHUNK_TARGET_CHARS
) {
  configurationProblems.push(
    "CHUNK_OVERLAP_CHARS must be smaller than CHUNK_TARGET_CHARS",
  );
}
if (environmentSettings.EMBEDDING_DIM > 2000) {
  configurationProblems.push(
    "EMBEDDING_DIM above 2000 is not supported by the HNSW index on a plain vector column",
  );
}

export interface SourceConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  timezone: string;
  table: string;
  idColumn: string;
  filenameColumn: string;
  typeColumn?: string;
  updatedColumn?: string;
  versionColumn?: string;
  contentKind: "blob" | "file";
  blobColumn?: string;
  pathColumn?: string;
  filesRoot: string;
  metadataColumns: string[];
  filter?: string;
}

let sourceConfig: SourceConfig | null = null;
if (environmentSettings.SOURCE_MODE !== "standalone") {
  const requiredSetting = (key: string, value: string | undefined): string => {
    if (!value)
      configurationProblems.push(
        `${key} is required when SOURCE_MODE=${environmentSettings.SOURCE_MODE}`,
      );
    return value ?? "";
  };
  const sourceTable = requiredSetting(
    "SOURCE_TABLE",
    environmentSettings.SOURCE_TABLE,
  );
  if (
    sourceTable &&
    !/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)?$/.test(sourceTable)
  ) {
    configurationProblems.push(
      `SOURCE_TABLE must be "table" or "schema.table" (got "${sourceTable}")`,
    );
  }
  if (environmentSettings.SOURCE_MODE === "priority") {
    requiredSetting(
      "SOURCE_UPDATED_COLUMN",
      environmentSettings.SOURCE_UPDATED_COLUMN,
    );
  }
  if (environmentSettings.SOURCE_CONTENT_KIND === "blob") {
    requiredSetting(
      "SOURCE_BLOB_COLUMN",
      environmentSettings.SOURCE_BLOB_COLUMN,
    );
  }
  if (environmentSettings.SOURCE_CONTENT_KIND === "file") {
    requiredSetting(
      "SOURCE_PATH_COLUMN",
      environmentSettings.SOURCE_PATH_COLUMN,
    );
  }
  sourceConfig = {
    host: requiredSetting("SOURCE_DB_HOST", environmentSettings.SOURCE_DB_HOST),
    port: environmentSettings.SOURCE_DB_PORT,
    user: requiredSetting("SOURCE_DB_USER", environmentSettings.SOURCE_DB_USER),
    password: environmentSettings.SOURCE_DB_PASSWORD,
    database: requiredSetting(
      "SOURCE_DB_NAME",
      environmentSettings.SOURCE_DB_NAME,
    ),
    timezone: environmentSettings.SOURCE_DB_TIMEZONE,
    table: sourceTable,
    idColumn: validateSqlIdentifier(
      "SOURCE_ID_COLUMN",
      environmentSettings.SOURCE_ID_COLUMN,
    ),
    filenameColumn: validateSqlIdentifier(
      "SOURCE_FILENAME_COLUMN",
      environmentSettings.SOURCE_FILENAME_COLUMN,
    ),
    typeColumn: validateOptionalSqlIdentifier(
      "SOURCE_TYPE_COLUMN",
      environmentSettings.SOURCE_TYPE_COLUMN,
    ),
    updatedColumn: validateOptionalSqlIdentifier(
      "SOURCE_UPDATED_COLUMN",
      environmentSettings.SOURCE_UPDATED_COLUMN,
    ),
    versionColumn: validateOptionalSqlIdentifier(
      "SOURCE_VERSION_COLUMN",
      environmentSettings.SOURCE_VERSION_COLUMN,
    ),
    contentKind: environmentSettings.SOURCE_CONTENT_KIND,
    blobColumn: validateOptionalSqlIdentifier(
      "SOURCE_BLOB_COLUMN",
      environmentSettings.SOURCE_BLOB_COLUMN,
    ),
    pathColumn: validateOptionalSqlIdentifier(
      "SOURCE_PATH_COLUMN",
      environmentSettings.SOURCE_PATH_COLUMN,
    ),
    filesRoot: environmentSettings.SOURCE_FILES_ROOT,
    metadataColumns: (environmentSettings.SOURCE_METADATA_COLUMNS ?? "")
      .split(",")
      .map((column) => column.trim())
      .filter(Boolean)
      .map((column) =>
        validateSqlIdentifier("SOURCE_METADATA_COLUMNS", column),
      ),
    filter: environmentSettings.SOURCE_FILTER, // trusted, operator-supplied SQL fragment (e.g. "mime_type = 'application/pdf'")
  };
}

if (configurationProblems.length) {
  console.error("Invalid configuration:");
  for (const problem of configurationProblems) console.error(`  - ${problem}`);
  process.exit(1);
}

const defaultEmbeddingUrl =
  environmentSettings.EMBEDDING_PROVIDER === "ollama"
    ? "http://host.docker.internal:11434"
    : "https://api.openai.com/v1";

export const config = {
  port: environmentSettings.PORT,
  logLevel: environmentSettings.LOG_LEVEL,
  apiKey: environmentSettings.API_KEY,
  databaseUrl: environmentSettings.DATABASE_URL,
  dbPoolMax: environmentSettings.DB_POOL_MAX,
  migrateOnStart: environmentSettings.MIGRATE_ON_START,
  mode: environmentSettings.SOURCE_MODE,
  source: sourceConfig,
  priority: {
    windowDays: environmentSettings.PRIORITY_WINDOW_DAYS, // 0 = no window (everything, newest first)
    syncIntervalSec: environmentSettings.PRIORITY_SYNC_INTERVAL_SEC,
    batchSize: environmentSettings.PRIORITY_BATCH_SIZE,
    recheckChanged: environmentSettings.PRIORITY_RECHECK_CHANGED,
    failureBackoffMin: environmentSettings.PRIORITY_FAILURE_BACKOFF_MIN,
  },
  ingestion: {
    workerConcurrency: environmentSettings.WORKER_CONCURRENCY,
    maxAttempts: environmentSettings.JOB_MAX_ATTEMPTS,
    lockTimeoutSec: environmentSettings.JOB_LOCK_TIMEOUT_SEC,
    onDemandWaitMs: environmentSettings.ON_DEMAND_WAIT_MS,
    reverifyAfterHours: environmentSettings.REVERIFY_AFTER_HOURS,
    maxPdfBytes: environmentSettings.MAX_PDF_MB * 1024 * 1024,
  },
  extraction: {
    timeoutMs: environmentSettings.EXTRACTION_TIMEOUT_SEC * 1000,
    ocrEnabled: environmentSettings.OCR_ENABLED,
    ocrLanguages: environmentSettings.OCR_LANGUAGES,
    ocrMinChars: environmentSettings.OCR_MIN_CHARS_PER_PAGE,
    ocrLongSidePx: environmentSettings.OCR_LONG_SIDE_PX,
    ocrTimeoutMs: environmentSettings.OCR_TIMEOUT_SEC * 1000,
  },
  chunking: {
    targetChars: environmentSettings.CHUNK_TARGET_CHARS,
    overlapChars: environmentSettings.CHUNK_OVERLAP_CHARS,
  },
  embeddings: {
    provider: environmentSettings.EMBEDDING_PROVIDER,
    baseUrl: (
      environmentSettings.EMBEDDING_BASE_URL ?? defaultEmbeddingUrl
    ).replace(/\/+$/, ""),
    model: environmentSettings.EMBEDDING_MODEL,
    dim: environmentSettings.EMBEDDING_DIM,
    apiKey: environmentSettings.EMBEDDING_API_KEY,
    batchSize: environmentSettings.EMBEDDING_BATCH_SIZE,
    timeoutMs: environmentSettings.EMBEDDING_TIMEOUT_SEC * 1000,
    documentPrefix: environmentSettings.EMBEDDING_DOCUMENT_PREFIX,
    queryPrefix: environmentSettings.EMBEDDING_QUERY_PREFIX,
    sendDimensions: environmentSettings.EMBEDDING_SEND_DIMENSIONS,
  },
  cache: {
    minRetentionDays: environmentSettings.CACHE_MIN_RETENTION_DAYS,
    maintenanceIntervalSec: environmentSettings.MAINTENANCE_INTERVAL_SEC,
  },
  search: {
    ftsConfig: environmentSettings.FTS_CONFIG,
    rrfK: environmentSettings.RRF_K,
    candidates: environmentSettings.SEARCH_CANDIDATES,
    hnswEfSearch: environmentSettings.HNSW_EF_SEARCH,
  },
} as const;

export type Config = typeof config;
