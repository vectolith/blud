/**
 * Conversation: one session, streamed.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { layout, spacing, typography } from "../theme/tokens";
import { useTheme } from "../theme/theme";

export interface ConversationScreenProps {
  sessionId?: string;
  draft?: string;
  onBack: () => void;
  onOpenSettings: () => void;
}

export function ConversationScreen({ onBack }: ConversationScreenProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  return (
    <View style={[styles.root, { backgroundColor: palette.surface, paddingTop: insets.top }]}>
      <View style={styles.header}>
        <Pressable onPress={onBack} accessibilityRole="button" accessibilityLabel="Back">
          <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>Back</Text>
        </Pressable>
        <Text style={[typography.title, { color: palette.onSurface }]}>Conversation</Text>
        <View style={styles.spacer} />
      </View>

      <View style={styles.body}>
        <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>No conversation open</Text>
      </View>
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
  body: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: layout.gutter }
});
