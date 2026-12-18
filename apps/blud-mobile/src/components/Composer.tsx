/**
 * The composer: a field, a focus ring and a send disc, pinned to the bottom.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useState } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";

import { radii, spacing, typography } from "../theme/tokens";
import { Icon } from "./Icon";
import { useTheme } from "../theme/theme";

export interface ComposerProps {
  value: string;
  onChangeText: (value: string) => void;
  onSend: () => void;
  placeholder: string;
  disabled?: boolean;
  busy?: boolean;
  onStop?: () => void;
}

export function Composer({
  value,
  onChangeText,
  onSend,
  placeholder,
  disabled = false,
  busy = false,
  onStop
}: ComposerProps) {
  const { palette } = useTheme();
  const [focused, setFocused] = useState(false);
  const canSend = !disabled && !busy && value.trim().length > 0;

  return (
    <View
      style={[
        styles.wrap,
        {
          backgroundColor: palette.surfaceRaised,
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
      {busy && onStop ? (
        <Pressable
          onPress={onStop}
          accessibilityRole="button"
          accessibilityLabel="Stop reply"
          style={[styles.send, { backgroundColor: palette.onSurface }]}
        >
          <Icon name="stop" size={18} color={palette.surface} />
        </Pressable>
      ) : (
        <Pressable
          onPress={onSend}
          disabled={!canSend}
          accessibilityRole="button"
          accessibilityLabel="Send"
          style={[styles.send, { backgroundColor: canSend ? palette.accent : palette.surfaceRaised }]}
        >
          <Icon name="send" size={18} color={canSend ? palette.accentContrast : palette.onSurfaceMuted} />
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: "row",
    alignItems: "flex-end",
    borderWidth: 1,
    borderRadius: 28,
    paddingLeft: 16,
    paddingRight: spacing.sm,
    paddingVertical: 4,
    gap: spacing.sm
  },
  input: { flex: 1, maxHeight: 140, paddingTop: 10, paddingBottom: 10, fontSize: 16, lineHeight: 22 },
  send: {
    width: 40,
    height: 40,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center"
  }
});
