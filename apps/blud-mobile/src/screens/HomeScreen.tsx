/**
 * Home: the orb, then the entry points into the runtime.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Orb } from "../components/Orb";
import { layout, spacing, typography } from "../theme/tokens";
import { useTheme } from "../theme/theme";

export interface HomeScreenProps {
  onOpenSettings: () => void;
  onOpenSession: (sessionId: string) => void;
  onStartConversation: (draft: string) => void;
}

export function HomeScreen({ onOpenSettings }: HomeScreenProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  return (
    <View style={[styles.root, { backgroundColor: palette.surface, paddingTop: insets.top }]}>
      <View style={styles.header}>
        <Text style={[typography.title, { color: palette.onSurface }]}>Blud</Text>
        <Pressable onPress={onOpenSettings} accessibilityRole="button" accessibilityLabel="Settings">
          <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>Settings</Text>
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <Orb />
        <Text style={[typography.display, styles.title, { color: palette.onSurface }]}>How can I help you?</Text>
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
  content: {
    alignItems: "center",
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.xxl,
    paddingBottom: spacing.xxl
  },
  title: { marginTop: spacing.xl, textAlign: "center" }
});
