// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { config } from "../config.js";
import { logger } from "../logger.js";
import { sleep } from "../util/misc.js";

export type EmbedKind = "document" | "query";

class PermanentEmbeddingError extends Error {}

async function postJson(
  url: string,
  requestBody: unknown,
  requestHeaders: Record<string, string>,
  maxAttempts = 4,
): Promise<any> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...requestHeaders },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(config.embeddings.timeoutMs),
      });
      if (!response.ok) {
        const responseText = await response.text().catch(() => "");
        const errorMessage = `Embedding API ${response.status}: ${responseText.slice(0, 300)}`;
        if (
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 429
        ) {
          throw new PermanentEmbeddingError(errorMessage);
        }
        throw new Error(errorMessage);
      }
      return await response.json();
    } catch (error) {
      lastError = error;
      if (error instanceof PermanentEmbeddingError) throw error;
      logger.warn(
        { err: error, attempt: attempt + 1 },
        "embedding request failed",
      );
      if (attempt < maxAttempts - 1) await sleep(500 * 2 ** attempt);
    }
  }
  throw lastError;
}

async function embedBatch(texts: string[]): Promise<number[][]> {
  const embeddingConfig = config.embeddings;
  if (embeddingConfig.provider === "ollama") {
    const responseBody = await postJson(
      `${embeddingConfig.baseUrl}/api/embed`,
      { model: embeddingConfig.model, input: texts },
      {},
    );
    if (!Array.isArray(responseBody?.embeddings))
      throw new Error("Unexpected Ollama /api/embed response");
    return responseBody.embeddings as number[][];
  }
  const requestHeaders: Record<string, string> = embeddingConfig.apiKey
    ? { authorization: `Bearer ${embeddingConfig.apiKey}` }
    : {};
  const requestBody: Record<string, unknown> = {
    model: embeddingConfig.model,
    input: texts,
  };
  if (embeddingConfig.sendDimensions)
    requestBody.dimensions = embeddingConfig.dim;
  const responseBody = await postJson(
    `${embeddingConfig.baseUrl}/embeddings`,
    requestBody,
    requestHeaders,
  );
  if (!Array.isArray(responseBody?.data))
    throw new Error("Unexpected embeddings response");
  return [...responseBody.data]
    .sort(
      (left: { index: number }, right: { index: number }) =>
        left.index - right.index,
    )
    .map((entry: { embedding: number[] }) => entry.embedding);
}

export async function embedTexts(
  texts: string[],
  kind: EmbedKind,
): Promise<number[][]> {
  const embeddingConfig = config.embeddings;
  const textPrefix =
    kind === "query"
      ? embeddingConfig.queryPrefix
      : embeddingConfig.documentPrefix;
  const embeddingVectors: number[][] = [];
  for (
    let batchStart = 0;
    batchStart < texts.length;
    batchStart += embeddingConfig.batchSize
  ) {
    const batchTexts = texts
      .slice(batchStart, batchStart + embeddingConfig.batchSize)
      .map((text) => textPrefix + text);
    const batchVectors = await embedBatch(batchTexts);
    if (batchVectors.length !== batchTexts.length) {
      throw new Error(
        `Embedding provider returned ${batchVectors.length} vectors for ${batchTexts.length} inputs`,
      );
    }
    embeddingVectors.push(...batchVectors);
  }
  for (const embeddingVector of embeddingVectors) {
    if (embeddingVector.length !== embeddingConfig.dim) {
      throw new Error(
        `Embedding model "${embeddingConfig.model}" returned ${embeddingVector.length} dimensions but EMBEDDING_DIM=${embeddingConfig.dim}. ` +
          "Fix EMBEDDING_DIM (needs a fresh database) or pick a matching model.",
      );
    }
  }
  return embeddingVectors;
}

export async function embedQuery(text: string): Promise<number[]> {
  const [queryVector] = await embedTexts([text], "query");
  return queryVector!;
}

/** Start-up probe: dimension mismatch is fatal, an unreachable provider is only a warning. */
export async function probeEmbeddings(): Promise<void> {
  try {
    await embedTexts(["dimension probe"], "query");
    logger.info(
      { model: config.embeddings.model, dim: config.embeddings.dim },
      "embedding provider reachable",
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("dimensions but EMBEDDING_DIM")
    )
      throw error;
    logger.warn(
      { err: error },
      "embedding provider not reachable yet; jobs will retry, lexical search still works",
    );
  }
}
