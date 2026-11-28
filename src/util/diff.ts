// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

export interface PageDiff {
  page: number;
  removed: string[];
  added: string[];
}
export interface DocDiff {
  pagesA: number;
  pagesB: number;
  identicalPages: number;
  changedPages: number[];
  similarity: number; // 0..1, share of lines unchanged
  hunks: PageDiff[];
  truncated: boolean;
}

const normalizeLines = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

/** Line diff by longest common subsequence. Falls back to set difference for very large pages. */
export function lineDiff(
  originalLines: string[],
  revisedLines: string[],
): { removed: string[]; added: string[]; common: number } {
  const originalCount = originalLines.length;
  const revisedCount = revisedLines.length;
  if (originalCount * revisedCount > 4_000_000) {
    const originalLineSet = new Set(originalLines);
    const revisedLineSet = new Set(revisedLines);
    const removed = originalLines.filter((line) => !revisedLineSet.has(line));
    const added = revisedLines.filter((line) => !originalLineSet.has(line));
    return { removed, added, common: originalCount - removed.length };
  }
  const rowWidth = revisedCount + 1;
  const lcsTable = new Uint32Array((originalCount + 1) * rowWidth);
  for (
    let originalIndex = originalCount - 1;
    originalIndex >= 0;
    originalIndex--
  ) {
    for (
      let revisedIndex = revisedCount - 1;
      revisedIndex >= 0;
      revisedIndex--
    ) {
      const currentCell = originalIndex * rowWidth + revisedIndex;
      const nextRowCell = (originalIndex + 1) * rowWidth + revisedIndex;
      const nextColumnCell = currentCell + 1;
      const diagonalCell = nextRowCell + 1;
      lcsTable[currentCell] =
        originalLines[originalIndex] === revisedLines[revisedIndex]
          ? lcsTable[diagonalCell]! + 1
          : Math.max(lcsTable[nextRowCell]!, lcsTable[nextColumnCell]!);
    }
  }
  const removed: string[] = [];
  const added: string[] = [];
  let originalIndex = 0;
  let revisedIndex = 0;
  while (originalIndex < originalCount && revisedIndex < revisedCount) {
    if (originalLines[originalIndex] === revisedLines[revisedIndex]) {
      originalIndex++;
      revisedIndex++;
    } else if (
      lcsTable[(originalIndex + 1) * rowWidth + revisedIndex]! >=
      lcsTable[originalIndex * rowWidth + revisedIndex + 1]!
    ) {
      removed.push(originalLines[originalIndex++]!);
    } else {
      added.push(revisedLines[revisedIndex++]!);
    }
  }
  while (originalIndex < originalCount)
    removed.push(originalLines[originalIndex++]!);
  while (revisedIndex < revisedCount) added.push(revisedLines[revisedIndex++]!);
  return { removed, added, common: lcsTable[0]! };
}

/** Page-aligned comparison of two documents (page N vs page N). */
export function diffDocuments(
  originalPages: string[],
  revisedPages: string[],
  maxHunks = 40,
  maxLineChars = 300,
): DocDiff {
  const pageCount = Math.max(originalPages.length, revisedPages.length);
  const hunks: PageDiff[] = [];
  const changedPages: number[] = [];
  let identicalPageCount = 0;
  let commonLineCount = 0;
  let originalLineCount = 0;
  let revisedLineCount = 0;
  for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
    const originalLines = normalizeLines(originalPages[pageIndex] ?? "");
    const revisedLines = normalizeLines(revisedPages[pageIndex] ?? "");
    originalLineCount += originalLines.length;
    revisedLineCount += revisedLines.length;
    const pageDiff = lineDiff(originalLines, revisedLines);
    commonLineCount += pageDiff.common;
    if (pageDiff.removed.length === 0 && pageDiff.added.length === 0) {
      identicalPageCount++;
      continue;
    }
    changedPages.push(pageIndex + 1);
    hunks.push({
      page: pageIndex + 1,
      removed: pageDiff.removed.map((line) => line.slice(0, maxLineChars)),
      added: pageDiff.added.map((line) => line.slice(0, maxLineChars)),
    });
  }
  const lineCountDenominator = Math.max(originalLineCount, revisedLineCount);
  return {
    pagesA: originalPages.length,
    pagesB: revisedPages.length,
    identicalPages: identicalPageCount,
    changedPages,
    similarity:
      lineCountDenominator === 0 ? 1 : commonLineCount / lineCountDenominator,
    hunks: hunks.slice(0, maxHunks),
    truncated: hunks.length > maxHunks,
  };
}
