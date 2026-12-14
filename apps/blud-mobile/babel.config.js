/**
 * One preset: babel-preset-expo carries the React Native and Expo transforms.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
module.exports = function config(api) {
  api.cache(true);
  return { presets: ["babel-preset-expo"] };
};
