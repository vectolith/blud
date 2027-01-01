/**
 * One pressed/disabled treatment for every tappable surface, so no button
 * ever feels dead: pressed dims, disabled dims further and stays dim.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { StyleProp, ViewStyle } from "react-native";

export function withPressed(
  style: StyleProp<ViewStyle>,
  disabled = false
): (state: { pressed: boolean }) => StyleProp<ViewStyle> {
  return ({ pressed }) => [
    style,
    pressed && !disabled ? { opacity: 0.75, transform: [{ scale: 0.97 }] } : null,
    disabled ? { opacity: 0.45 } : null
  ];
}
