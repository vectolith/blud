/**
 * Settings: appearance, the signed-in account, and the runtime connection.
 *
 * With a runtime URL baked into the build (defaultBaseUrl), users never see a
 * URL field: the runtime section sits behind a Developer section that opens
 * after five taps on the version line. Builds without a baked-in URL keep the
 * manual URL and connection check in plain sight for self-hosters.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import appConfig from "../../app.json";
import { baseUrlProblem, fetchHealth } from "../lib/client";
import { describeError, formatError } from "../lib/errors";
import { defaultBaseUrl, useRuntime } from "../lib/runtime";
import { layout, radii, spacing, typography } from "../theme/tokens";
import { useTheme, type ThemeMode } from "../theme/theme";

const MODES: { id: ThemeMode; label: string }[] = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" }
];

type CheckState = { state: "idle" | "checking" | "ok" | "failed"; detail: string };

export interface SettingsScreenProps {
  onBack: () => void;
}

export function SettingsScreen({ onBack }: SettingsScreenProps) {
  const { palette, mode, setMode } = useTheme();
  const insets = useSafeAreaInsets();
  const { client, config, save, allowInsecureHttp, session, signOut } = useRuntime();

  const hasDefault = defaultBaseUrl.length > 0;
  const version = (appConfig.expo as { version?: string }).version ?? "";
  const [developer, setDeveloper] = useState(false);
  const [versionTaps, setVersionTaps] = useState(0);

  const [baseUrl, setBaseUrl] = useState(config.baseUrl);
  const [allowHttp, setAllowHttp] = useState(allowInsecureHttp);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [refused, setRefused] = useState("");
      const [check, setCheck] = useState<CheckState>({ state: "idle", detail: "" });
      const [sharing, setSharing] = useState(false);
      const [sharingBusy, setSharingBusy] = useState(false);
      const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  // The stored values arrive after the first paint; adopt them once they land.
  useEffect(() => {
    setBaseUrl(config.baseUrl);
    setAllowHttp(allowInsecureHttp);
  }, [config, allowInsecureHttp]);

  useEffect(
    () => () => {
      if (savedTimer.current) clearTimeout(savedTimer.current);
    },
    []
  );

  const onVersionTap = useCallback(() => {
    const next = versionTaps + 1;
    setVersionTaps(next);
    // Developer section: five taps on the version line reveal the runtime URL.
    if (next >= 5) setDeveloper(true);
  }, [versionTaps]);

  const showRuntime = !hasDefault || developer;

  const onSave = useCallback(async () => {
    // Saving a URL this platform will refuse would leave a stored runtime that
    // can never connect, so it is refused here with the reason.
    const problem = baseUrlProblem(baseUrl, allowHttp);
    if (problem) {
      setRefused(problem);
      setSaved(false);
      return;
    }
    setRefused("");
    setSaving(true);
    try {
      await save({ baseUrl }, allowHttp);
      setSaved(true);
      if (savedTimer.current) clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setSaved(false), 2500);
    } finally {
      setSaving(false);
    }
  }, [allowHttp, baseUrl, save]);

  const onCheck = useCallback(async () => {
    if (config.baseUrl.trim().length === 0) {
      setCheck({ state: "failed", detail: "Not configured: save a runtime URL first." });
      return;
    }
    setCheck({ state: "checking", detail: "Checking the saved runtime…" });
    try {
      if (client) {
        const [skills, sessions] = await Promise.all([client.listSkills(), client.listSessions()]);
        setCheck({
          state: "ok",
          detail: "Connected: " + skills.length + " skills, " + sessions.length + " sessions."
        });
        return;
      }
      const health = await fetchHealth(config, { allowInsecureHttp });
      if (!health) {
        setCheck({ state: "failed", detail: "No answer from the runtime at this URL." });
        return;
      }
      setCheck({
        state: "ok",
        detail: "Connected: " + (health.model ? health.model : "runtime") + "."
      });
    } catch (caught) {
      setCheck({ state: "failed", detail: formatError(describeError(caught)) });
    }
  }, [allowInsecureHttp, client, config]);

  return (
    <KeyboardAvoidingView
      style={[styles.root, { backgroundColor: palette.surface, paddingTop: insets.top }]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View style={styles.header}>
        <Pressable onPress={onBack} accessibilityRole="button" accessibilityLabel="Back">
          <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>Back</Text>
        </Pressable>
        <Text style={[typography.title, { color: palette.onSurface }]}>Settings</Text>
        <View style={styles.spacer} />
      </View>

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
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
                      Off by default. When on, your prompt and blud's answer are added to a training dataset
                      that makes blud better. Turn it off any time.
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
                  style={[styles.button, styles.secondary, { borderColor: palette.border }]}
                >
                  <Text style={[typography.title, { color: palette.onSurface }]}>Sign out</Text>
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

        {showRuntime ? (
          <>
            <Text style={[typography.caption, styles.sectionLabel, { color: palette.onSurfaceMuted }]}>
              RUNTIME
            </Text>
            <TextInput
              value={baseUrl}
              onChangeText={setBaseUrl}
              placeholder="https://runtime.example or http://192.168.1.20:8080"
              placeholderTextColor={palette.onSurfaceMuted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              style={[
                typography.body,
                styles.input,
                { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }
              ]}
              accessibilityLabel="Runtime base URL"
            />
            <View style={[styles.switchRow, { borderColor: palette.border }]}>
              <View style={styles.switchText}>
                <Text style={[typography.body, { color: palette.onSurface }]}>Allow plain http</Text>
                <Text style={[typography.caption, styles.switchHint, { color: palette.onSurfaceMuted }]}>
                  iOS refuses a plain http runtime unless this is on. Leave it off when the runtime has a
                  certificate: https is used as it comes.
                </Text>
              </View>
              <Switch
                value={allowHttp}
                onValueChange={setAllowHttp}
                trackColor={{ true: palette.accent, false: palette.surfaceInset }}
                thumbColor={palette.onSurface}
                accessibilityLabel="Allow plain http"
              />
            </View>
            <Pressable
              onPress={() => void onSave()}
              disabled={saving}
              accessibilityRole="button"
              style={[styles.button, { backgroundColor: palette.accent, opacity: saving ? 0.6 : 1 }]}
            >
              <Text style={[typography.title, { color: palette.accentContrast }]}>
                {saving ? "Saving…" : "Save"}
              </Text>
            </Pressable>
            {refused.length > 0 ? (
              <Text style={[typography.caption, styles.helper, { color: palette.accent }]}>{refused}</Text>
            ) : null}
            {saved ? (
              <Text style={[typography.caption, styles.helper, { color: palette.onSurfaceMuted }]}>
                Saved. Home and Conversation use it from now on.
              </Text>
            ) : null}

            <Text style={[typography.caption, styles.sectionLabel, { color: palette.onSurfaceMuted }]}>
              CONNECTION
            </Text>
            <Pressable
              onPress={() => void onCheck()}
              accessibilityRole="button"
              style={[styles.button, styles.secondary, { borderColor: palette.border }]}
            >
              <Text style={[typography.title, { color: palette.onSurface }]}>Check connection</Text>
            </Pressable>
            {check.detail.length > 0 ? (
              <Text
                style={[
                  typography.caption,
                  styles.helper,
                  { color: check.state === "ok" ? palette.onSurface : palette.onSurfaceMuted }
                ]}
              >
                {check.detail}
              </Text>
            ) : null}
          </>
        ) : null}

        <Text style={[typography.caption, styles.footnote, { color: palette.onSurfaceMuted }]}>
          {showRuntime
            ? "The URL and the plain-http switch are kept in this device's app storage. The session token is kept in the iOS Keychain or Android Keystore; the app never holds the runtime's API key."
            : "The runtime is built into this app. The session token is kept in the iOS Keychain or Android Keystore."}
        </Text>

        <Pressable onPress={onVersionTap} accessibilityRole="button" accessibilityLabel={"Version " + version}>
          <Text style={[typography.caption, styles.version, { color: palette.onSurfaceMuted }]}>
            Blud {version}
          </Text>
        </Pressable>
      </ScrollView>
    </KeyboardAvoidingView>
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
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth
  },
  input: {
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    marginBottom: spacing.sm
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
    marginBottom: spacing.sm
  },
  switchText: { flex: 1, gap: spacing.xs },
  switchHint: { lineHeight: 18 },
  button: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: spacing.md,
    borderRadius: radii.md,
    marginTop: spacing.xs
  },
  secondary: { borderWidth: 1, backgroundColor: "transparent" },
  helper: { marginTop: spacing.sm },
  footnote: { marginTop: spacing.xl, lineHeight: 18 },
  version: { marginTop: spacing.md, textAlign: "center" }
});
