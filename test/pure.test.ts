// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { describe, expect, it } from "vitest";
import { chunkPages } from "../src/extraction/chunker.js";
import { reciprocalRankFusion } from "../src/retrieval/rrf.js";
import { diffDocuments, lineDiff } from "../src/util/diff.js";
import { makePdf } from "../src/util/make-pdf.js";

describe("chunkPages", () => {
  const longText = Array.from(
    { length: 40 },
    (_, sentenceIndex) =>
      `Sentence number ${sentenceIndex} about the reinforcement schedule of pier P-12.`,
  ).join(" ");

  it("keeps chunks within the target and on a single page", () => {
    const chunks = chunkPages(
      [
        { page: 1, text: "Short page.\n\nSecond para." },
        { page: 2, text: "" },
        { page: 3, text: longText },
      ],
      {
        targetChars: 300,
        overlapChars: 60,
      },
    );
    expect(chunks.every((chunk) => chunk.content.length <= 300)).toBe(true);
    expect(chunks.some((chunk) => chunk.pageNumber === 2)).toBe(false);
    expect(chunks.map((chunk) => chunk.chunkIndex)).toEqual(
      chunks.map((_, chunkIndex) => chunkIndex),
    );
  });

  it("overlaps consecutive chunks on the same page", () => {
    const pageThreeChunks = chunkPages([{ page: 3, text: longText }], {
      targetChars: 300,
      overlapChars: 60,
    });
    const overlapTail = pageThreeChunks[0]!.content
      .split(" ")
      .slice(-3)
      .join(" ");
    expect(pageThreeChunks[1]!.content).toContain(overlapTail);
  });

  it("splits an unbroken token", () => {
    const oversizedTokenChunks = chunkPages(
      [{ page: 1, text: "x".repeat(2500) }],
      { targetChars: 1000, overlapChars: 100 },
    );
    expect(oversizedTokenChunks.length).toBeGreaterThanOrEqual(3);
    expect(
      oversizedTokenChunks.every((chunk) => chunk.content.length <= 1000),
    ).toBe(true);
  });
});

describe("reciprocalRankFusion", () => {
  it("rewards documents found by both retrievers", () => {
    const fusedResults = reciprocalRankFusion(
      {
        lex: [{ id: 1 }, { id: 2 }, { id: 3 }],
        sem: [{ id: 3 }, { id: 2 }, { id: 9 }],
      },
      60,
    );
    expect(fusedResults[0]!.id).toBe(3);
    expect(fusedResults[0]!.matchedBy.sort()).toEqual(["lex", "sem"]);
    expect(fusedResults).toHaveLength(4);
  });
});

describe("diff", () => {
  it("finds removed and added lines", () => {
    const lineChanges = lineDiff(
      ["a", "Rebar 20mm", "c"],
      ["a", "Rebar 25mm", "c", "Rev B"],
    );
    expect(lineChanges.removed).toEqual(["Rebar 20mm"]);
    expect(lineChanges.added).toEqual(["Rebar 25mm", "Rev B"]);
  });
  it("reports changed pages", () => {
    const documentChanges = diffDocuments(
      ["Same\nLines", "x\ny"],
      ["Same\nLines", "x\nz", "new page"],
    );
    expect(documentChanges.changedPages).toEqual([2, 3]);
    expect(documentChanges.identicalPages).toBe(1);
  });
});

describe("makePdf", () => {
  it("produces a PDF header and trailer", () => {
    const pdf = makePdf([["hello (world)"]]).toString("latin1");
    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true);
  });
});
