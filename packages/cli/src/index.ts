/**
 * @blud/cli - the Blud command-line client.
 *
 * "blud" (main.js) is the executable; this module is the same CLI as a
 * function: runCli(argv, io) returns the exit code.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
export { CLI_VERSION, createProcessIo, runCli, type CliIo } from "./cli.js";
export { configDir, configPath, readConfig, writeConfig, type CliConfig } from "./config.js";
