/**
 * Download progress for blud on-device: a flat bar plus the percentage,
 * shared by the conversation consent card and Settings so the two never
 * describe the same download differently.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { StyleSheet, Text, View } from "react-native";

import { useTheme } from "../theme/theme";
import { radii, spacing, typography } from "../theme/tokens";

export function DownloadProgress({ fraction, label }: { fraction: number; label: string }) {
  const { palette } = useTheme();
  const clamped = Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0;
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(clamped * 100) }}
      style={styles.wrap}
    >
      <View style={[styles.track, { backgroundColor: palette.surfaceInset }]}>
        <View
          style={[styles.fill, { backgroundColor: palette.accent, width: `${Math.round(clamped * 100)}%` }]}
        />
      </View>
      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
        {Math.round(clamped * 100)}%
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  track: { flex: 1, height: 6, borderRadius: radii.pill, overflow: "hidden" },
  fill: { height: "100%", borderRadius: radii.pill }
});
