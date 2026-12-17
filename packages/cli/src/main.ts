#!/usr/bin/env node
/**
 * The "blud" executable: runCli over the real process streams.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { createProcessIo, runCli } from "./cli.js";

process.exitCode = await runCli(process.argv.slice(2), createProcessIo());
