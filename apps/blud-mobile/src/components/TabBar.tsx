/**
 * The floating tab pill under the composer: Main chat, Library, Goals,
 * Memory — every tab is a real surface backed by the runtime
 * (artifacts/projects, goals/todos, memories). There is no Code tab:
 * blud's computer works behind the scenes from chat, and its terminal
 * lives in the profile sheet's Computer segment.
 * The shell hides it while the keyboard is open so the composer keeps
 * the bottom edge to itself.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useTheme } from "../theme/theme";
import { layout, radii, shadows, spacing } from "../theme/tokens";
import { Icon, type IconName } from "./Icon";
import { withPressed } from "./pressable";

export type TabId = "main" | "library" | "goals" | "memory";

export const TABS: { id: TabId; label: string; icon: IconName }[] = [
  { id: "main", label: "Main chat", icon: "chat" },
  { id: "library", label: "Library", icon: "library" },
  { id: "goals", label: "Goals", icon: "target" },
  { id: "memory", label: "Memory", icon: "memory" }
];

export function TabBar({
  active,
  onSelect,
  working
}: {
  active: TabId;
  onSelect: (tab: TabId) => void;
  /** A reply is in flight: the Main chat tab carries the live dot. */
  working: boolean;
}) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View
      style={[
        styles.wrap,
        { paddingBottom: Math.max(insets.bottom, spacing.sm) }
      ]}
    >
      <View
        accessibilityRole="tablist"
        style={[
          styles.pill,
          shadows.floating,
          { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
        ]}
      >
        {TABS.map((tab) => {
          const selected = tab.id === active;
          return (
            <Pressable
              key={tab.id}
              onPress={() => onSelect(tab.id)}
              accessibilityRole="tab"
              accessibilityLabel={tab.label}
              accessibilityState={{ selected }}
              style={withPressed([
                styles.tab,
                selected ? { backgroundColor: palette.selectedPill } : null
              ])}
            >
              <View style={selected ? styles.tabIconActive : null}>
                <Icon
                  name={tab.icon}
                  size={20}
                  color={selected ? palette.onSurface : palette.onSurfaceMuted}
                />
                {tab.id === "main" && working ? (
                  <View style={[styles.liveDot, { backgroundColor: palette.live }]} />
                ) : null}
              </View>
              <Text
                numberOfLines={1}
                style={[
                  styles.label,
                  { color: selected ? palette.onSurface : palette.onSurfaceMuted }
                ]}
              >
                {tab.id === "main" ? "Chat" : tab.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.sm
  },
  pill: {
    flexDirection: "row",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    padding: 4,
    gap: 2
  },
  tab: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
    minHeight: 44,
    borderRadius: radii.pill,
    paddingVertical: 3
  },
  label: { fontSize: 10, lineHeight: 13, fontWeight: "600" },
  // Active tab glyph sits slightly larger optically; transform only, so
  // the pill geometry never shifts between tabs.
  tabIconActive: { transform: [{ scale: 1.08 }] },
  liveDot: {
    position: "absolute",
    top: -2,
    right: -6,
    width: 8,
    height: 8,
    borderRadius: 4
  }
});
