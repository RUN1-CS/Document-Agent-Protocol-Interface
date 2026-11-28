// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { PermanentIngestError } from "../util/errors.js";
import type { PageText } from "./chunker.js";

const executeFile = promisify(execFile);

export interface ExtractionResult {
  pages: PageText[];
  /** 'pdftotext' | 'pdftotext+ocr' | 'ocr' */
  method: string;
  ocrPages: number[];
}

export function normalizePageText(rawText: string): string {
  return rawText
    .replace(/\u0000/g, "")
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** pdftotext separates pages with a form feed; the final one produces an empty trailing element. */
export function splitPages(rawText: string): string[] {
  const pageTexts = rawText.split("\f");
  if (pageTexts.length > 1 && pageTexts[pageTexts.length - 1] === "")
    pageTexts.pop();
  return pageTexts.map(normalizePageText);
}

async function ocrPage(
  pdfFile: string,
  temporaryDirectory: string,
  pageNumber: number,
): Promise<string> {
  const imageBasePath = path.join(temporaryDirectory, `ocr-${pageNumber}`);
  await executeFile(
    "pdftoppm",
    [
      "-scale-to",
      String(config.extraction.ocrLongSidePx),
      "-f",
      String(pageNumber),
      "-l",
      String(pageNumber),
      "-png",
      "-singlefile",
      pdfFile,
      imageBasePath,
    ],
    { timeout: config.extraction.ocrTimeoutMs },
  );
  try {
    const { stdout } = await executeFile(
      "tesseract",
      [`${imageBasePath}.png`, "stdout", "-l", config.extraction.ocrLanguages],
      {
        timeout: config.extraction.ocrTimeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "utf8",
      },
    );
    return stdout;
  } finally {
    await fs.rm(`${imageBasePath}.png`, { force: true });
  }
}

export async function extractPdf(bytes: Buffer): Promise<ExtractionResult> {
  const temporaryDirectory = await fs.mkdtemp(
    path.join(os.tmpdir(), "docintel-"),
  );
  const pdfFile = path.join(temporaryDirectory, "in.pdf");
  try {
    await fs.writeFile(pdfFile, bytes);

    let extractedText: string;
    try {
      const { stdout } = await executeFile(
        "pdftotext",
        ["-layout", "-enc", "UTF-8", pdfFile, "-"],
        {
          timeout: config.extraction.timeoutMs,
          maxBuffer: 512 * 1024 * 1024,
          encoding: "utf8",
        },
      );
      extractedText = stdout;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      // Corrupt, encrypted or otherwise unreadable: retrying will not help.
      throw new PermanentIngestError(
        `PDF text extraction failed: ${errorMessage.split("\n")[0]}`,
      );
    }

    const pageTexts = splitPages(extractedText);
    if (pageTexts.length === 0)
      throw new PermanentIngestError("PDF has no pages");

    const ocrPages: number[] = [];
    if (config.extraction.ocrEnabled) {
      for (let pageIndex = 0; pageIndex < pageTexts.length; pageIndex++) {
        const significantCharacterCount = pageTexts[pageIndex]!.replace(
          /\s/g,
          "",
        ).length;
        if (significantCharacterCount >= config.extraction.ocrMinChars)
          continue;
        try {
          const ocrText = normalizePageText(
            await ocrPage(pdfFile, temporaryDirectory, pageIndex + 1),
          );
          if (ocrText.length > significantCharacterCount) {
            pageTexts[pageIndex] = ocrText;
            ocrPages.push(pageIndex + 1);
          }
        } catch (error) {
          logger.warn(
            { err: error, page: pageIndex + 1 },
            "OCR failed for page; keeping extracted text",
          );
        }
      }
    }

    const method =
      ocrPages.length === 0
        ? "pdftotext"
        : ocrPages.length === pageTexts.length
          ? "ocr"
          : "pdftotext+ocr";
    return {
      pages: pageTexts.map((text, pageIndex) => ({
        page: pageIndex + 1,
        text,
      })),
      method,
      ocrPages,
    };
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
}
