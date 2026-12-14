/**
 * Conversation: one session, streamed from the runtime.
 *
 * The first message of a new conversation goes through client.send(), because
 * the SDK has no create-session-only call: send() creates the session and posts
 * the text in one request, and on this runtime its return value is the session
 * id (the API exposes no per-message id). Every later turn streams through
 * client.replies().
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { Session } from "@blud/sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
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
import { API_CHANNEL, cancelStream } from "../lib/client";
import { describeError, formatError, isAbort, type DescribedError } from "../lib/errors";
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
  const draftSent = useRef(false);

  // An existing session is read from the runtime once; the transcript is its own.
  useEffect(() => {
    if (!client || !sessionId) return;
    let cancelled = false;
    setLoading(true);
    client
      .getSession(sessionId)
      .then((session) => {
        if (cancelled) return;
        setTurns(turnsOf(session));
      })
      .catch((caught) => {
        if (!cancelled) setError(describeError(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, sessionId]);

  const start = useCallback(
    async (text: string) => {
      if (!client) return;
      setTurns((current) => [...current, { id: "local-" + current.length, role: "user", text }]);
      setBusy(true);
      setError(null);
      setStopped(false);
      try {
        const created = await client.send({ channel: API_CHANNEL, text });
        setId(created);
        const session = await client.getSession(created);
        setTurns(turnsOf(session));
      } catch (caught) {
        setError(describeError(caught));
      } finally {
        setBusy(false);
      }
    },
    [client]
  );

  const send = useCallback(
    async (text: string) => {
      if (!client) return;
      if (!id) {
        await start(text);
        return;
      }

      setTurns((current) => [...current, { id: "local-" + current.length, role: "user", text }]);
      setBusy(true);
      setError(null);
      setStopped(false);
      setStreamText("");

      let buffer = "";
      try {
        for await (const event of client.replies(id, text)) {
          if (event.type === "delta") {
            buffer += event.text;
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
        if (isAbort(caught)) {
          // Stopping keeps what already arrived, and says that it stopped.
          if (buffer.length > 0) {
            setTurns((current) => [
              ...current,
              { id: "assistant-" + current.length, role: "assistant", text: buffer }
            ]);
          }
          setStopped(true);
        } else {
          setError(describeError(caught));
        }
      } finally {
        setStreamText("");
        setBusy(false);
      }
    },
    [client, id, start]
  );

  // A conversation opened from the home composer carries its first message.
  useEffect(() => {
    if (sessionId || draftSent.current || !client) return;
    const text = (draft ?? "").trim();
    if (text.length === 0) return;
    draftSent.current = true;
    void start(text);
  }, [client, draft, sessionId, start]);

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
        <Pressable onPress={onBack} accessibilityRole="button" accessibilityLabel="Back">
          <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>Back</Text>
        </Pressable>
        <Text style={[typography.title, { color: palette.onSurface }]}>Conversation</Text>
        {busy ? (
          <Pressable onPress={() => cancelStream()} accessibilityRole="button" accessibilityLabel="Stop">
            <Text style={[typography.caption, { color: palette.accent }]}>Stop</Text>
          </Pressable>
        ) : (
          <View style={styles.spacer} />
        )}
      </View>

      {client === null ? (
        <View style={styles.empty}>
          <Text style={[typography.body, styles.emptyText, { color: palette.onSurfaceMuted }]}>
            No runtime connected.
          </Text>
          <Pressable onPress={onOpenSettings} accessibilityRole="button">
            <Text style={[typography.caption, { color: palette.accent }]}>Open Settings</Text>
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
            loading ? null : (
              <Text style={[typography.body, styles.emptyText, { color: palette.onSurfaceMuted }]}>
                {draft ? "Sending your first message…" : "Nothing in this session yet."}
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
                    <ActivityIndicator color={palette.onSurfaceMuted} />
                    <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>replying</Text>
                  </View>
                )}
              </View>
            ) : null
          }
        />
      )}

      {stopped ? (
        <Text style={[typography.caption, styles.note, { color: palette.onSurfaceMuted }]}>
          Stopped. What arrived is kept above.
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
  spacer: { width: 40 },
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
