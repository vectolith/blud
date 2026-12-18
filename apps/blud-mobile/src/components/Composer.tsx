/**
 * The composer: a slim single-line pill (48px) pinned to the bottom.
 * "+" on the left, mic on the right while empty, send disc replaces the
 * mic once there is text, and morphs to stop in the same spot while
 * responding. It grows line by line up to 5 lines, then scrolls inside;
 * the radius relaxes from full pill to 24px when multiline.
 *
 * The discs are 40px visually; hitSlop takes every target past 44px.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { LayoutAnimation, Pressable, StyleSheet, TextInput, View } from "react-native";

import { useTheme } from "../theme/theme";
import { radii, typography } from "../theme/tokens";
import { Icon } from "./Icon";
import { withPressed } from "./pressable";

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

export interface ComposerHandle {
  focus: () => void;
}

const LINE = 22;
const MAX_LINES = 5;
/** One line of text plus the input's vertical padding. */
const SINGLE_LINE_HEIGHT = LINE + 18;

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  { value, onChangeText, onSend, placeholder, disabled = false, busy = false, onStop, onAttach, onMic },
  ref
) {
  const { palette } = useTheme();
  const inputRef = useRef<React.ElementRef<typeof TextInput>>(null);
  const [focused, setFocused] = useState(false);
  const [contentHeight, setContentHeight] = useState(0);
  const hasText = value.trim().length > 0;
  const canSend = !disabled && !busy && hasText;
  // Derived from the measured height alone: a restored multiline draft is
  // multiline on first paint, with no single-line baseline to wait for.
  const multiline = contentHeight > SINGLE_LINE_HEIGHT + 4;

  useImperativeHandle(ref, () => ({ focus: () => inputRef.current?.focus() }), []);

  // Ease the pill's radius/height change when it crosses into multiline
  // (and back after sending) instead of snapping.
  const wasMultiline = useRef(multiline);
  useEffect(() => {
    if (wasMultiline.current !== multiline) {
      wasMultiline.current = multiline;
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }
  }, [multiline]);

  return (
    <View
      style={[
        styles.wrap,
        {
          backgroundColor: palette.surfaceRaised,
          borderColor: focused ? palette.ring : palette.border,
          borderRadius: multiline ? 24 : radii.pill,
          opacity: disabled ? 0.55 : 1
        }
      ]}
    >
      {onAttach ? (
        <Pressable
          onPress={onAttach}
          disabled={disabled}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel="Attach"
          accessibilityState={{ disabled }}
          style={withPressed(styles.sideBtn, disabled)}
        >
          <Icon name="plus" size={22} color={palette.onSurface} />
        </Pressable>
      ) : null}
      <TextInput
        ref={inputRef}
        value={value}
        onChangeText={onChangeText}
        onContentSizeChange={(e) => setContentHeight(e.nativeEvent.contentSize.height)}
        placeholder={placeholder}
        placeholderTextColor={palette.onSurfaceMuted}
        selectionColor={palette.accent}
        style={[typography.body, styles.input, { color: palette.onSurface }]}
        multiline
        editable={!disabled}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        accessibilityLabel="Message"
        accessibilityState={{ disabled }}
      />
      {busy && onStop ? (
        <Pressable
          onPress={onStop}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel="Stop reply"
          style={withPressed([styles.send, { backgroundColor: palette.onSurface }])}
        >
          <Icon name="stop" size={18} color={palette.surface} />
        </Pressable>
      ) : hasText ? (
        <Pressable
          onPress={onSend}
          disabled={!canSend}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel="Send"
          accessibilityState={{ disabled: !canSend }}
          style={withPressed(
            [styles.send, { backgroundColor: canSend ? palette.accent : palette.surfaceInset }],
            !canSend
          )}
        >
          <Icon
            name="send"
            size={18}
            color={canSend ? palette.accentContrast : palette.onSurfaceMuted}
          />
        </Pressable>
      ) : onMic && !busy ? (
        <Pressable
          onPress={onMic}
          disabled={disabled}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel="Dictate"
          accessibilityState={{ disabled }}
          style={withPressed(styles.sideBtn, disabled)}
        >
          <Icon name="mic" size={22} color={palette.onSurface} />
        </Pressable>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: {
    flexDirection: "row",
    alignItems: "flex-end",
    borderWidth: 1,
    // 1 border + 3 + 40px disc + 3 + 1 border = the 48px pill, exactly.
    paddingHorizontal: 4,
    paddingVertical: 3,
    gap: 2,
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
