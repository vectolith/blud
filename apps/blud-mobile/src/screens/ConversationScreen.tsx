/**
 * Conversation: one session, streamed on the phone's own GPU.
 *
 * The reply comes from llama.rn on the device (see ../lib/localLlama), token by
 * token, so the runtime is never asked to generate anything and costs nothing
 * per message. The runtime still owns accounts and the session id: a new
 * conversation gets its id from client.createSession(), and the transcript is
 * kept app-private on the phone, keyed by that id. A transcript from before the
 * move to on-device inference is pulled from the runtime once and kept locally.
 * Stopping (the Stop control) ends the generation, and what already arrived is
 * kept and marked stopped.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { Session } from "@blud/sdk";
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
import { API_CHANNEL, cancelStream } from "../lib/client";
import { describeError, formatError, isAbort, type DescribedError } from "../lib/errors";
import {
  cancelLocalReply,
  ensureLocalContext,
  loadLocalTurns,
  LOCAL_MODEL,
  onLocalPhase,
  saveLocalTurns,
  streamLocalReply,
  type LocalPhase
} from "../lib/localLlama";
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

function describePhase(phase: LocalPhase): string | null {
  if (phase.phase === "downloading") {
    const { bytesWritten, totalBytes } = phase.progress;
    if (totalBytes > 0) {
      const percent = Math.min(100, Math.round((bytesWritten / totalBytes) * 100));
      return "Downloading " + LOCAL_MODEL.name + " for this phone (first launch)… " + percent + "%";
    }
    const mb = (bytesWritten / (1024 * 1024)).toFixed(0);
    return "Downloading " + LOCAL_MODEL.name + " for this phone (first launch)… " + mb + " MB";
  }
  if (phase.phase === "loading") return "Loading " + LOCAL_MODEL.name + "…";
  if (phase.phase === "error") return "Model unavailable: " + phase.message;
  return null;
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
  const [localPhase, setLocalPhase] = useState<LocalPhase>({ phase: "idle" });

  // The phone's own GPU is the model: download (first launch) and load it as
  // soon as a conversation opens, and follow its progress.
  useEffect(() => {
    const off = onLocalPhase(setLocalPhase);
    void ensureLocalContext().catch(() => undefined);
    return off;
  }, []);

  // The transcript is app-private and lives on the phone. A session that only
  // has its history on the runtime (from before on-device inference) is pulled
  // once and stored locally from then on.
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    setLoading(true);
    const load = async (): Promise<Turn[]> => {
      const stored = await loadLocalTurns(sessionId);
      if (stored.length > 0 || !client) return stored;
      try {
        const session = await client.getSession(sessionId);
        const migrated = turnsOf(session);
        if (migrated.length > 0) await saveLocalTurns(sessionId, migrated);
        return migrated;
      } catch {
        return stored;
      }
    };
    load()
      .then((loaded) => {
        if (!cancelled) setTurns(loaded);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, sessionId]);

  const send = useCallback(
    async (text: string) => {
      if (!client) return;
      const history: Turn[] = [...turns, { id: "local-" + turns.length, role: "user", text }];
      setTurns(history);
      setBusy(true);
      setError(null);
      setStopped(false);
      setStreamText("");

      let buffer = "";
      try {
        // The runtime stays the account and session backend only. The answer
        // is generated on the phone by llama.rn and streamed token by token,
        // so it costs the server nothing.
        let conversationId = id;
        if (!conversationId) {
          conversationId = (await client.createSession({ channel: API_CHANNEL })).id;
          setId(conversationId);
        }
        buffer = await streamLocalReply(
          history.map((turn) => ({ role: turn.role, text: turn.text })),
          (textSoFar) => setStreamText(textSoFar)
        );
        if (buffer.length > 0) {
          const finished: Turn[] = [
            ...history,
            { id: "assistant-" + history.length, role: "assistant", text: buffer }
          ];
          setTurns(finished);
          await saveLocalTurns(conversationId, finished);
        }
      } catch (caught) {
        // A stopped reply keeps what already streamed and is not an error.
        if (isAbort(caught)) {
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
    [client, id, turns]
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

  const renderTurn = ({ item }: { item: Turn }) =>
    item.role === "user" ? (
      <View style={[styles.bubble, styles.userBubble, { backgroundColor: palette.surfaceRaised }]}>
        <Text style={[typography.body, { color: palette.onSurface }]}>{item.text}</Text>
      </View>
    ) : (
      <View style={styles.assistantTurn}>
        <Text style={[typography.body, { color: palette.onSurface }]}>{item.text}</Text>
      </View>
    );

  const phaseNote = describePhase(localPhase);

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
              onPress={() => {
                cancelLocalReply();
                cancelStream();
              }}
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

      {phaseNote ? (
        <Text style={[typography.caption, styles.note, { color: palette.onSurfaceMuted }]}>
          {phaseNote}
        </Text>
      ) : null}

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
                {draft ? "Sending your first message…" : "Nothing in this session yet."}
              </Text>
            )
          }
              ListFooterComponent={
                busy ? (
                  streamText.length > 0 ? (
                    <View style={styles.assistantTurn}>
                      <Text style={[typography.body, { color: palette.onSurface }]}>
                        {streamText}
                        <Text style={{ color: palette.accent }}>{"\u258C"}</Text>
                      </Text>
                    </View>
                  ) : (
                    <View style={styles.waiting}>
                      <MascotBlink size={56} />
                    </View>
                  )
                ) : undefined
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
  headerButton: {
    width: 40,
    height: 40,
    borderRadius: radii.md,
    alignItems: "center",
    justifyContent: "center"
  },
      list: { paddingHorizontal: layout.gutter, paddingVertical: spacing.md, gap: spacing.md, width: "100%", maxWidth: 700, alignSelf: "center" },
      bubble: { maxWidth: "82%", padding: spacing.md, borderRadius: radii.md },
  assistantTurn: { alignSelf: "stretch", paddingVertical: 2 },
  userBubble: { alignSelf: "flex-end" },
  assistantBubble: { alignSelf: "flex-start" },
      waiting: { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", paddingVertical: 2 },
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
      footer: { paddingHorizontal: layout.gutter, paddingTop: spacing.sm, width: "100%", maxWidth: 700, alignSelf: "center" }
});
