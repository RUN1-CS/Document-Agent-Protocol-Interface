// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

import pino from "pino";
import { config } from "./config.js";

export const logger = pino({ level: config.logLevel });
