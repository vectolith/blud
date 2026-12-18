/**
 * Subtle typing indicator: three dots pulsing in sequence while a turn
 * is in flight and has not produced text yet. Clean interface, no mascot.
 * With Reduce Motion on, the dots sit still at full opacity.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, StyleSheet, View } from "react-native";

import { useTheme } from "../theme/theme";


export function TypingDots({ color }: { color?: string }) {
  const { palette } = useTheme();
  const values = useRef([new Animated.Value(0.3), new Animated.Value(0.3), new Animated.Value(0.3)]).current;
  const [reduceMotion, setReduceMotion] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void AccessibilityInfo.isReduceMotionEnabled().then((enabled) => {
      if (!cancelled) setReduceMotion(enabled);
    });
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduceMotion);
    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (reduceMotion) {
      values.forEach((value) => value.setValue(0.7));
      return;
    }
    const animations = values.map((value, i) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(i * 160),
          Animated.timing(value, { toValue: 1, duration: 320, useNativeDriver: true }),
          Animated.timing(value, { toValue: 0.3, duration: 320, useNativeDriver: true }),
          Animated.delay(320)
        ])
      )
    );
    animations.forEach((a) => a.start());
    return () => animations.forEach((a) => a.stop());
  }, [reduceMotion, values]);

  return (
    <View
      style={styles.row}
      accessibilityRole="progressbar"
      accessibilityLabel="Blud is working"
    >
      {values.map((value, i) => (
        <Animated.View
          key={i}
          style={[styles.dot, { backgroundColor: color ?? palette.onSurfaceMuted, opacity: value }]}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", gap: 5, alignItems: "center", paddingVertical: 6 },
  dot: { width: 7, height: 7, borderRadius: 99 }
});
