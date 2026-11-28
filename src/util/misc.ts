// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import crypto from "node:crypto";

export const sleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

export const sha256Hex = (value: Buffer | string): string =>
  crypto.createHash("sha256").update(value).digest("hex");

/** pgvector text literal, usable as `$1::vector`. */
export const toVector = (values: number[]): string => `[${values.join(",")}]`;

export function safeEqual(leftValue: string, rightValue: string): boolean {
  const leftHash = crypto.createHash("sha256").update(leftValue).digest();
  const rightHash = crypto.createHash("sha256").update(rightValue).digest();
  return crypto.timingSafeEqual(leftHash, rightHash);
}

export function looksLikePdf(buffer: Buffer): boolean {
  return buffer.subarray(0, 1024).includes("%PDF-");
}

/** Escape a user string for use inside ILIKE '%...%' (default backslash escape). */
export const escapeLike = (text: string): string =>
  text.replace(/[\\%_]/g, (character) => `\\${character}`);
