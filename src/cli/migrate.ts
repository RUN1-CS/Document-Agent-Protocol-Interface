// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import { migrate, assertEmbeddingDimension } from "../db/migrate.js";
import { pool } from "../db/pool.js";

await migrate();
await assertEmbeddingDimension();
await pool.end();
console.log("migrations applied");
