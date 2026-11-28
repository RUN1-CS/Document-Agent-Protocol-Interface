// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

export interface PageText {
  page: number;
  text: string;
}
export interface Chunk {
  pageNumber: number;
  chunkIndex: number;
  content: string;
}
export interface ChunkOptions {
  targetChars: number;
  overlapChars: number;
}

/** Hard-split a long string at whitespace so no piece exceeds the maximum length. */
function splitLong(text: string, maximumLength: number): string[] {
  const pieces: string[] = [];
  let remainingText = text.trim();
  while (remainingText.length > maximumLength) {
    let splitAt = remainingText.lastIndexOf(" ", maximumLength);
    if (splitAt < maximumLength * 0.5) splitAt = maximumLength;
    pieces.push(remainingText.slice(0, splitAt).trim());
    remainingText = remainingText.slice(splitAt).trim();
  }
  if (remainingText) pieces.push(remainingText);
  return pieces;
}

/** Break a page into atoms (paragraphs; oversize paragraphs -> sentences; oversize sentences -> words). */
function toAtoms(pageText: string, maximumLength: number): string[] {
  const atoms: string[] = [];
  for (const paragraph of pageText.split(/\n{2,}/)) {
    const trimmedParagraph = paragraph.trim();
    if (!trimmedParagraph) continue;
    if (trimmedParagraph.length <= maximumLength) {
      atoms.push(trimmedParagraph);
      continue;
    }
    for (const sentence of trimmedParagraph.split(/(?<=[.!?])\s+|\n/)) {
      const trimmedSentence = sentence.trim();
      if (!trimmedSentence) continue;
      if (trimmedSentence.length <= maximumLength) atoms.push(trimmedSentence);
      else atoms.push(...splitLong(trimmedSentence, maximumLength));
    }
  }
  return atoms;
}

/** Return the final overlap-length characters from a word boundary when enough text is available. */
function overlapTail(text: string, overlapLength: number): string {
  if (overlapLength <= 0 || text.length <= overlapLength) return "";
  const tail = text.slice(-overlapLength);
  const firstSpace = tail.indexOf(" ");
  return (firstSpace >= 0 ? tail.slice(firstSpace + 1) : tail).trim();
}

/**
 * Page-bounded chunking: a chunk never spans pages, so every passage has exactly one page reference.
 * Chunks aim for `targetChars`; consecutive chunks on the same page share ~`overlapChars` of context.
 */
export function chunkPages(pages: PageText[], options: ChunkOptions): Chunk[] {
  const chunks: Chunk[] = [];
  let chunkIndex = 0;
  for (const { page, text } of pages) {
    if (!text.trim()) continue;
    // Atoms are capped so that (overlap + newline + atom) never exceeds targetChars: chunks stay <= target.
    const atoms = toAtoms(
      text,
      Math.max(50, options.targetChars - options.overlapChars - 1),
    );
    let currentChunk = "";
    let lastEmittedChunk = "";
    const flush = () => {
      const content = currentChunk.trim();
      if (content) {
        chunks.push({ pageNumber: page, chunkIndex: chunkIndex++, content });
        lastEmittedChunk = content;
      }
      currentChunk = "";
    };
    for (const atom of atoms) {
      if (
        currentChunk &&
        currentChunk.length + 1 + atom.length > options.targetChars
      ) {
        flush();
        currentChunk = overlapTail(lastEmittedChunk, options.overlapChars);
      }
      currentChunk = currentChunk ? `${currentChunk}\n${atom}` : atom;
    }
    flush();
  }
  return chunks;
}
