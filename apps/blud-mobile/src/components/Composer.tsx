/**
 * The composer: a slim single-line pill (48px) pinned to the bottom.
 * "+" on the left only when an attach handler exists; on the right the
 * mic (when a dictation handler exists) sits beside the 36px send disc
 * once there is text. While responding the composer stays usable and
 * the single disc morphs send -> stop in the same spot; queueing a
 * follow-up (the caller decides steer vs task) moves to a Queue chip
 * above the pill, shown only while busy with text. No handler, no
 * button — nothing dead renders (no dictation handler exists in the
 * app yet, so no mic renders; Settings says so honestly). It
 * grows line by line up to 5 lines, then scrolls inside; the radius
 * relaxes from full pill to 24px when multiline.
 *
 * The discs are 36px visually; hitSlop takes every target past 44px.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { LayoutAnimation, Pressable, StyleSheet, Text, TextInput, View } from "react-native";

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
  /** Optional: rendered beside send only when provided. */
  onMic?: () => void;
}

export interface ComposerHandle {
  focus: () => void;
}

const LINE = 22;
const MAX_LINES = 5;
/** One line of text plus the input's vertical padding. */
const SINGLE_LINE_HEIGHT = LINE + 14;

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  { value, onChangeText, onSend, placeholder, disabled = false, busy = false, onStop, onAttach, onMic },
  ref
) {
  const { palette } = useTheme();
  const inputRef = useRef<React.ElementRef<typeof TextInput>>(null);
  const [focused, setFocused] = useState(false);
  const [contentHeight, setContentHeight] = useState(0);
  const hasText = value.trim().length > 0;
  const canSend = !disabled && hasText;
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

  const showQueueChip = busy && !!onStop && hasText;
  return (
    <View style={styles.outer}>
      {showQueueChip ? (
        <Pressable
          onPress={onSend}
          disabled={!canSend}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel="Queue message"
          accessibilityHint="Queues this message for after the current reply"
          accessibilityState={{ disabled: !canSend }}
          style={withPressed(
            [
              styles.queueChip,
              { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
            ],
            !canSend
          )}
        >
          <Icon name="queue" size={15} color={palette.accent} />
          <Text style={[typography.label, { color: palette.onSurface }]}>Queue message</Text>
        </Pressable>
      ) : null}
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
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Attach"
          accessibilityState={{ disabled }}
          style={withPressed(styles.sideBtn, disabled)}
        >
          <Icon name="plus" size={21} color={palette.onSurface} />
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
      {onMic && !busy ? (
        <Pressable
          onPress={onMic}
          disabled={disabled}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Dictate"
          accessibilityState={{ disabled }}
          style={withPressed(styles.sideBtn, disabled)}
        >
          <Icon name="mic" size={21} color={palette.onSurface} />
        </Pressable>
      ) : null}
      {busy && onStop ? (
        /* The one disc morphs send -> stop in place while responding;
           queueing lives on the chip above, never a second disc. */
        <Pressable
          onPress={onStop}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Stop reply"
          accessibilityHint={
            hasText ? "Queue this message with the Queue chip above instead" : undefined
          }
          style={withPressed([styles.send, { backgroundColor: palette.onSurface }])}
        >
          <Icon name="stop" size={16} color={palette.surface} />
        </Pressable>
      ) : hasText ? (
        <Pressable
          onPress={onSend}
          disabled={!canSend}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={busy ? "Queue message" : "Send"}
          accessibilityHint={
            busy ? "Queues this message for after the current reply" : undefined
          }
          accessibilityState={{ disabled: !canSend }}
          style={withPressed(
            [styles.send, { backgroundColor: canSend ? palette.accent : palette.surfaceInset }],
            !canSend
          )}
        >
          <Icon
            name={busy ? "queue" : "send"}
            size={17}
            color={canSend ? palette.accentContrast : palette.onSurfaceMuted}
          />
        </Pressable>
      ) : null}
    </View>
    </View>
  );
});

const styles = StyleSheet.create({
  outer: {
    flexDirection: "column",
    gap: 6
  },
  queueChip: {
    alignSelf: "flex-end",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderRadius: radii.pill
  },
  wrap: {
    flexDirection: "row",
    alignItems: "flex-end",
    borderWidth: 1,
    // 1 border + 5 + 36px disc + 5 + 1 border = the 48px pill, exactly.
    paddingHorizontal: 5,
    paddingVertical: 5,
    gap: 2,
    minHeight: 48
  },
  input: {
    flex: 1,
    minHeight: 36,
    maxHeight: LINE * MAX_LINES + 14,
    paddingTop: 7,
    paddingBottom: 7,
    paddingHorizontal: 8,
    fontSize: 16,
    lineHeight: LINE
  },
  sideBtn: {
    width: 36,
    height: 36,
    minWidth: 36,
    minHeight: 36,
    aspectRatio: 1,
    flexShrink: 0,
    flexGrow: 0,
    padding: 0,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center"
  },
  send: {
    width: 36,
    height: 36,
    minWidth: 36,
    minHeight: 36,
    aspectRatio: 1,
    flexShrink: 0,
    flexGrow: 0,
    padding: 0,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center"
  }
});
