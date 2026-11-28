# DAPI HTTP API

This document describes the HTTP API exposed by DAPI. The default base URL is
`http://localhost:3000`.

## Authentication

If `API_KEY` is configured, every endpoint except `GET /health` requires a
bearer token:

```http
Authorization: Bearer <API_KEY>
```

For tool calls, optionally set `x-user-id` to identify the actor in the audit
log and access policy:

```http
x-user-id: <stable-client-or-user-id>
```

The header is trimmed and limited to 200 characters. If `API_KEY` is not set,
authentication is disabled.

## Response and error format

Successful responses use endpoint-specific JSON bodies. Tool calls return their
tool result inside a `result` property:

```json
{
  "result": {}
}
```

Application errors use this JSON shape:

```json
{
  "error": {
    "code": "INVALID_ARGUMENT",
    "message": "source_id is required"
  }
}
```

Common status codes:

| Status | Meaning |
| --- | --- |
| `200` | Request succeeded |
| `201` | A standalone PDF was uploaded and indexed |
| `202` | Work was queued or the requested document is still indexing |
| `400` | Invalid request or tool arguments |
| `401` | Missing or invalid bearer token |
| `403` | The actor cannot access the requested document |
| `404` | Endpoint, tool, document, or version was not found |
| `409` | The operation is not supported by the configured source mode |
| `415` | Uploaded content is not an accepted PDF |
| `422` | The PDF or source document cannot be ingested |
| `502` | Indexing failed |

When indexing is in progress, tool calls can return `202`:

```json
{
  "error": {
    "code": "INDEXING",
    "message": "The document is being indexed. Retry shortly.",
    "retry_after_seconds": 10,
    "job_id": 123
  }
}
```

## Health and status

### `GET /health`

Public health check. It remains unauthenticated when `API_KEY` is set.

```bash
curl http://localhost:3000/health
```

Response:

```json
{
  "status": "ok"
}
```

### `GET /status`

Returns configuration and database statistics.

```bash
curl -H "Authorization: Bearer $API_KEY" \
  http://localhost:3000/status
```

The response includes the source mode, embedding provider/model/dimension,
document, indexed-version, chunk, cache, and ingestion-job counts.

Example shape:

```json
{
  "mode": "standalone",
  "embedding": {
    "provider": "ollama",
    "model": "nomic-embed-text",
    "dim": 768
  },
  "documents": 10,
  "indexed_documents": 9,
  "active_chunks": 523,
  "cached_texts": 8,
  "jobs": {
    "queued": 1,
    "running": 0,
    "completed": 9,
    "failed": 0
  }
}
```

In priority mode, `status` also includes priority column and window details.

## Tool discovery

### `GET /tools`

Returns tool definitions in Anthropic-compatible format by default.

```bash
curl -H "Authorization: Bearer $API_KEY" \
  http://localhost:3000/tools
```

To return OpenAI-compatible function definitions:

```bash
curl -H "Authorization: Bearer $API_KEY" \
  "http://localhost:3000/tools?format=openai"
```

Response:

```json
{
  "tools": []
}
```

The `tools` array is the authoritative source for current JSON schemas and
descriptions. Use this endpoint to build tool definitions for an agent rather
than maintaining a separate copy of the schemas.

## Execute a tool

### `POST /tools/:name`

Calls a named agent tool. The JSON body is the tool's argument object.

```bash
curl -X POST \
  -H "Authorization: Bearer $API_KEY" \
  -H "x-user-id: demo-user" \
  -H "Content-Type: application/json" \
  --data '{"query":"foundation specifications","mode":"hybrid","limit":10}' \
  http://localhost:3000/tools/search_documents
```

### `search_documents`

Searches indexed content with hybrid, lexical, or semantic retrieval.

```json
{
  "query": "foundation specifications",
  "mode": "hybrid",
  "limit": 10,
  "max_per_document": 3,
  "filters": {
    "document_type": "blueprint",
    "source_ids": ["DWG-1001"],
    "filename_contains": "foundation",
    "updated_after": "2026-01-01T00:00:00Z",
    "updated_before": "2026-12-31T23:59:59Z",
    "metadata": {
      "project": "A"
    }
  },
  "include_unindexed": true
}
```

