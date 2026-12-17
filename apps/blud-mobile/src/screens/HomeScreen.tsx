/**
 * Home: the blinking mascot, the starters, the popular topics as pills, the
 * recent sessions, and the composer that starts a new one.
 *
 * Nothing here is sample data except the starter prompts and topic pills,
 * which are shortcuts: each fills the composer and sends nothing.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { SessionSummary } from "@blud/sdk";
import { useCallback, useEffect, useState } from "react";
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Composer } from "../components/Composer";
import { Icon, type IconName } from "../components/Icon";
import { MascotBlink } from "../components/MascotBlink";
import { readCachedSessions, writeCachedSessions } from "../lib/cache";
import { describeError, formatError, isOffline, type DescribedError } from "../lib/errors";
import { useRuntime } from "../lib/runtime";
import { relativeTime } from "../lib/time";
import { layout, radii, spacing, typography } from "../theme/tokens";
import { useTheme } from "../theme/theme";

/** Prompt starters, not results: each one fills the composer and sends nothing. */
const STARTERS: { label: string; icon: IconName }[] = [
  { label: "Summarize a thread", icon: "sparkle" },
  { label: "Draft a reply", icon: "pencil" },
  { label: "Plan my week", icon: "calendar" },
  { label: "Explain a failure", icon: "alert" }
];

/** Popular topics, as short pills: tapping one puts it in the composer. */
const TOPICS = ["Tech", "Science", "History", "Health", "Money", "Travel"];

export interface HomeScreenProps {
  onOpenSettings: () => void;
  onOpenSession: (sessionId: string) => void;
  onStartConversation: (draft: string) => void;
}

