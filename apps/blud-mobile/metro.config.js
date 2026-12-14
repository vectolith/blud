/**
 * Metro, taught about the monorepo.
 *
 * @blud/sdk and @blud/transport are file: links into ../../packages, so the
 * real files live outside this project root. Without the workspace in
 * watchFolders Metro refuses to follow the symlinks, and without the workspace
 * node_modules on the lookup path @blud/sdk cannot resolve @blud/transport.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
const path = require("node:path");

const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, "../..");

const config = getDefaultConfig(projectRoot);

config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, "node_modules"),
  path.resolve(workspaceRoot, "node_modules")
];

module.exports = config;
