// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

export interface Ranked {
  id: number;
}

/**
 * Reciprocal Rank Fusion: score(d) = sum over lists of 1 / (rankConstant + rank(d)), rank starting at 1.
 * Returns ids ordered by fused score together with which lists contributed.
 */
export function reciprocalRankFusion(
  lists: Record<string, Ranked[]>,
  rankConstant = 60,
): { id: number; score: number; matchedBy: string[] }[] {
  const rankingByDocumentId = new Map<
    number,
    { score: number; matchedBy: string[] }
  >();
  for (const [listName, rankedItems] of Object.entries(lists)) {
    rankedItems.forEach((rankedItem, index) => {
      const ranking = rankingByDocumentId.get(rankedItem.id) ?? {
        score: 0,
        matchedBy: [],
      };
      ranking.score += 1 / (rankConstant + index + 1);
      ranking.matchedBy.push(listName);
      rankingByDocumentId.set(rankedItem.id, ranking);
    });
  }
  return [...rankingByDocumentId.entries()]
    .map(([id, ranking]) => ({ id, ...ranking }))
    .sort((left, right) => right.score - left.score || left.id - right.id);
}
