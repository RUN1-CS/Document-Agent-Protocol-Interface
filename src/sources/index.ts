// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { config } from "../config.js";
import { MariaDbSource } from "./mariadb.js";
import type { DocumentSource } from "./types.js";

let instance: DocumentSource | null | undefined;

/** null in standalone mode. */
export function getSource(): DocumentSource | null {
  if (instance === undefined) {
    instance =
      config.mode === "standalone" || !config.source
        ? null
        : new MariaDbSource(config.source);
  }
  return instance;
}

export async function closeSource(): Promise<void> {
  if (instance) await instance.close();
  instance = undefined;
}
