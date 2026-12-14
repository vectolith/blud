/**
 * The aurora orb: the app's one piece of brand.
 *
 * Two stacked linear gradients. expo-linear-gradient is the maintained gradient
 * view for Expo; a true radial gradient would mean pulling a drawing library in
 * for a single shape.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { LinearGradient } from "expo-linear-gradient";
import { StyleSheet, View } from "react-native";

import { useTheme } from "../theme/theme";

export function Orb({ size = 150 }: { size?: number }) {
  const { palette } = useTheme();

  return (
    <View style={[styles.frame, { width: size * 1.32, height: size * 1.32 }]}>
      <View
        style={{
          position: "absolute",
          width: size * 1.18,
          height: size * 1.18,
          borderRadius: size,
          backgroundColor: palette.accent,
          opacity: 0.1
        }}
      />
      <LinearGradient
        colors={palette.orb}
        locations={[0, 0.17, 0.33, 0.5, 0.66, 0.83, 1]}
        start={{ x: 0.12, y: 0.06 }}
        end={{ x: 0.88, y: 0.98 }}
        style={{ width: size, height: size, borderRadius: size / 2 }}
      >
        <LinearGradient
          colors={["rgba(255,255,255,0.34)", "rgba(255,255,255,0)"]}
          start={{ x: 0.25, y: 0 }}
          end={{ x: 0.7, y: 0.7 }}
          style={StyleSheet.absoluteFill}
        />
      </LinearGradient>
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { alignItems: "center", justifyContent: "center" }
});