export function HomeScreen({ onOpenSettings, onOpenSession, onStartConversation }: HomeScreenProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { client } = useRuntime();

  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState<DescribedError | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [draft, setDraft] = useState("");
  const [offline, setOffline] = useState(false);

  const load = useCallback(async () => {
    if (!client) {
      setSessions(null);
      setError(null);
      return;
    }
    setError(null);
    try {
      const nextSessions = await client.listSessions();
      setSessions(nextSessions);
      setOffline(false);
      void writeCachedSessions(nextSessions);
    } catch (caught) {
      if (isOffline(caught)) {
        // No connection: show the conversations last seen on this device.
        const cached = await readCachedSessions();
        setOffline(true);
        setSessions(cached ?? []);
      } else {
        setError(describeError(caught));
      }
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  const send = useCallback(() => {
    const text = draft.trim();
    if (text.length === 0) return;
    setDraft("");
    onStartConversation(text);
  }, [draft, onStartConversation]);

  const connected = client !== null;

  return (
    <KeyboardAvoidingView
      style={[styles.root, { backgroundColor: palette.surface, paddingTop: insets.top }]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View style={styles.header}>
        <Text style={[typography.title, { color: palette.onSurface }]}>Blud</Text>
        <Pressable
          onPress={onOpenSettings}
          accessibilityRole="button"
          accessibilityLabel="Settings"
          style={styles.headerButton}
        >
          <Icon name="settings" size={22} color={palette.onSurface} />
        </Pressable>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={palette.onSurfaceMuted} />
        }
      >
        <MascotBlink size={84} />
        <Text style={[typography.display, styles.title, { color: palette.onSurface }]}>How can I help you?</Text>
        <Text style={[typography.body, styles.model, { color: palette.onSurfaceMuted }]}>
          Ask anything — blud is here to help.
        </Text>

        {connected ? (
          <View style={styles.sections}>
            <View style={styles.starters}>
              {STARTERS.map((starter) => (
                <Pressable
                  key={starter.label}
                  onPress={() => setDraft(starter.label)}
                  accessibilityRole="button"
                  accessibilityLabel={starter.label}
                  style={[styles.starter, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}
                >
                  <Icon name={starter.icon} size={17} color={palette.onSurface} />
                  <Text numberOfLines={1} style={[styles.starterLabel, { color: palette.onSurface }]}>
                    {starter.label}
                  </Text>
                </Pressable>
              ))}
            </View>

            <Text style={[typography.caption, styles.section, { color: palette.onSurfaceMuted }]}>POPULAR TOPICS</Text>
            <View style={styles.topics}>
              {TOPICS.map((topic) => (
                <Pressable
                  key={topic}
                  onPress={() => setDraft(topic + ": ")}
                  accessibilityRole="button"
                  accessibilityLabel={"Ask about " + topic}
                  style={[styles.pill, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}
                >
                  <Text style={[styles.pillText, { color: palette.onSurface }]}>{topic}</Text>
                </Pressable>
              ))}
            </View>

            <Text style={[typography.caption, styles.section, { color: palette.onSurfaceMuted }]}>
              {offline ? "RECENT ACTIVITY · OFFLINE" : "RECENT ACTIVITY"}
            </Text>
            {sessions === null ? (
              <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>Loading…</Text>
            ) : sessions.length === 0 ? (
              <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                {offline ? "No saved conversations on this device yet." : "No sessions on this runtime yet."}
              </Text>
            ) : (
              sessions.slice(0, 8).map((session) => (
                <Pressable
                  key={session.id}
                  onPress={() => onOpenSession(session.id)}
                  accessibilityRole="button"
                  style={[styles.row, { borderColor: palette.border }]}
                >
                  <View style={styles.rowMain}>
                    <Text numberOfLines={1} style={[typography.body, { color: palette.onSurface }]}>
                      {session.channel}
                    </Text>
                    <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                      {session.messages + (session.messages === 1 ? " message" : " messages")}
                    </Text>
                  </View>
                  <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                    {relativeTime(session.updatedAt)}
                  </Text>
                </Pressable>
              ))
            )}
          </View>
        ) : null}

        {error ? (
          <View style={[styles.card, styles.notice, { backgroundColor: palette.surfaceRaised, borderColor: palette.accent }]}>
            <Text style={[typography.title, { color: palette.onSurface }]}>The runtime refused</Text>
            <Text style={[typography.caption, styles.noticeBody, { color: palette.onSurfaceMuted }]}>
              {formatError(error)}
            </Text>
            <Pressable
              onPress={() => void load()}
              accessibilityRole="button"
              accessibilityLabel="Try again"
              style={[styles.headerButton, styles.retry, { borderColor: palette.border }]}
            >
              <Icon name="refresh" size={20} />
            </Pressable>
          </View>
        ) : null}
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, spacing.md) }]}>
        <Composer
          value={draft}
          onChangeText={setDraft}
          onSend={send}
          placeholder="Ask anything"
          disabled={!connected}
        />
      </View>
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
    paddingVertical: spacing.xs
  },
  headerButton: {
    width: 40,
    height: 40,
    borderRadius: radii.md,
    alignItems: "center",
    justifyContent: "center"
  },
  scroll: { flex: 1 },
  content: { paddingHorizontal: layout.gutter, paddingTop: spacing.md, paddingBottom: spacing.lg },
  title: { marginTop: spacing.sm, textAlign: "center" },
  model: { marginTop: spacing.xs, textAlign: "center" },
  sections: { marginTop: spacing.lg },
  starters: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  starter: {
    flexBasis: "47%",
    flexGrow: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.lg,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md
  },
  starterLabel: { flex: 1, fontSize: 14, lineHeight: 18, fontWeight: "600" },
  section: { letterSpacing: 0.8, marginTop: spacing.lg, marginBottom: spacing.sm },
  topics: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  pill: {
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 8,
    paddingHorizontal: 14
  },
  pillText: { fontSize: 13, lineHeight: 18, fontWeight: "500" },
  card: { borderWidth: 1, borderRadius: radii.md },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: spacing.md
  },
  rowMain: { flex: 1, gap: 2 },
  notice: { padding: spacing.lg, marginTop: spacing.xl, gap: spacing.sm },
  noticeBody: { marginBottom: spacing.xs },
  retry: { borderWidth: 1, alignSelf: "flex-start" },
  footer: { paddingHorizontal: layout.gutter, paddingTop: spacing.sm }
});
