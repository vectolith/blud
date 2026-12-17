/**
 * Conversation: one session, streamed from the runtime.
 *
 * Every turn streams, including the first one of a new conversation. With no
 * session yet, the screen calls client.startConversation(), which creates the
 * session and reads the reply stream in one call; the session event it yields
 * first gives the id the screen keeps for every later turn, which then goes
 * through client.replies(). Stopping (the Stop control) aborts the request, and
 * what already arrived is kept and marked stopped.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { BludClient, ConversationEvent, Session } from "@blud/sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Composer } from "../components/Composer";
import { Icon } from "../components/Icon";
import { MascotBlink } from "../components/MascotBlink";
import { readCachedSession, writeCachedSession } from "../lib/cache";
import { API_CHANNEL, cancelStream } from "../lib/client";
import { describeError, formatError, isAbort, isOffline, type DescribedError } from "../lib/errors";
import { useRuntime } from "../lib/runtime";
import { layout, radii, spacing, typography } from "../theme/tokens";
import { useTheme } from "../theme/theme";

interface Turn {
  id: string;
  role: "user" | "assistant";
  text: string;
}

function turnsOf(session: Session): Turn[] {
  return session.messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message, index) => ({
      id: message.role + "-" + index,
      role: message.role === "user" ? "user" : "assistant",
      text: message.content
    }));
}

/**
 * One stream either way: startConversation() for a new conversation, replies()
 * for a later turn. Both yield ConversationEvents (the session event only
 * arrives on the first), so the caller reads one shape and never branches.
 */
async function* streamFor(
  client: BludClient,
  sessionId: string | undefined,
  text: string
): AsyncGenerator<ConversationEvent, void, void> {
  if (sessionId) {
    yield* client.replies(sessionId, text);
    return;
  }
  yield* client.startConversation({ channel: API_CHANNEL, text });
}

export interface ConversationScreenProps {
  sessionId?: string;
  draft?: string;
  onBack: () => void;
  onOpenSettings: () => void;
}

