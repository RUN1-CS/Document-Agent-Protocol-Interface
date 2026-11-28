# Document Agent Protocol Interface (DAPI)

Implementation of `plan.md`: an independent knowledge layer (PostgreSQL + **pgvector**) that indexes PDFs on demand
and exposes hybrid (keyword + semantic) retrieval as tools for an AI agent. The API, worker, and PostgreSQL run in Docker.
MariaDB source databases and embedding providers are configured as external services.

## Quick start

```bash
cp .env.example .env            # set POSTGRES_PASSWORD / API_KEY; configure MariaDB if using lazy/priority mode
npm install                     # once, to generate package-lock.json (the Dockerfile works without it too)
docker compose up -d --build    # PostgreSQL + API (:3000) + worker
curl localhost:3000/health
```

The embedding provider is external to Compose. The default configuration expects Ollama reachable from the Docker host
at `http://host.docker.internal:11434`; alternatively configure an external OpenAI-compatible endpoint in `.env`.

### Connect to an external MariaDB

Compose does not start a MariaDB server. To use an existing MariaDB as the document source, set `SOURCE_MODE=lazy`
or `SOURCE_MODE=priority` in `.env`, then configure `SOURCE_DB_HOST`, `SOURCE_DB_PORT`, `SOURCE_DB_USER`,
`SOURCE_DB_PASSWORD`, `SOURCE_DB_NAME`, and the source table/column settings. Use a read-only MariaDB account.
When MariaDB runs on the Docker host, use `host.docker.internal` for `SOURCE_DB_HOST`; otherwise use its reachable
hostname or IP. The API and worker use this configuration to read the source database. PostgreSQL remains the
API's own database for indexed documents, jobs, and retrieval.

## The three modes (`SOURCE_MODE`)

| Mode         | Documents come from                                                           | When a document gets indexed                                                                                                                                |
| ------------ | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `standalone` | Uploads (`POST /documents`) or `cli/import-dir`; originals stored in Postgres | At upload/import                                                                                                                                            |
| `lazy`       | Legacy MariaDB (read-only)                                                    | First time a tool asks for it ("lazy migration"); re-indexed if its timestamp moved (when `SOURCE_UPDATED_COLUMN` is set)                                   |
| `priority`   | Legacy MariaDB (read-only)                                                    | Eagerly for "active" docs: rows whose `SOURCE_UPDATED_COLUMN` is within `PRIORITY_WINDOW_DAYS`, newest first, plus changed rows; everything else stays lazy |

PDFs in MariaDB can be BLOBs (`SOURCE_CONTENT_KIND=blob`) or file paths (`file`, mounted read-only at `SOURCE_FILES_ROOT`).
`PRIORITY_WINDOW_DAYS=0` means "no window": the worker gradually indexes the whole repository, newest first.

### Standalone

```bash
curl -H "Authorization: Bearer $API_KEY" -F file=@drawing.pdf -F document_type=blueprint -F source_id=DWG-1001 localhost:3000/documents
docker compose run --rm api node dist/cli/import-dir.js /import --type blueprint   # bulk, from ./import
```

## Agent tools

`GET /tools[?format=openai]` returns JSON-schema manifests; `POST /tools/:name` with the arguments as JSON body
(optional `x-user-id` header is recorded in the audit log and passed to the access policy).

See the [HTTP API reference](docs/API.md) for authentication, endpoint examples,
tool arguments, upload fields, status values, and error responses.

| Tool                       | Purpose                                                                                                                |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `search_documents`         | Hybrid / lexical / semantic search → ranked passages with file + page citations; lists not-yet-indexed catalog matches |
| `search_similar_documents` | "Like this document" (by id) or by free-text description                                                               |
| `get_document_metadata`    | Attributes + version history (never triggers indexing)                                                                 |
| `get_document_content`     | Extracted text with `[page N]` markers, paged via `offset`/`next_offset`; indexes on demand                            |
| `get_document_page`        | One page                                                                                                               |
| `compare_documents`        | Page-aligned diff of two documents or two versions                                                                     |
| `get_document_status`      | not_indexed / queued / indexing / indexed / failed, cache expiry, "changed at source?"                                 |

Calls that need an unindexed document wait up to `ON_DEMAND_WAIT_MS`, then answer HTTP 202 `INDEXING` with a retry hint.

## How the plan maps to the code

- **Schema** (`migrations/001_init.sql`): `documents`, `document_versions` (unique `(document_id, sha256)`), `document_content_cache`
  (≥30 days, extended on access, cleaned by the worker), `document_chunks` (HNSW + GIN partial indexes on the active version),
  plus `ingestion_jobs` and `audit_log`.
- **Ingestion** (`src/ingestion/ingest.ts`): SHA-256 → reuse or extract (`pdftotext`, Tesseract OCR for pages with little text) →
  page-bounded chunking → embeddings → one transaction under a per-document advisory lock. Reverting to an older PDF reactivates its version.
- **Queue**: Postgres `SKIP LOCKED`; one queued/running job per document by unique index; retries with back-off; stale jobs recovered.
- **Retrieval**: `ts_rank_cd` + pgvector cosine, fused with Reciprocal Rank Fusion; metadata filters are applied inside both queries;
  falls back to lexical-only if the embedding provider is down.
- **Security seam**: `src/security/access.ts` (default allow-all — the legacy permission model is still an open question in the plan).

## Things to know

- `EMBEDDING_DIM` and `FTS_CONFIG` are baked into the schema on first start; changing them later is refused until you migrate/reindex.
  HNSW on a plain `vector` column supports up to 2000 dimensions.
- Changing `EMBEDDING_MODEL` (same dimension) re-embeds a document the next time it is force-indexed: `POST /index {"source_id": "...", "force": true}`.
- Not implemented (plan §10 future work): visual embeddings, deletion sync from the source, retrieval-result caching.
- Use a read-only MariaDB account. `SOURCE_FILTER` is raw operator SQL; do not feed it untrusted input.
- Verification status: the chunker, RRF, diff and PDF builder were run and tested here; the SQL, Docker and HTTP layers were written
  without being able to run `npm install` or Docker in this environment, so expect to fix a few small things on first `docker compose up --build`
  (`npm run typecheck` and `npm test` are the first stops).
