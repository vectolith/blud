/**
 * Subtle typing indicator: three dots pulsing in sequence while a turn
 * is in flight and has not produced text yet. Clean interface, no mascot.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useEffect, useRef } from "react";
import { Animated, StyleSheet, View } from "react-native";

export function TypingDots({ color = "#8a8f98" }: { color?: string }) {
  const values = useRef([new Animated.Value(0.3), new Animated.Value(0.3), new Animated.Value(0.3)]).current;

  useEffect(() => {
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
  }, [values]);

  return (
    <View style={styles.row} accessibilityLabel="Blud is working">
      {values.map((value, i) => (
        <Animated.View key={i} style={[styles.dot, { backgroundColor: color, opacity: value }]} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", gap: 5, alignItems: "center", paddingVertical: 6 },
  dot: { width: 7, height: 7, borderRadius: 99 }
});
