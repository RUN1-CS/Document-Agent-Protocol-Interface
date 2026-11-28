// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import fs from "node:fs/promises";
import path from "node:path";
import mysql from "mysql2/promise";
import type { RowDataPacket } from "mysql2/promise";
import type { SourceConfig } from "../config.js";
import { config } from "../config.js";
import { PermanentIngestError } from "../util/errors.js";
import type {
  DocumentSource,
  SourceDocument,
  SourceRecordMeta,
} from "./types.js";

const quoteIdentifier = (identifier: string) =>
  `\`${identifier.replace(/`/g, "``")}\``;

function jsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return undefined; // never copy binary columns into metadata
  if (typeof value === "bigint") return value.toString();
  return value;
}

const asDate = (value: unknown): Date | null => {
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === "string" || typeof value === "number") {
    const parsedDate = new Date(value);
    return Number.isNaN(parsedDate.getTime()) ? null : parsedDate;
  }
  return null;
};

export class MariaDbSource implements DocumentSource {
  readonly kind = "mariadb";
  readonly hasUpdatedColumn: boolean;
  private readonly pool: mysql.Pool;
  private readonly table: string;
  private readonly filter: string;

  constructor(private readonly sourceConfig: SourceConfig) {
    this.hasUpdatedColumn = !!sourceConfig.updatedColumn;
    this.table = sourceConfig.table.split(".").map(quoteIdentifier).join(".");
    this.filter = sourceConfig.filter ? ` AND (${sourceConfig.filter})` : "";
    this.pool = mysql.createPool({
      host: sourceConfig.host,
      port: sourceConfig.port,
      user: sourceConfig.user,
      password: sourceConfig.password,
      database: sourceConfig.database,
      timezone: sourceConfig.timezone,
      connectionLimit: 5,
      supportBigNumbers: true,
      bigNumberStrings: true,
    });
  }

  private metadataSelect(): string {
    const columns = this.sourceConfig;
    const selectedColumns = [
      `${quoteIdentifier(columns.idColumn)} AS __id`,
      `${quoteIdentifier(columns.filenameColumn)} AS __filename`,
    ];
    if (columns.typeColumn)
      selectedColumns.push(`${quoteIdentifier(columns.typeColumn)} AS __type`);
    if (columns.updatedColumn)
      selectedColumns.push(
        `${quoteIdentifier(columns.updatedColumn)} AS __updated`,
      );
    if (columns.versionColumn)
      selectedColumns.push(
        `${quoteIdentifier(columns.versionColumn)} AS __version`,
      );
    columns.metadataColumns.forEach((columnName, index) =>
      selectedColumns.push(`${quoteIdentifier(columnName)} AS __m${index}`),
    );
    return selectedColumns.join(", ");
  }

  private mapMetadata(row: RowDataPacket): SourceRecordMeta {
    const metadata: Record<string, unknown> = {};
    this.sourceConfig.metadataColumns.forEach((columnName, index) => {
      const value = jsonSafe(row[`__m${index}`]);
      if (value !== undefined) metadata[columnName] = value;
    });
    return {
      sourceId: String(row.__id),
      filename: String(row.__filename ?? row.__id),
      documentType: row.__type != null ? String(row.__type) : null,
      updatedAt: asDate(row.__updated),
      version: row.__version != null ? String(row.__version) : null,
      metadata,
    };
  }

  async getMetadata(sourceId: string): Promise<SourceRecordMeta | null> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT ${this.metadataSelect()} FROM ${this.table} WHERE ${quoteIdentifier(this.sourceConfig.idColumn)} = ?${this.filter} LIMIT 1`,
      [sourceId],
    );
    return rows[0] ? this.mapMetadata(rows[0]) : null;
  }

  async fetch(sourceId: string): Promise<SourceDocument | null> {
    const columns = this.sourceConfig;
    const contentColumn =
      columns.contentKind === "blob"
        ? columns.blobColumn!
        : columns.pathColumn!;
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT ${this.metadataSelect()}, ${quoteIdentifier(contentColumn)} AS __content FROM ${this.table}
        WHERE ${quoteIdentifier(columns.idColumn)} = ?${this.filter} LIMIT 1`,
      [sourceId],
    );
    const row = rows[0];
    if (!row) return null;
    const metadata = this.mapMetadata(row);

    let bytes: Buffer;
    if (columns.contentKind === "blob") {
      const contentValue = row.__content;
      if (contentValue == null)
        throw new PermanentIngestError(
          `Record ${sourceId} has an empty ${contentColumn} column`,
        );
      bytes = Buffer.isBuffer(contentValue)
        ? contentValue
        : Buffer.from(String(contentValue), "binary");
    } else {
      const relativePath = row.__content;
      if (!relativePath)
        throw new PermanentIngestError(
          `Record ${sourceId} has an empty ${contentColumn} column`,
        );
      const rootDirectory = path.resolve(columns.filesRoot);
      const fullPath = path.resolve(rootDirectory, String(relativePath));
      if (
        fullPath !== rootDirectory &&
        !fullPath.startsWith(rootDirectory + path.sep)
      ) {
        throw new PermanentIngestError(
          `Path for record ${sourceId} escapes SOURCE_FILES_ROOT`,
        );
      }
      let fileStats;
      try {
        fileStats = await fs.stat(fullPath);
      } catch {
        throw new PermanentIngestError(
          `File for record ${sourceId} not found under SOURCE_FILES_ROOT: ${relativePath}`,
        );
      }
      if (fileStats.size > config.ingestion.maxPdfBytes) {
        throw new PermanentIngestError(
          `File for record ${sourceId} exceeds MAX_PDF_MB`,
        );
      }
      bytes = await fs.readFile(fullPath);
    }
    return { ...metadata, bytes };
  }

  async searchCatalog(
    text: string,
    limit: number,
  ): Promise<SourceRecordMeta[]> {
    const likePattern = `%${text.replace(/[|%_]/g, (character) => `|${character}`)}%`;
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT ${this.metadataSelect()} FROM ${this.table}
        WHERE (${quoteIdentifier(this.sourceConfig.filenameColumn)} LIKE ? ESCAPE '|' OR CAST(${quoteIdentifier(this.sourceConfig.idColumn)} AS CHAR) = ?)${this.filter}
        ORDER BY ${this.sourceConfig.updatedColumn ? `${quoteIdentifier(this.sourceConfig.updatedColumn)} DESC` : `${quoteIdentifier(this.sourceConfig.idColumn)} DESC`}
        LIMIT ?`,
      [likePattern, text, limit],
    );
    return rows.map((row) => this.mapMetadata(row));
  }

  async listUpdatedSince(since: Date, offset: number, limit: number) {
    const updatedColumn = this.sourceConfig.updatedColumn;
    if (!updatedColumn)
      throw new Error(
        "SOURCE_UPDATED_COLUMN is required for priority indexing",
      );
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT ${quoteIdentifier(this.sourceConfig.idColumn)} AS __id, ${quoteIdentifier(updatedColumn)} AS __updated FROM ${this.table}
        WHERE ${quoteIdentifier(updatedColumn)} >= ?${this.filter}
        ORDER BY ${quoteIdentifier(updatedColumn)} DESC, ${quoteIdentifier(this.sourceConfig.idColumn)} DESC LIMIT ? OFFSET ?`,
      [since, limit, offset],
    );
    return rows
      .map((row) => ({
        sourceId: String(row.__id),
        updatedAt: asDate(row.__updated),
      }))
      .filter(
        (record): record is { sourceId: string; updatedAt: Date } =>
          record.updatedAt !== null,
      );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
