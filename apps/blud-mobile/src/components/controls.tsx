/**
 * Small shared controls: a compact segmented selector used by the
 * personality dials (proactivity, caution), goal status, and the
 * queue steer/task toggle. One implementation so every dial looks
 * and behaves the same.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { Pressable, StyleSheet, Text, View } from "react-native";

import { useTheme } from "../theme/theme";
import { radii, spacing, typography } from "../theme/tokens";
import { withPressed } from "./pressable";

export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled = false,
  compact = false
}: {
  label: string;
  options: { id: T; label: string }[];
  value: T;
  onChange: (next: T) => void;
  disabled?: boolean;
  /** Slim 30px options for the queue steer/task row above the composer. */
  compact?: boolean;
}) {
  const { palette } = useTheme();
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      style={[
        styles.wrap,
        { backgroundColor: palette.surfaceInset, borderColor: palette.border, opacity: disabled ? 0.55 : 1 }
      ]}
    >
      {options.map((option) => {
        const selected = option.id === value;
        return (
          <Pressable
            key={option.id}
            onPress={() => onChange(option.id)}
            disabled={disabled}
            accessibilityRole="radio"
            accessibilityLabel={label + ": " + option.label}
            accessibilityState={{ selected, disabled }}
            style={withPressed([
              styles.option,
              compact ? styles.optionCompact : null,
              selected ? { backgroundColor: palette.surfaceRaised, borderColor: palette.border } : null
            ])}
          >
            <Text
              numberOfLines={1}
              style={[
                typography.label,
                { color: selected ? palette.onSurface : palette.onSurfaceMuted }
              ]}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: "row",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    padding: 3,
    gap: 2
  },
  option: {
    flex: 1,
    minHeight: 38,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "transparent",
    paddingHorizontal: spacing.sm
  },
  optionCompact: { minHeight: 30, paddingHorizontal: spacing.md }
});
