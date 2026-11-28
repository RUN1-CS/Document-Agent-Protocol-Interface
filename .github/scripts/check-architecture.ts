// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { readdir, readFile } from "node:fs/promises";
import { extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(
  fileURLToPath(new URL("../..", import.meta.url)),
);
const sourceRoot = resolve(repositoryRoot, "src");
const sourceExtensions = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx"]);
const errors: string[] = [];

async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      if (!["dist", "node_modules", ".git"].includes(entry.name)) {
        files.push(...(await listFiles(path)));
      }
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

for (const file of await listFiles(sourceRoot)) {
  if (!sourceExtensions.has(extname(file))) continue;
  const source = await readFile(file, "utf8");
  const relativeFile = relative(repositoryRoot, file);

  for (const line of source.split(/\r?\n/)) {
    if (
      /^\s*import\s+(?!type\b)/.test(line) &&
      /\bfrom\s*["'](?:pg|mysql2|postgres)["']/.test(line) &&
      !file.startsWith(resolve(sourceRoot, "db"))
    ) {
      errors.push(
        `${relativeFile}: runtime database imports must stay in src/db.`,
      );
    }
  }

  if (
    /\bexec\s*\(|\bexecSync\s*\(/.test(source) &&
    !file.startsWith(resolve(sourceRoot, "cli"))
  ) {
    errors.push(
      `${relativeFile}: shell execution should be kept in CLI or explicitly isolated code.`,
    );
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`::error::${error}`);
  process.exitCode = 1;
} else {
  console.log("DAPI source structure holds.");
}
