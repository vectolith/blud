/**
 * Home: clean greeting, the starters, topic pills, search over recent
 * sessions, and the composer that starts a new one.
 *
 * Nothing here is sample data except the starter prompts and topic
 * pills, which are shortcuts: each fills the composer (and focuses it,
 * ready to edit or send) and sends nothing. Every starter is something
 * the on-device reply can actually do with what the user pastes or
 * types — no thread/calendar access is implied, because there is none
 * on this phone.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */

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
import { MascotHeader } from "../components/Mascot";
import { withPressed } from "../components/pressable";
import { useRuntimeApi, type IdeaEntry, type SessionKind } from "../lib/api";
import { removeCachedSession } from "../lib/cache";
import { loadChats, type ChatEntry } from "../lib/chats";
import { readDraft, writeDraft } from "../lib/drafts";
import { describeError, formatError, isGitHubReconnect, type DescribedError } from "../lib/errors";
import { deleteLocalSession } from "../lib/localSessions";
import { useRuntime } from "../lib/runtime";
import { relativeTime } from "../lib/time";
import { layout, radii, spacing, typography } from "../theme/tokens";
import { useTheme } from "../theme/theme";

/**
 * Prompt starters, not results: each fills the composer with a prompt
 * the on-device model can fulfil from what follows it, and sends
 * nothing. The label is what the pill says; the prompt is what lands
 * in the composer, ready for the user's own text after it.
 */
const STARTERS: { label: string; prompt: string; icon: IconName }[] = [
  { label: "Summarize pasted text", prompt: "Summarize this text: ", icon: "sparkle" },
  { label: "Draft a reply", prompt: "Draft a reply to this: ", icon: "pencil" },
  { label: "Plan my week", prompt: "Help me plan my week. Here's what's on: ", icon: "calendar" },
  { label: "Explain an error", prompt: "Explain this error in plain words: ", icon: "alert" }
];

/** Topic pills: tapping one starts a question about that topic. */
const TOPICS = ["Tech", "Science", "History", "Health", "Money", "Travel"];

/** Search appears once the list is long enough to need it. */
const SEARCH_THRESHOLD = 6;

export interface HomeScreenProps {
  onOpenSettings: () => void;
  onOpenSession: (sessionId: string, kind?: SessionKind, title?: string) => void;
  onStartConversation: (draft: string) => void;
  /** Run an idea: opens a side chat with its prompt sent. */
  onRunIdea: (prompt: string) => void;
  onOpenDrawer: () => void;
  onOpenProfile: () => void;
  onNewChat: () => void;
  /** Space under the composer: safe-area when the keyboard is up, a
      slim gap above the floating tab bar when it is not. */
  bottomPad: number;
}

