-- Document Intelligence schema.
-- {{EMBEDDING_DIM}} and {{FTS_CONFIG}} are substituted by the migration runner.
-- Changing either after the first run requires a new migration / reindex (the runner refuses to continue silently).

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 4.1 Document identity + frequently queried metadata -------------------------------------------
CREATE TABLE documents (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id          VARCHAR(512)  NOT NULL UNIQUE,      -- legacy DB identifier (or user-chosen id in standalone mode)
  filename           VARCHAR(1024) NOT NULL,
  document_type      VARCHAR(255),
  sha256             CHAR(64),                           -- checksum of the CURRENT version
  source_updated_at  TIMESTAMPTZ,                        -- value of the source's timestamp column when last synced
  last_synced_at     TIMESTAMPTZ,
  last_accessed_at   TIMESTAMPTZ,                        -- usage statistics (future indexing priorities)
  access_count       BIGINT        NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  metadata           JSONB         NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX documents_type_idx            ON documents (document_type);
CREATE INDEX documents_source_updated_idx  ON documents (source_updated_at DESC);
CREATE INDEX documents_filename_trgm_idx   ON documents USING gin (filename gin_trgm_ops);
CREATE INDEX documents_metadata_gin_idx    ON documents USING gin (metadata jsonb_path_ops);

-- 4.2 Versions ------------------------------------------------------------------------------------
CREATE TABLE document_versions (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_id        BIGINT       NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  sha256             CHAR(64)     NOT NULL,
  version            VARCHAR(255) NOT NULL,
  status             VARCHAR(16)  NOT NULL CHECK (status IN ('active', 'superseded')),
  page_count         INTEGER      NOT NULL,
  byte_size          BIGINT       NOT NULL,
  extraction_method  VARCHAR(64)  NOT NULL,
  embedding_model    VARCHAR(255) NOT NULL,
  indexed_at         TIMESTAMPTZ  NOT NULL DEFAULT now(),
  UNIQUE (document_id, sha256)                           -- same bytes can never be indexed twice
);
CREATE UNIQUE INDEX document_versions_one_active_idx ON document_versions (document_id) WHERE status = 'active';

-- Standalone mode only: the original PDF lives here because there is no legacy system to re-fetch from.
CREATE TABLE document_files (
  document_version_id BIGINT PRIMARY KEY REFERENCES document_versions(id) ON DELETE CASCADE,
  content             BYTEA NOT NULL
);

-- 4.3 Active text cache (pages separated by form feed, \f) ---------------------------------------
CREATE TABLE document_content_cache (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_version_id BIGINT      NOT NULL UNIQUE REFERENCES document_versions(id) ON DELETE CASCADE,
  extracted_text      TEXT        NOT NULL,
  extraction_method   VARCHAR(64) NOT NULL,
  cached_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_accessed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at          TIMESTAMPTZ NOT NULL
);
CREATE INDEX document_content_cache_expires_idx ON document_content_cache (expires_at);

-- 4.4 Chunks + embeddings -------------------------------------------------------------------------
CREATE TABLE document_chunks (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_version_id BIGINT  NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  document_id         BIGINT  NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,      -- denormalised: chunk belongs to the document's active version
  page_number         INTEGER NOT NULL,
  chunk_index         INTEGER NOT NULL,
  content             TEXT    NOT NULL,
  embedding           vector({{EMBEDDING_DIM}}) NOT NULL,
  tsv                 tsvector GENERATED ALWAYS AS (to_tsvector('{{FTS_CONFIG}}'::regconfig, content)) STORED,
  UNIQUE (document_version_id, chunk_index)
);
CREATE INDEX document_chunks_doc_idx  ON document_chunks (document_id) WHERE is_active;
CREATE INDEX document_chunks_tsv_idx  ON document_chunks USING gin (tsv) WHERE is_active;
CREATE INDEX document_chunks_hnsw_idx ON document_chunks USING hnsw (embedding vector_cosine_ops) WHERE is_active;

-- Ingestion queue ---------------------------------------------------------------------------------
CREATE TABLE ingestion_jobs (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id    VARCHAR(512) NOT NULL,
  reason       VARCHAR(16)  NOT NULL,                     -- on_demand | eager | reverify | cache_refresh | manual
  priority     INTEGER      NOT NULL DEFAULT 0,
  force        BOOLEAN      NOT NULL DEFAULT FALSE,
  status       VARCHAR(16)  NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts     INTEGER      NOT NULL DEFAULT 0,
  error        TEXT,
  result       JSONB,
  run_after    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  locked_at    TIMESTAMPTZ,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);
-- At most one queued/running job per document: duplicate indexing is impossible by construction.
CREATE UNIQUE INDEX ingestion_jobs_active_uniq ON ingestion_jobs (source_id) WHERE status IN ('queued', 'running');
CREATE INDEX ingestion_jobs_pick_idx   ON ingestion_jobs (priority DESC, created_at) WHERE status = 'queued';
CREATE INDEX ingestion_jobs_source_idx ON ingestion_jobs (source_id, id DESC);

-- Audit trail -------------------------------------------------------------------------------------
CREATE TABLE audit_log (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor         TEXT,
  tool          TEXT        NOT NULL,
  args          JSONB,
  document_ids  BIGINT[],
  result_count  INTEGER,
  duration_ms   INTEGER,
  error         TEXT
);
CREATE INDEX audit_log_at_idx ON audit_log (at DESC);
