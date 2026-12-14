/**
 * Settings: appearance, with the runtime connection beside it in the next commit.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { layout, radii, spacing, typography } from "../theme/tokens";
import { useTheme, type ThemeMode } from "../theme/theme";

const MODES: { id: ThemeMode; label: string }[] = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" }
];

export interface SettingsScreenProps {
  onBack: () => void;
}

export function SettingsScreen({ onBack }: SettingsScreenProps) {
  const { palette, mode, setMode } = useTheme();
  const insets = useSafeAreaInsets();

  return (
    <View style={[styles.root, { backgroundColor: palette.surface, paddingTop: insets.top }]}>
      <View style={styles.header}>
        <Pressable onPress={onBack} accessibilityRole="button" accessibilityLabel="Back">
          <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>Back</Text>
        </Pressable>
        <Text style={[typography.title, { color: palette.onSurface }]}>Settings</Text>
        <View style={styles.spacer} />
      </View>

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={[typography.caption, styles.sectionLabel, { color: palette.onSurfaceMuted }]}>APPEARANCE</Text>
        <View style={[styles.group, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
          {MODES.map((option) => {
            const selected = option.id === mode;
            return (
              <Pressable
                key={option.id}
                onPress={() => setMode(option.id)}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                style={[
                  styles.mode,
                  {
                    backgroundColor: selected ? palette.accent : "transparent",
                    borderColor: selected ? palette.accent : palette.border
                  }
                ]}
              >
                <Text
                  style={[
                    typography.caption,
                    { color: selected ? palette.accentContrast : palette.onSurfaceMuted }
                  ]}
                >
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: layout.gutter,
    paddingVertical: spacing.md
  },
  spacer: { width: 40 },
  content: { paddingHorizontal: layout.gutter, paddingTop: spacing.lg, paddingBottom: spacing.xxl },
  sectionLabel: { letterSpacing: 1, marginBottom: spacing.sm },
  group: {
    flexDirection: "row",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    padding: spacing.xs,
    gap: spacing.xs
  },
  mode: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth
  }
});