export function HomeScreen({
  onOpenSettings,
  onOpenSession,
  onStartConversation,
  onRunIdea,
  onOpenDrawer,
  onOpenProfile,
  onNewChat,
  bottomPad
}: HomeScreenProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { client, session } = useRuntime();
  const api = useRuntimeApi();
  const email = session?.email ?? "";
  const composerRef = useRef<ComposerHandle>(null);

  const [sessions, setSessions] = useState<ChatEntry[] | null>(null);
  const [ideas, setIdeas] = useState<IdeaEntry[] | null>(null);
  const [ideasError, setIdeasError] = useState<string | null>(null);
  const [ideaBusy, setIdeaBusy] = useState<string | null>(null);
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
    // not; the server list merges in when reachable. Archived side
    // chats live in the drawer, not Recent.
    const result = await loadChats(client, email, api);
    setOffline(result.offline);
    setSessions(result.chats.filter((chat) => !chat.archived));
    if (api) {
      try {
        setIdeas(await api.ideas());
        setIdeasError(null);
      } catch (caught) {
        setIdeas((current) => current ?? []);
        setIdeasError(formatError(describeError(caught)));
      }
    } else {
      setIdeas([]);
      setIdeasError(null);
    }
  }, [api, client, email]);

  const dismissIdea = useCallback(
    async (idea: IdeaEntry) => {
      if (!api || ideaBusy) return;
      setIdeaBusy(idea.id);
      try {
        await api.dismissIdea(idea.id);
        setIdeas((current) => (current ?? []).filter((item) => item.id !== idea.id));
      } catch (caught) {
        setIdeasError(formatError(describeError(caught)));
      } finally {
        setIdeaBusy(null);
      }
    },
    [api, ideaBusy]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  const remove = useCallback(
    (entry: ChatEntry) => {
      if (entry.kind === "main") return; // The main chat is protected.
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
        <Pressable
          onPress={onOpenDrawer}
          accessibilityRole="button"
          accessibilityLabel="Open menu"
          style={withPressed(styles.headerButton)}
        >
          <Icon name="menu" size={22} color={palette.onSurface} />
        </Pressable>
        <Pressable
          onPress={onNewChat}
          accessibilityRole="button"
          accessibilityLabel="New side chat"
          style={withPressed(styles.headerButton)}
        >
          <Icon name="plus" size={22} color={palette.onSurface} />
        </Pressable>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[
          styles.content,
          // With nothing (or nothing yet) in Recent, the greeting,
          // starters and topics sit centered as one group above the
          // composer instead of stranding a void beneath them.
          sessions === null || sessions.length === 0 ? styles.contentCentered : null
        ]}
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
        <Pressable
          onPress={onOpenProfile}
          accessibilityRole="button"
          accessibilityLabel="blud profile and status"
          style={withPressed(styles.greetingMascot)}
        >
          <MascotHeader size={72} />
        </Pressable>
        <Text style={[typography.display, styles.title, { color: palette.onSurface }]}>
          How can I help?
        </Text>
        <Text style={[typography.body, styles.subtitle, { color: palette.onSurfaceMuted }]}>
          Replies run on this phone — no connection needed.
        </Text>

        {error ? (
          <View accessibilityLiveRegion="polite" style={styles.inlineError}>
            <Text style={[typography.body, styles.inlineErrorText, { color: palette.onSurface }]}>
              {formatError(error)}
            </Text>
            {isGitHubReconnect(error) ? (
              <Pressable
                onPress={onOpenSettings}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Open settings to reconnect GitHub"
                style={withPressed(styles.inlineAction)}
              >
                <Text style={[typography.label, { color: palette.accent }]}>Open Settings</Text>
              </Pressable>
            ) : (
              <Pressable
                onPress={() => void load()}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Try again"
                style={withPressed(styles.inlineAction)}
              >
                <Text style={[typography.label, { color: palette.accent }]}>Try again</Text>
              </Pressable>
            )}
          </View>
        ) : null}

        <View style={styles.sections}>
          <View style={styles.starters}>
            {STARTERS.map((starter) => (
              <Pressable
                key={starter.label}
                onPress={() => fillComposer(starter.prompt)}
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
            IDEAS
          </Text>
          {ideas === null ? (
            <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>Loading ideas…</Text>
          ) : ideasError && ideas.length === 0 ? (
            <View style={styles.inlineError}>
              <Text style={[typography.body, styles.inlineErrorText, { color: palette.onSurface }]}>
                Couldn't load ideas: {ideasError}
              </Text>
              <Pressable
                onPress={() => void load()}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Retry loading ideas"
                style={withPressed(styles.inlineAction)}
              >
                <Text style={[typography.label, { color: palette.accent }]}>Try again</Text>
              </Pressable>
            </View>
          ) : ideas.length === 0 ? (
            <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
              {api
                ? "No ideas right now. When blud spots something worth doing, it lands here."
                : "Ideas need a runtime — add one in Settings. Chats on this phone still work."}
            </Text>
          ) : (
            ideas.map((idea) => (
              <View
                key={idea.id}
                style={[
                  styles.ideaCard,
                  { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                ]}
              >
                <View style={styles.ideaHead}>
                  <Icon name="lightbulb" size={17} color={palette.accent} />
                  <Text style={[typography.row, styles.ideaTitle, { color: palette.onSurface }]}>
                    {idea.title}
                  </Text>
                </View>
                {idea.why ? (
                  <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                    {idea.why}
                  </Text>
                ) : null}
                {idea.source ? (
                  <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                    Source: {idea.source}
                  </Text>
                ) : null}
                <View style={styles.ideaActions}>
                  <Pressable
                    onPress={() => onRunIdea(idea.prompt)}
                    accessibilityRole="button"
                    accessibilityLabel={"Run idea: " + idea.title}
                    style={withPressed([styles.ideaRun, { backgroundColor: palette.accent }])}
                  >
                    <Text style={[typography.label, { color: palette.accentContrast }]}>Run</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => void dismissIdea(idea)}
                    disabled={ideaBusy === idea.id}
                    accessibilityRole="button"
                    accessibilityLabel={"Dismiss idea: " + idea.title}
                    accessibilityState={{ disabled: ideaBusy === idea.id }}
                    style={withPressed(styles.inlineAction, ideaBusy === idea.id)}
                  >
                    <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>
                      {ideaBusy === idea.id ? "Dismissing…" : "Dismiss"}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ))
          )}

          <Text style={[typography.caption, styles.section, { color: palette.onSurfaceMuted }]}>
            TOPICS
          </Text>
          <View style={styles.topics}>
            {TOPICS.map((topic) => (
              <Pressable
                key={topic}
                onPress={() => fillComposer("Tell me about " + topic.toLowerCase() + ": ")}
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
                  onPress={() => onOpenSession(entry.id, entry.kind, entry.title)}
                  accessibilityRole="button"
                  accessibilityLabel={"Open conversation: " + entry.title}
                  style={withPressed(styles.rowMain)}
                >
                  <Text numberOfLines={1} style={[typography.body, { color: palette.onSurface }]}>
                    {entry.kind === "main" ? "Main chat · " : ""}
                    {entry.title}
                  </Text>
                  <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                    {(entry.kind === "main" ? "Pinned · " : "Side chat · ") +
                      entry.messages +
                      (entry.messages === 1 ? " message" : " messages") +
                      (entry.source === "server" ? " · on server" : " · on this phone")}
                  </Text>
                </Pressable>
                <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                  {relativeTime(entry.updatedAt)}
                </Text>
                {entry.kind === "main" ? (
                  <View style={styles.headerButton}>
                    <Icon name="pin" size={16} color={palette.onSurfaceMuted} />
                  </View>
                ) : (
                  <Pressable
                    onPress={() => remove(entry)}
                    accessibilityRole="button"
                    accessibilityLabel={"Delete conversation: " + entry.title}
                    style={withPressed(styles.headerButton)}
                  >
                    <Icon name="trash" size={18} color={palette.onSurfaceMuted} />
                  </Pressable>
                )}
              </View>
            ))
          )}
        </View>
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: bottomPad }]}>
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
  contentCentered: { flexGrow: 1, justifyContent: "center", paddingTop: spacing.sm },
  greetingMascot: { alignItems: "center" },
  title: { marginTop: spacing.md, textAlign: "center" },
  subtitle: { marginTop: spacing.xs, textAlign: "center" },
  sections: { marginTop: spacing.lg },
  starters: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, justifyContent: "center" },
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
  topics: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, justifyContent: "center" },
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
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: spacing.md
  },
  rowMain: { flex: 1, gap: 2, minHeight: 48, justifyContent: "center" },
  inlineError: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: spacing.xs,
    marginTop: spacing.md
  },
  inlineErrorText: { flexShrink: 1 },
  inlineAction: { minHeight: 36, justifyContent: "center", paddingHorizontal: spacing.sm },
  ideaCard: {
    borderWidth: 1,
    borderRadius: 20,
    padding: spacing.md,
    gap: spacing.xs,
    marginBottom: spacing.sm
  },
  ideaHead: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  ideaTitle: { flex: 1 },
  ideaActions: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginTop: spacing.xs },
  ideaRun: {
    minHeight: 40,
    minWidth: 84,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 999,
    paddingHorizontal: spacing.lg
  },
  footer: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.sm
  }
});
