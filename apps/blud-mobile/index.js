/**
 * Blud mobile entry point: registerRootComponent around App, which is what Expo
 * expects from a managed app with no hand-written native entry.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { registerRootComponent } from "expo";

import "./src/lib/polyfills";

import App from "./App";

registerRootComponent(App);
