/**
 * The composer: a field, a focus ring and a send disc, pinned to the bottom.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import { radii, spacing, typography } from "../theme/tokens";
import { useTheme } from "../theme/theme";

export interface ComposerProps {
  value: string;
  onChangeText: (value: string) => void;
  onSend: () => void;
  placeholder: string;
  disabled?: boolean;
  busy?: boolean;
}

export function Composer({
  value,
  onChangeText,
  onSend,
  placeholder,
  disabled = false,
  busy = false
}: ComposerProps) {
  const { palette } = useTheme();
  const [focused, setFocused] = useState(false);
  const canSend = !disabled && !busy && value.trim().length > 0;

  return (
    <View
      style={[
        styles.wrap,
        {
          backgroundColor: palette.surfaceInset,
          borderColor: focused ? palette.ring : palette.border
        }
      ]}
    >
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={palette.onSurfaceMuted}
        style={[typography.body, styles.input, { color: palette.onSurface }]}
        multiline
        editable={!disabled}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        accessibilityLabel="Message"
      />
      <Pressable
        onPress={onSend}
        disabled={!canSend}
        accessibilityRole="button"
        accessibilityLabel="Send"
        style={[styles.send, { backgroundColor: canSend ? palette.accent : palette.surfaceRaised }]}
      >
        <Text style={[styles.glyph, { color: canSend ? palette.accentContrast : palette.onSurfaceMuted }]}>{"\u2191"}</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: "row",
    alignItems: "flex-end",
    borderWidth: 1,
    borderRadius: radii.lg,
    paddingLeft: spacing.lg,
    paddingRight: spacing.sm,
    paddingVertical: spacing.sm,
    gap: spacing.sm
  },
  input: { flex: 1, maxHeight: 120, paddingTop: spacing.sm, paddingBottom: spacing.sm },
  send: {
    width: 36,
    height: 36,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  glyph: { fontSize: 18, lineHeight: 20 }
});
