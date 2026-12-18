/**
 * The composer: a slim single-line pill (~48px) pinned to the bottom.
 * "+" on the left, mic on the right while empty, send disc replaces the
 * mic once there is text, and morphs to stop in the same spot while
 * responding. It grows line by line up to 5 lines, then scrolls inside;
 * the radius relaxes from full pill to 24px when multiline.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useRef, useState } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";

import { radii, typography } from "../theme/tokens";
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
  /** Optional: rendered as the "+" button only when provided. */
  onAttach?: () => void;
  /** Optional: rendered as the mic button (empty state) only when provided. */
  onMic?: () => void;
}

const LINE = 22;
const MAX_LINES = 5;

export function Composer({
  value,
  onChangeText,
  onSend,
  placeholder,
  disabled = false,
  busy = false,
  onStop,
  onAttach,
  onMic
}: ComposerProps) {
  const { palette } = useTheme();
  const [focused, setFocused] = useState(false);
  const [contentHeight, setContentHeight] = useState(0);
  const baseline = useRef(0); // single-line content height, platform-specific
  const hasText = value.trim().length > 0;
  const canSend = !disabled && !busy && hasText;
  const multiline = baseline.current > 0 && contentHeight > baseline.current + 4;

  return (
    <View
      style={[
        styles.wrap,
        {
          backgroundColor: palette.surfaceRaised,
          borderColor: focused ? palette.ring : palette.border,
          borderRadius: multiline ? 24 : 999
        }
      ]}
    >
      {onAttach ? (
        <Pressable
          onPress={onAttach}
          accessibilityRole="button"
          accessibilityLabel="Attach"
          style={styles.sideBtn}
        >
          <Icon name="plus" size={22} color={palette.onSurface} />
        </Pressable>
      ) : null}
      <TextInput
        value={value}
        onChangeText={onChangeText}
        onContentSizeChange={(e) => {
          const h = e.nativeEvent.contentSize.height;
          if (!value) baseline.current = h;
          setContentHeight(h);
        }}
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
      ) : hasText ? (
        <Pressable
          onPress={onSend}
          disabled={!canSend}
          accessibilityRole="button"
          accessibilityLabel="Send"
          style={[styles.send, { backgroundColor: canSend ? palette.accent : palette.surfaceRaised }]}
        >
          <Icon name="send" size={18} color={canSend ? palette.accentContrast : palette.onSurfaceMuted} />
        </Pressable>
      ) : onMic ? (
        <Pressable
          onPress={onMic}
          accessibilityRole="button"
          accessibilityLabel="Dictate"
          style={styles.sideBtn}
        >
          <Icon name="mic" size={22} color={palette.onSurface} />
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: "row",
    alignItems: "flex-end",
    borderWidth: 1,
    paddingHorizontal: 3,
    paddingVertical: 3,
    gap: 1,
    minHeight: 48
  },
  input: {
    flex: 1,
    minHeight: 40,
    maxHeight: LINE * MAX_LINES + 18,
    paddingTop: 9,
    paddingBottom: 9,
    paddingHorizontal: 8,
    fontSize: 16,
    lineHeight: LINE
  },
  sideBtn: {
    width: 40,
    height: 40,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  send: {
    width: 40,
    height: 40,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center"
  }
});
