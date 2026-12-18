/**
 * blud's own mascot, restored: a circular avatar with the "blud" name
 * pill overlapping its lower edge, centered in the header. One instance
 * per screen — the home greeting uses a larger version of the same
 * lockup instead of a second mascot, and while a reply is working the
 * blink (MascotBlink) is the only other appearance.
 *
 * While work is in flight the header avatar breathes (a gentle pulse)
 * and a status pill under the name says what blud is doing and for how
 * long. Reduce Motion stills the pulse; the words carry the state.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Image, StyleSheet, Text, View } from "react-native";

import { useTheme } from "../theme/theme";
import { radii, shadows, typography } from "../theme/tokens";

const MASCOT = require("../../assets/mascot-blob.png");

export function MascotAvatar({ size = 44, busy = false }: { size?: number; busy?: boolean }) {
  const { palette } = useTheme();
  const pulse = useRef(new Animated.Value(1)).current;
  const [reduceMotion, setReduceMotion] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void AccessibilityInfo.isReduceMotionEnabled()
      .catch(() => false)
      .then((enabled) => {
        if (!cancelled) setReduceMotion(enabled);
      });
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduceMotion);
    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (!busy || reduceMotion) {
      pulse.stopAnimation();
      Animated.timing(pulse, { toValue: 1, duration: 160, useNativeDriver: true }).start();
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1.07, duration: 620, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 1, duration: 620, useNativeDriver: true })
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [busy, pulse, reduceMotion]);

  return (
    <Animated.View
      accessibilityRole="image"
      accessibilityLabel="blud"
      style={[
        styles.avatar,
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: palette.surfaceRaised,
          borderColor: busy ? palette.live : palette.border,
          transform: [{ scale: pulse }]
        }
      ]}
    >
      {/* The blob art carries transparent padding; oversize it slightly
          so the face fills the circle instead of floating in it. */}
      <Image
        source={MASCOT}
        resizeMode="cover"
        style={{ width: size * 1.12, height: size * 1.12 }}
      />
    </Animated.View>
  );
}

/**
 * Avatar with the name pill overlapping under it, as one centered
 * lockup. With `status` (working activity + elapsed, from the shell)
 * a second pill sits under the name while work runs.
 */
export function MascotHeader({
  size = 44,
  busy = false,
  status
}: {
  size?: number;
  busy?: boolean;
  status?: string | null;
}) {
  const { palette } = useTheme();
  return (
    <View style={styles.lockup} accessibilityLabel={status ? "blud, " + status : "blud"}>
      <MascotAvatar size={size} busy={busy} />
      <View
        style={[
          styles.namePill,
          shadows.card,
          { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
        ]}
      >
        <Text style={[typography.label, { color: palette.onSurface }]}>blud</Text>
      </View>
      {status ? (
        <View
          accessibilityLiveRegion="polite"
          style={[
            styles.statusPill,
            shadows.card,
            { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
          ]}
        >
          <View style={[styles.liveDot, { backgroundColor: palette.live }]} />
          <Text numberOfLines={1} style={[typography.caption, { color: palette.onSurface }]}>
            {status}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  avatar: {
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center"
  },
  lockup: { alignItems: "center" },
  namePill: {
    marginTop: -10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: 10,
    paddingVertical: 1,
    zIndex: 1
  },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    marginTop: 4,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: 9,
    paddingVertical: 2,
    zIndex: 1
  },
  liveDot: { width: 7, height: 7, borderRadius: 4 }
});
