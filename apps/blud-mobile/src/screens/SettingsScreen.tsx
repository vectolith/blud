/**
 * Settings: appearance, the signed-in account and the app version.
 *
 * The runtime is built into the app, so there is nothing to point at or
 * configure here.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useCallback, useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import appConfig from "../../app.json";
import { Icon, type IconName } from "../components/Icon";
import { useRuntime } from "../lib/runtime";
import { layout, radii, spacing, typography } from "../theme/tokens";
import { useTheme, type ThemeMode } from "../theme/theme";

const MODES: { id: ThemeMode; label: string; icon: IconName }[] = [
  { id: "system", label: "System theme", icon: "auto" },
  { id: "light", label: "Light theme", icon: "sun" },
  { id: "dark", label: "Dark theme", icon: "moon" }
];

export interface SettingsScreenProps {
  onBack: () => void;
}

export function SettingsScreen({ onBack }: SettingsScreenProps) {
  const { palette, mode, setMode } = useTheme();
  const insets = useSafeAreaInsets();
  const { client, session, signOut } = useRuntime();

  const version = (appConfig.expo as { version?: string }).version ?? "";

  const [sharing, setSharing] = useState(true);
  const [sharingBusy, setSharingBusy] = useState(false);

  // The runtime holds the account's chat-sharing choice; read it on open.
  useEffect(() => {
    let cancelled = false;
    if (!client) return;
    client
      .getSharing()
      .then((on) => {
        if (!cancelled) setSharing(on);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client]);

  const onSharing = useCallback(
    async (on: boolean) => {
      if (!client) return;
      setSharingBusy(true);
      try {
        setSharing(await client.setSharing(on));
      } catch {
        // Leave the switch as it was when the runtime refused.
      } finally {
        setSharingBusy(false);
      }
    },
    [client]
  );

  return (
    <View style={[styles.root, { backgroundColor: palette.surface, paddingTop: insets.top }]}>
      <View style={styles.header}>
        <Pressable
          onPress={onBack}
          accessibilityRole="button"
          accessibilityLabel="Back"
          style={styles.headerButton}
        >
          <Icon name="back" size={22} />
        </Pressable>
        <Text style={[typography.title, { color: palette.onSurface }]}>Settings</Text>
        <View style={styles.headerButton} />
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        {session ? (
          <>
            <Text style={[typography.caption, styles.sectionLabel, { color: palette.onSurfaceMuted }]}>
              ACCOUNT
            </Text>
            <View
              style={[styles.accountRow, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}
            >
              <Text numberOfLines={1} style={[typography.body, { color: palette.onSurface }]}>
                {session.email}
              </Text>
            </View>
            <View style={[styles.switchRow, { borderColor: palette.border }]}>
              <View style={styles.switchText}>
                <Text style={[typography.body, { color: palette.onSurface }]}>
                  Share my chats to help improve blud
                </Text>
                <Text style={[typography.caption, styles.switchHint, { color: palette.onSurfaceMuted }]}>
                  On by default. Your prompt and blud's answer are added to a training dataset that
                  makes blud better. Turn it off any time.
                </Text>
              </View>
              <Switch
                value={sharing}
                onValueChange={(on) => void onSharing(on)}
                disabled={sharingBusy}
                trackColor={{ true: palette.accent, false: palette.surfaceInset }}
                thumbColor={palette.onSurface}
                accessibilityLabel="Share my chats to help improve blud"
              />
            </View>
            <Pressable
              onPress={() => void signOut()}
              accessibilityRole="button"
              accessibilityLabel="Sign out"
              style={[styles.iconButton, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}
            >
              <Icon name="logout" size={22} />
            </Pressable>
          </>
        ) : null}

        <Text style={[typography.caption, styles.sectionLabel, { color: palette.onSurfaceMuted }]}>
          APPEARANCE
        </Text>
        <View style={[styles.group, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
          {MODES.map((option) => {
            const selected = option.id === mode;
            return (
              <Pressable
                key={option.id}
                onPress={() => setMode(option.id)}
                accessibilityRole="button"
                accessibilityLabel={option.label}
                accessibilityState={{ selected }}
                style={[
                  styles.mode,
                  {
                    backgroundColor: selected ? palette.accent : "transparent",
                    borderColor: selected ? palette.accent : palette.border
                  }
                ]}
              >
                <Icon
                  name={option.icon}
                  size={20}
                  color={selected ? palette.accentContrast : palette.onSurfaceMuted}
                />
              </Pressable>
            );
          })}
        </View>

        <Text style={[typography.caption, styles.footnote, { color: palette.onSurfaceMuted }]}>
          The session token is kept in the iOS Keychain or Android Keystore.
        </Text>

        <Text style={[typography.caption, styles.version, { color: palette.onSurfaceMuted }]}>
          Blud {version}
        </Text>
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
  headerButton: {
    width: 40,
    height: 40,
    borderRadius: radii.md,
    alignItems: "center",
    justifyContent: "center"
  },
  content: { paddingHorizontal: layout.gutter, paddingTop: spacing.lg, paddingBottom: spacing.xxl },
  sectionLabel: { letterSpacing: 1, marginTop: spacing.xl, marginBottom: spacing.sm },
  accountRow: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md
  },
  group: {
    flexDirection: "row",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    padding: spacing.xs,
    gap: spacing.xs
  },
  mode: {
    flex: 1,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    marginTop: spacing.sm,
    marginBottom: spacing.sm
  },
  switchText: { flex: 1, gap: spacing.xs },
  switchHint: { lineHeight: 18 },
  iconButton: {
    width: 44,
    height: 44,
    borderRadius: radii.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center"
  },
  footnote: { marginTop: spacing.xl, lineHeight: 18 },
  version: { marginTop: spacing.md, textAlign: "center" }
});
