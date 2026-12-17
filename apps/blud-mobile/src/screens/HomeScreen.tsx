/**
 * Home: the orb, the topics this runtime lists, its recent sessions, and the
 * composer that starts a new one.
 *
 * Nothing here is sample data. Topics are client.listSkills() and recent
 * activity is client.listSessions(); when either is empty the screen says so.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { SessionSummary, SkillSummary } from "@blud/sdk";
import { useCallback, useEffect, useState } from "react";
import {
  Image,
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
import { readCachedSessions, writeCachedSessions } from "../lib/cache";
import { describeError, formatError, isOffline, type DescribedError } from "../lib/errors";
import { useRuntime } from "../lib/runtime";
import { relativeTime } from "../lib/time";
import { layout, radii, spacing, typography } from "../theme/tokens";
import { useTheme } from "../theme/theme";

/** Prompt starters, not results: each one fills the composer and sends nothing. */
const STARTERS: { label: string; hint: string; icon: IconName }[] = [
  { label: "Summarize a thread", hint: "Pull out the key points", icon: "sparkle" },
  { label: "Draft a reply", hint: "Write it in your voice", icon: "pencil" },
  { label: "Plan my week", hint: "Organize your time", icon: "calendar" },
  { label: "Explain a failure", hint: "Debug an error fast", icon: "alert" }
];

/** Topics the runtime lists get a glyph of their own; anything else falls back to a book. */
const SKILL_ICONS: Record<string, IconName> = {
  computer: "monitor",
  files: "folder",
  memory: "bookmark",
  scheduling: "calendar"
};

export interface HomeScreenProps {
  onOpenSettings: () => void;
  onOpenSession: (sessionId: string) => void;
  onStartConversation: (draft: string) => void;
}

export function HomeScreen({ onOpenSettings, onOpenSession, onStartConversation }: HomeScreenProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { client } = useRuntime();

  const [skills, setSkills] = useState<SkillSummary[] | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
      const [error, setError] = useState<DescribedError | null>(null);
      const [refreshing, setRefreshing] = useState(false);
      const [draft, setDraft] = useState("");
      const [offline, setOffline] = useState(false);

      const load = useCallback(async () => {
        if (!client) {
          setSkills(null);
          setSessions(null);
          setError(null);
          return;
        }
        setError(null);
        try {
          const [nextSkills, nextSessions] = await Promise.all([client.listSkills(), client.listSessions()]);
          setSkills(nextSkills);
          setSessions(nextSessions);
          setOffline(false);
          void writeCachedSessions(nextSessions);
        } catch (caught) {
          if (isOffline(caught)) {
            // No connection: show the conversations last seen on this device.
            const cached = await readCachedSessions();
            setOffline(true);
            setSkills((current) => current ?? []);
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
          <Icon name="settings" size={24} />
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={palette.onSurfaceMuted} />
        }
      >
            <Image source={require("../../assets/mascot-blob.png")} style={styles.mascot} resizeMode="contain" />
                <Text style={[typography.display, styles.title, { color: palette.onSurface }]}>How can I help you?</Text>
                <Text style={[typography.body, styles.model, { color: palette.onSurfaceMuted }]}>Ask anything — blud is here to help.</Text>
    
    
            {connected ? (
              <View style={styles.sections}>
                <View style={styles.starters}>
                  {STARTERS.map((starter) => (
                    <Pressable
                      key={starter.label}
                      onPress={() => setDraft(starter.label)}
                      accessibilityRole="button"
                      accessibilityLabel={starter.label + ": " + starter.hint}
                      style={[styles.starter, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}
                    >
                      <View style={[styles.starterIcon, { backgroundColor: palette.surfaceInset }]}>
                        <Icon name={starter.icon} size={20} />
                      </View>
                      <View style={styles.starterText}>
                        <Text numberOfLines={1} style={[typography.body, styles.starterLabel, { color: palette.onSurface }]}>{starter.label}</Text>
                        <Text numberOfLines={1} style={[typography.caption, { color: palette.onSurfaceMuted }]}>{starter.hint}</Text>
                      </View>
                    </Pressable>
                  ))}
                </View>

            <Text style={[typography.caption, styles.section, { color: palette.onSurfaceMuted }]}>POPULAR TOPICS</Text>
            {skills === null ? (
              <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>Loading…</Text>
                ) : skills.length === 0 ? (
                  <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                    {offline ? "Topics need a connection." : "This runtime lists no skills yet."}
                  </Text>
                ) : (
                  <View style={styles.topics}>
                    {skills.slice(0, 4).map((skill) => (
                      <Pressable
                        key={skill.name}
                        onPress={() => setDraft(skill.name + ": ")}
                        accessibilityRole="button"
                        accessibilityLabel={skill.name + ": " + skill.description}
                        style={[styles.card, styles.topic, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}
                      >
                        <Icon name={SKILL_ICONS[skill.name] ?? "book"} size={20} />
                        <Text numberOfLines={1} style={[typography.body, styles.topicName, { color: palette.onSurface }]}>{skill.name}</Text>
                      </Pressable>
                    ))}
                  </View>
                )}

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
    paddingVertical: spacing.md
  },
  content: { paddingHorizontal: layout.gutter, paddingTop: spacing.lg, paddingBottom: spacing.xl },
      mascot: { width: 116, height: 116, alignSelf: "center" },
          title: { marginTop: spacing.md, textAlign: "center" },
          model: { marginTop: spacing.xs, textAlign: "center" },
  sections: { marginTop: spacing.xl },
  headerButton: {
    width: 44,
    height: 44,
    borderRadius: radii.md,
    alignItems: "center",
    justifyContent: "center"
  },
  retry: { borderWidth: 1, alignSelf: "flex-start" },
      starters: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, marginTop: spacing.xl },
      starter: {
        flexBasis: "47%",
        flexGrow: 1,
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.sm,
        borderWidth: 1,
        borderRadius: radii.md,
        paddingVertical: spacing.md,
        paddingHorizontal: spacing.md
      },
      starterIcon: { width: 34, height: 34, borderRadius: radii.sm, alignItems: "center", justifyContent: "center" },
      starterText: { flex: 1, minWidth: 0 },
      starterLabel: { fontWeight: "600" },
      section: { letterSpacing: 1, marginTop: spacing.xl, marginBottom: spacing.sm },
      topics: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
      card: { borderWidth: 1, borderRadius: radii.md },
      topic: {
        flexBasis: "47%",
        flexGrow: 1,
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.sm,
        paddingVertical: spacing.md,
        paddingHorizontal: spacing.md
      },
      topicName: { flex: 1, textTransform: "capitalize" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: spacing.md
  },
  rowMain: { flex: 1, gap: 2 },
  notice: { padding: spacing.lg, marginTop: spacing.xl, gap: spacing.sm },
  noticeBody: { marginBottom: spacing.xs },
  footer: { paddingHorizontal: layout.gutter, paddingTop: spacing.sm }
});