`mode` is `hybrid`, `lexical`, or `semantic`. The response contains ranked
passages and may contain `unindexed_matches` for matching source-catalog
documents that have not yet been indexed.

### `search_similar_documents`

Find documents similar to a reference or to a text description. Provide
`document_id`, `source_id`, or `text`, and optionally filters and `limit`.

```json
{
  "source_id": "DWG-1001",
  "limit": 10
}
```

The response contains ranked documents, similarity scores, matching chunk
counts, and a best passage citation.

### `get_document_metadata`

Returns document attributes and version history without triggering indexing.
Provide `document_id` or `source_id`.

```json
{
  "source_id": "DWG-1001"
}
```

For an indexed document, the response includes `document` and `versions`.
For a source-catalog document that is not indexed, it can return
`indexed: false` and `source_record`.

### `get_document_content`

Retrieves extracted text, marked with `[page N]` boundaries. Provide
`document_id` or `source_id`, and optionally `version_id`, `offset`, and
`max_chars`.

```json
{
  "source_id": "DWG-1001",
  "offset": 0,
  "max_chars": 20000
}
```

The response includes `total_chars`, `offset`, `next_offset`, and `text`.
Pass `next_offset` back as `offset` to continue reading.

### `get_document_page`

Retrieves one 1-based page.

```json
{
  "source_id": "DWG-1001",
  "page": 3
}
```

`version_id` is optional; otherwise the active version is used.

### `compare_documents`

Compares two document references or two versions of one document page by page.

```json
{
  "a": {
    "source_id": "DWG-1001",
    "version_id": 10
  },
  "b": {
    "source_id": "DWG-1001",
    "version_id": 11
  },
  "max_hunks": 40
}
```

The response includes page counts, identical and changed pages, line
similarity, and added/removed hunks. Both sides cannot resolve to the same
version.

### `get_document_status`

Checks indexing and cache status without triggering indexing. Provide
`document_id` or `source_id`.

```json
{
  "source_id": "DWG-1001"
}
```

Possible `state` values are `not_indexed`, `queued`, `indexing`, `indexed`,
and `failed`.

## Queue indexing

### `POST /index`

Queues a source document for manual indexing. The response is `202`.

```bash
curl -X POST \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  --data '{"source_id":"DWG-1001","force":false}' \
  http://localhost:3000/index
```

Request fields:

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `source_id` | string | yes | Identifier in the source system |
| `force` | boolean | no | Re-index even if the source content has not changed |

Response:

```json
{
  "job_id": 123
}
```

## Upload a PDF

### `POST /documents`

Uploads a PDF in standalone mode. This endpoint is not available in lazy or
priority source modes.

```bash
curl -X POST \
  -H "Authorization: Bearer $API_KEY" \
  -F "file=@drawing.pdf" \
  -F "source_id=DWG-1001" \
  -F "filename=drawing.pdf" \
  -F "document_type=blueprint" \
  -F "version=rev-2" \
  -F "updated_at=2026-11-28T12:00:00Z" \
  -F 'metadata={"project":"A","discipline":"civil"}' \
  http://localhost:3000/documents
```

Multipart fields:

| Field | Required | Description |
| --- | --- | --- |
| `file` | yes | PDF file. Maximum size is controlled by `MAX_PDF_MB` |
| `source_id` | no | Defaults to `upload:<first 16 sha256 characters>` |
| `filename` | no | Stored filename; defaults to the uploaded filename |
| `document_type` | no | Exact type used by metadata filters |
| `version` | no | Optional version label |
| `updated_at` | no | ISO date/datetime; defaults to the upload time |
| `metadata` | no | JSON object stored with the document |

The PDF is validated by signature and ingested synchronously. A successful
response is `201` and contains `source_id` plus the ingestion result.

## Document references

Many tools accept:

- `document_id`: the internal numeric DAPI document ID
- `source_id`: the identifier in the standalone or legacy source system
- `version_id`: an internal numeric document-version ID

At least one document reference is required for document-specific tools.