export function ConversationScreen({ sessionId, draft, onBack, onOpenSettings }: ConversationScreenProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { client } = useRuntime();

  const [id, setId] = useState<string | undefined>(sessionId);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [streamText, setStreamText] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
      const [error, setError] = useState<DescribedError | null>(null);
      const [stopped, setStopped] = useState(false);
      const [offline, setOffline] = useState(false);
      const draftSent = useRef(false);

      // An existing session is read from the runtime once. The copy saved on this
      // device is shown first, so the conversation opens offline; the runtime's
      // answer then replaces it and overwrites the saved copy.
      useEffect(() => {
        if (!client || !sessionId) return;
        let cancelled = false;
        setLoading(true);
        setOffline(false);
        setError(null);
        void (async () => {
          const cached = await readCachedSession(sessionId);
          if (cancelled) return;
          if (cached) {
            setTurns(turnsOf(cached));
            setLoading(false);
          }
          try {
            const session = await client.getSession(sessionId);
            if (cancelled) return;
            setTurns(turnsOf(session));
            void writeCachedSession(session);
          } catch (caught) {
            if (cancelled) return;
            if (isOffline(caught)) setOffline(true);
            else setError(describeError(caught));
          } finally {
            if (!cancelled) setLoading(false);
          }
        })();
        return () => {
          cancelled = true;
        };
      }, [client, sessionId]);

      // After every completed turn the transcript is saved on this device.
      useEffect(() => {
        if (!id || turns.length === 0) return;
        const now = new Date().toISOString();
        void writeCachedSession({
          id,
          channel: API_CHANNEL,
          skills: [],
          createdAt: now,
          updatedAt: now,
          messages: turns.map((turn) => ({ role: turn.role, content: turn.text }))
        });
      }, [id, turns]);

  const send = useCallback(
        async (text: string) => {
          if (!client) return;
          const localId = "local-" + Date.now();
          setTurns((current) => [...current, { id: localId, role: "user", text }]);
          setBusy(true);
          setError(null);
          setStopped(false);
          setOffline(false);
          setStreamText("");

      let buffer = "";
      try {
        for await (const event of streamFor(client, id, text)) {
          if (event.type === "session") {
            // The id of the conversation just created, before its first token.
            setId(event.id);
          } else if (event.type === "delta") {
            // delta.text is the whole answer so far, not an increment.
            buffer = event.text;
            setStreamText(buffer);
          } else if (event.type === "done") {
            break;
          }
        }
        if (buffer.length > 0) {
          setTurns((current) => [
            ...current,
            { id: "assistant-" + current.length, role: "assistant", text: buffer }
          ]);
        }
      } catch (caught) {
        // A BludError carries the runtime's own status, code and message; a
        // stopped request is not an error and says so instead.
            if (isAbort(caught)) {
              if (buffer.length > 0) {
                setTurns((current) => [
                  ...current,
                  { id: "assistant-" + current.length, role: "assistant", text: buffer }
                ]);
              }
              setStopped(true);
            } else if (isOffline(caught)) {
              // The message never left the phone: take the bubble back and put the
              // text in the composer so it can be sent once the connection is back.
              setTurns((current) => current.filter((turn) => turn.id !== localId));
              setInput((current) => (current.length > 0 ? current : text));
              setOffline(true);
            } else {
              setError(describeError(caught));
            }
      } finally {
        setStreamText("");
        setBusy(false);
      }
    },
    [client, id]
  );

  // A conversation opened from the home composer carries its first message.
  useEffect(() => {
    if (sessionId || draftSent.current || !client) return;
    const text = (draft ?? "").trim();
    if (text.length === 0) return;
    draftSent.current = true;
    void send(text);
  }, [client, draft, sessionId, send]);

  const submit = useCallback(() => {
    const text = input.trim();
    if (text.length === 0 || busy || !client) return;
    setInput("");
    void send(text);
  }, [busy, client, input, send]);

  const renderTurn = ({ item }: { item: Turn }) => (
    <View
      style={[
        styles.bubble,
        item.role === "user" ? styles.userBubble : styles.assistantBubble,
        item.role === "user" ? { backgroundColor: palette.surfaceRaised } : null
      ]}
    >
      <Text style={[typography.body, { color: palette.onSurface }]}>{item.text}</Text>
    </View>
  );

  return (
    <KeyboardAvoidingView
      style={[styles.root, { backgroundColor: palette.surface, paddingTop: insets.top }]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View style={styles.header}>
        <Pressable
          onPress={onBack}
          accessibilityRole="button"
          accessibilityLabel="Back"
          style={styles.headerButton}
        >
          <Icon name="back" size={22} color={palette.onSurface} />
        </Pressable>
        <Text style={[typography.title, { color: palette.onSurface }]}>Conversation</Text>
        {busy ? (
          <Pressable
            onPress={() => cancelStream()}
            accessibilityRole="button"
            accessibilityLabel="Stop"
            style={styles.headerButton}
          >
            <Icon name="stop" size={20} color={palette.accent} />
          </Pressable>
        ) : (
          <View style={styles.headerButton} />
        )}
      </View>

      {client === null ? (
        <View style={styles.empty}>
          <Text style={[typography.body, styles.emptyText, { color: palette.onSurfaceMuted }]}>
            No runtime connected.
          </Text>
          <Pressable
            onPress={onOpenSettings}
            accessibilityRole="button"
            accessibilityLabel="Settings"
            style={[styles.headerButton, { borderWidth: 1, borderColor: palette.border }]}
          >
            <Icon name="settings" size={22} color={palette.onSurface} />
          </Pressable>
        </View>
      ) : (
        <FlatList
          data={turns}
          keyExtractor={(item) => item.id}
          renderItem={renderTurn}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            loading ? undefined : (
                  <Text style={[typography.body, styles.emptyText, { color: palette.onSurfaceMuted }]}>
                    {draft
                      ? "Sending your first message…"
                      : offline
                        ? "No connection to Blud."
                        : "Nothing in this session yet."}
                  </Text>
            )
          }
          ListFooterComponent={
            busy ? (
              <View style={[styles.bubble, styles.assistantBubble]}>
                {streamText.length > 0 ? (
                  <Text style={[typography.body, { color: palette.onSurface }]}>
                    {streamText}
                    <Text style={{ color: palette.accent }}>{"\u258C"}</Text>
                  </Text>
                ) : (
                  <View style={styles.waiting}>
                    <MascotBlink size={56} />
                  </View>
                )}
              </View>
            ) : undefined
          }
        />
      )}

          {stopped ? (
            <Text style={[typography.caption, styles.note, { color: palette.onSurfaceMuted }]}>
              Stopped. What arrived is kept above.
            </Text>
          ) : null}

          {offline && !busy ? (
            <Text style={[typography.caption, styles.note, { color: palette.onSurfaceMuted }]}>
              {turns.length > 0
                ? "Offline — showing the copy saved on this device. Reconnect to send a message."
                : "Offline — no connection to Blud."}
            </Text>
          ) : null}

      {error ? (
        <View style={[styles.errorCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.accent }]}>
          <Text style={[typography.caption, { color: palette.onSurface }]}>{formatError(error)}</Text>
        </View>
      ) : null}

      <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, spacing.md) }]}>
        <Composer
          value={input}
          onChangeText={setInput}
          onSend={submit}
          placeholder="Message Blud"
          disabled={client === null}
          busy={busy}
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
  headerButton: {
    width: 40,
    height: 40,
    borderRadius: radii.md,
    alignItems: "center",
    justifyContent: "center"
  },
  list: { paddingHorizontal: layout.gutter, paddingVertical: spacing.md, gap: spacing.md },
  bubble: { maxWidth: "88%", padding: spacing.md, borderRadius: radii.md },
  userBubble: { alignSelf: "flex-end" },
  assistantBubble: { alignSelf: "flex-start" },
  waiting: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", gap: spacing.sm, paddingHorizontal: layout.gutter },
  emptyText: { textAlign: "center" },
  note: { paddingHorizontal: layout.gutter, paddingBottom: spacing.sm },
  errorCard: {
    marginHorizontal: layout.gutter,
    marginBottom: spacing.sm,
    padding: spacing.md,
    borderWidth: 1,
    borderRadius: radii.md
  },
  footer: { paddingHorizontal: layout.gutter, paddingTop: spacing.sm }
});
