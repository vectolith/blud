/**
 * Home: clean greeting, the starters, the popular topics as pills, search
 * over recent sessions, and the composer that starts a new one.
 *
 * Nothing here is sample data except the starter prompts and topic pills,
 * which are shortcuts: each fills the composer (and focuses it, ready to
 * edit or send) and sends nothing.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { mergeHomeSessions, type HomeSession, type SessionSummary } from "@blud/sdk";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Composer, type ComposerHandle } from "../components/Composer";
import { Icon, type IconName } from "../components/Icon";
import { withPressed } from "../components/pressable";
import { readCachedSessions, removeCachedSession, writeCachedSessions } from "../lib/cache";
import { readDraft, writeDraft } from "../lib/drafts";
import { describeError, formatError, isOffline, type DescribedError } from "../lib/errors";
import { deleteLocalSession, loadLocalIndex } from "../lib/localSessions";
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

/** Search appears once the list is long enough to need it. */
const SEARCH_THRESHOLD = 6;

export interface HomeScreenProps {
  onOpenSettings: () => void;
  onOpenSession: (sessionId: string) => void;
  onStartConversation: (draft: string) => void;
}

export function HomeScreen({ onOpenSettings, onOpenSession, onStartConversation }: HomeScreenProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { client, session } = useRuntime();
  const email = session?.email ?? "";
  const composerRef = useRef<ComposerHandle>(null);

  const [sessions, setSessions] = useState<HomeSession[] | null>(null);
  const [error, setError] = useState<DescribedError | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [draft, setDraft] = useState("");
  const [offline, setOffline] = useState(false);
  const [query, setQuery] = useState("");

  // A half-typed first message survives leaving Home and relaunching.
  useEffect(() => {
    let cancelled = false;
    void readDraft(email, "home").then((saved) => {
      if (!cancelled && saved) setDraft((current) => current || saved);
    });
    return () => {
      cancelled = true;
    };
  }, [email]);

  const updateDraft = useCallback(
    (next: string) => {
      setDraft(next);
      writeDraft(email, "home", next);
    },
    [email]
  );

  const fillComposer = useCallback(
    (text: string) => {
      updateDraft(text);
      composerRef.current?.focus();
    },
    [updateDraft]
  );

  const load = useCallback(async () => {
    setError(null);
    // Local-first: on-device conversations are always listed, online or
    // not; the server list merges in when reachable.
    const local = email ? await loadLocalIndex(email) : [];
    if (!client) {
      setOffline(true);
      setSessions(mergeHomeSessions([], local));
      return;
    }
    try {
      const nextSessions: SessionSummary[] = await client.listSessions();
      setSessions(mergeHomeSessions(nextSessions, local));
      setOffline(false);
      if (email) void writeCachedSessions(email, nextSessions);
    } catch (caught) {
      if (isOffline(caught)) {
        const cached = email ? await readCachedSessions(email) : null;
        setOffline(true);
        setSessions(mergeHomeSessions(cached ?? [], local));
      } else {
        setError(describeError(caught));
        setSessions(mergeHomeSessions([], local));
      }
    }
  }, [client, email]);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  const remove = useCallback(
    (entry: HomeSession) => {
      Alert.alert(
        "Delete conversation?",
        "This removes it from this phone" + (entry.serverId ? " and from the server." : "."),
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Delete",
            style: "destructive",
            onPress: () => {
              void (async () => {
                // Server first: if that fails, keep the local copy and say
                // so, instead of deleting locally and watching the chat
                // resurrect from the server list on the next load.
                if (entry.serverId && client) {
                  try {
                    await client.deleteSession(entry.serverId);
                  } catch {
                    setError({
                      message:
                        "Couldn't delete that conversation on the server — it's kept here. Try again when you're back online."
                    });
                    return;
                  }
                }
                if (email) {
                  await deleteLocalSession(email, entry.id);
                  await removeCachedSession(email, entry.serverId ?? entry.id);
                  if (entry.serverId && entry.serverId !== entry.id) {
                    await removeCachedSession(email, entry.id);
                  }
                }
                setSessions((current) => (current ?? []).filter((item) => item.id !== entry.id));
                await load();
              })();
            }
          }
        ]
      );
    },
    [client, email, load]
  );

  const send = useCallback(() => {
    const text = draft.trim();
    if (text.length === 0) return;
    updateDraft("");
    onStartConversation(text);
  }, [draft, onStartConversation, updateDraft]);

  const visible = useMemo(() => {
    if (!sessions) return null;
    const needle = query.trim().toLowerCase();
    const filtered = needle
      ? sessions.filter((entry) => entry.title.toLowerCase().includes(needle))
      : sessions;
    return filtered.slice(0, 20);
  }, [query, sessions]);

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
          style={withPressed(styles.headerButton)}
        >
          <Icon name="settings" size={22} color={palette.onSurface} />
        </Pressable>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={refresh}
            tintColor={palette.onSurfaceMuted}
            colors={[palette.onSurfaceMuted]}
          />
        }
      >
        <Text style={[typography.display, styles.title, { color: palette.onSurface }]}>
          How can I help?
        </Text>
        <Text style={[typography.body, styles.subtitle, { color: palette.onSurfaceMuted }]}>
          Ask anything — replies run on this phone.
        </Text>

        {error ? (
          <View
            accessibilityLiveRegion="polite"
            style={[styles.card, styles.notice, { backgroundColor: palette.surfaceRaised, borderColor: palette.danger }]}
          >
            <Text style={[typography.title, { color: palette.onSurface }]}>
              Couldn't load everything
            </Text>
            <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
              {formatError(error)}
            </Text>
            <Pressable
              onPress={() => void load()}
              accessibilityRole="button"
              accessibilityLabel="Try again"
              style={withPressed([styles.retry, { borderColor: palette.border }])}
            >
              <Icon name="refresh" size={16} />
              <Text style={[typography.label, { color: palette.onSurface }]}>Try again</Text>
            </Pressable>
          </View>
        ) : null}

        <View style={styles.sections}>
          <View style={styles.starters}>
            {STARTERS.map((starter) => (
              <Pressable
                key={starter.label}
                onPress={() => fillComposer(starter.label)}
                hitSlop={{ top: 4, bottom: 4 }}
                accessibilityRole="button"
                accessibilityLabel={starter.label}
                accessibilityHint="Puts this in the message box"
                style={withPressed([styles.starter, { borderColor: palette.border }])}
              >
                <Icon name={starter.icon} size={15} color={palette.onSurface} />
                <Text numberOfLines={1} style={[typography.label, styles.starterLabel, { color: palette.onSurface }]}>
                  {starter.label}
                </Text>
              </Pressable>
            ))}
          </View>

          <Text style={[typography.caption, styles.section, { color: palette.onSurfaceMuted }]}>
            POPULAR TOPICS
          </Text>
          <View style={styles.topics}>
            {TOPICS.map((topic) => (
              <Pressable
                key={topic}
                onPress={() => fillComposer(topic + ": ")}
                hitSlop={{ top: 8, bottom: 8 }}
                accessibilityRole="button"
                accessibilityLabel={"Ask about " + topic}
                accessibilityHint="Puts this in the message box"
                style={withPressed([styles.pill, { borderColor: palette.border }])}
              >
                <Text style={[typography.label, { color: palette.onSurface }]}>{topic}</Text>
              </Pressable>
            ))}
          </View>

          <Text style={[typography.caption, styles.section, { color: palette.onSurfaceMuted }]}>
            {offline ? "RECENT ACTIVITY · OFFLINE" : "RECENT ACTIVITY"}
          </Text>

          {sessions !== null && (sessions.length >= SEARCH_THRESHOLD || query.length > 0) ? (
            <View style={[styles.search, { backgroundColor: palette.surfaceInset, borderColor: palette.border }]}>
              <Icon name="search" size={16} color={palette.onSurfaceMuted} />
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder="Search conversations"
                placeholderTextColor={palette.onSurfaceMuted}
                selectionColor={palette.accent}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="search"
                accessibilityLabel="Search conversations"
                style={[typography.body, styles.searchInput, { color: palette.onSurface }]}
              />
              {query.length > 0 ? (
                <Pressable
                  onPress={() => setQuery("")}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Clear search"
                  style={withPressed(styles.searchClear)}
                >
                  <Icon name="close" size={16} color={palette.onSurfaceMuted} />
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {visible === null ? (
            <View style={styles.loadingRow} accessibilityLiveRegion="polite">
              <ActivityIndicator color={palette.onSurfaceMuted} />
              <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                Loading conversations…
              </Text>
            </View>
          ) : visible.length === 0 ? (
            <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
              {query.trim()
                ? "No conversations match “" + query.trim() + "”."
                : offline
                  ? "You're offline and nothing is saved on this phone yet. Start a chat below — it works without a connection."
                  : "No conversations yet. Start one below — replies run on this phone."}
            </Text>
          ) : (
            visible.map((entry) => (
              <View key={entry.id} style={[styles.row, { borderColor: palette.border }]}>
                <Pressable
                  onPress={() => onOpenSession(entry.id)}
                  accessibilityRole="button"
                  accessibilityLabel={"Open conversation: " + entry.title}
                  style={withPressed(styles.rowMain)}
                >
                  <Text numberOfLines={1} style={[typography.body, { color: palette.onSurface }]}>
                    {entry.title}
                  </Text>
                  <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                    {entry.messages +
                      (entry.messages === 1 ? " message" : " messages") +
                      (entry.source === "server" ? " · on server" : " · on this phone")}
                  </Text>
                </Pressable>
                <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                  {relativeTime(entry.updatedAt)}
                </Text>
                <Pressable
                  onPress={() => remove(entry)}
                  accessibilityRole="button"
                  accessibilityLabel={"Delete conversation: " + entry.title}
                  style={withPressed(styles.headerButton)}
                >
                  <Icon name="trash" size={18} color={palette.onSurfaceMuted} />
                </Pressable>
              </View>
            ))
          )}
        </View>
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, spacing.md) }]}>
        <Composer
          ref={composerRef}
          value={draft}
          onChangeText={updateDraft}
          onSend={send}
          placeholder="Message"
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
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingVertical: spacing.xs
  },
  headerButton: {
    width: 44,
    height: 44,
    borderRadius: radii.md,
    alignItems: "center",
    justifyContent: "center"
  },
  scroll: { flex: 1 },
  content: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.md,
    paddingBottom: spacing.lg
  },
  title: { marginTop: spacing.sm, textAlign: "center" },
  subtitle: { marginTop: spacing.xs, textAlign: "center" },
  sections: { marginTop: spacing.lg },
  starters: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  starter: {
    flexBasis: "47%",
    flexGrow: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingVertical: 9,
    paddingHorizontal: 12,
    minHeight: 42
  },
  starterLabel: { flex: 1 },
  section: { letterSpacing: 0.8, marginTop: spacing.lg, marginBottom: spacing.sm },
  topics: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  pill: {
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 6,
    paddingHorizontal: 12,
    minHeight: 32,
    justifyContent: "center"
  },
  search: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    marginBottom: spacing.sm,
    minHeight: 44
  },
  searchInput: { flex: 1, paddingVertical: spacing.sm },
  searchClear: {
    width: 28,
    height: 28,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingVertical: spacing.sm },
  card: { borderWidth: 1, borderRadius: radii.md },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: spacing.md
  },
  rowMain: { flex: 1, gap: 2, minHeight: 48, justifyContent: "center" },
  notice: { padding: spacing.lg, marginTop: spacing.lg, gap: spacing.sm },
  retry: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderWidth: 1,
    borderRadius: radii.pill,
    minHeight: 44,
    paddingHorizontal: spacing.lg,
    alignSelf: "flex-start"
  },
  footer: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.sm
  }
});
