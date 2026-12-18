/**
 * Conversation: local-first, streamed on the phone's own GPU/CPU.
 *
 * A new chat gets a local id immediately and works offline; a server
 * session is registered lazily, best-effort, only to associate the
 * conversation with the account — transcript content is never sent to
 * the server. Transcripts live on the phone, account-scoped (see
 * ../lib/localSessions). A server-only session opened from Home has its
 * transcript pulled once and kept locally from then on.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { Session } from "@blud/sdk";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState,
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
import { TypingDots } from "../components/TypingDots";
import { API_CHANNEL, cancelStream, currentStreamGeneration } from "../lib/client";
import { describeError, formatError, isAbort, type DescribedError } from "../lib/errors";
import {
  cancelLocalReply,
  ensureLocalContext,
  giveModelConsent,
  LOCAL_MODEL,
  onLocalPhase,
  partialModelDownload,
  streamLocalReply,
  type LocalPhase
} from "../lib/localLlama";
import { loadLocalIndex, loadLocalTurns, saveLocalTurns, setLocalServerId } from "../lib/localSessions";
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
      return "Downloading blud on-device for this phone (first launch)… " + percent + "%";
    }
    const mb = (bytesWritten / (1024 * 1024)).toFixed(0);
    return "Downloading blud on-device for this phone (first launch)… " + mb + " MB";
  }
  if (phase.phase === "paused") {
    const gb = (bytes: number) => String(Math.round((bytes / 1e9) * 10) / 10);
    return (
      "Download paused (" + gb(phase.progress.bytesWritten) + " of " + gb(phase.progress.totalBytes) +
      " GB kept on this phone). Resume it below or in Settings."
    );
  }
  if (phase.phase === "verifying") return "Verifying the download…";
  if (phase.phase === "loading") return "Loading blud on-device…";
  if (phase.phase === "error") return "blud on-device unavailable: " + phase.message;
  return null;
}

/** Inline markdown basics: **bold**, `code`, https links (host shown). */
function renderInline(text: string, color: string, keyPrefix: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const re = /(\*\*([^*]+)\*\*)|(`([^`]+)`)|(\[([^\]]+)\]\((https:\/\/[^\s)]+)\))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let i = 0;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    if (match[2]) {
      parts.push(<Text key={keyPrefix + i} style={{ fontWeight: "700", color }}>{match[2]}</Text>);
    } else if (match[4]) {
      parts.push(<Text key={keyPrefix + i} style={{ fontFamily: "Menlo", color }}>{match[4]}</Text>);
    } else if (match[6]) {
      let host = "";
      try { host = new URL(match[6]).host; } catch { /* keep empty */ }
      parts.push(
        <Text key={keyPrefix + i} style={{ color, textDecorationLine: "underline" }}>
          {match[5]}{host && !match[5].includes(host) ? " (" + host + ")" : ""}
        </Text>
      );
    }
    last = match.index + match[0].length;
    i += 1;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** Block markdown basics: headings, bullets, numbered lists, code fences. */
function MarkdownText({ text, color }: { text: string; color: string }) {
  const lines = text.split("\n");
  const blocks: React.ReactNode[] = [];
  let inFence = false;
  let fence: string[] = [];
  lines.forEach((line, index) => {
    if (/^\s*```/.test(line)) {
      if (inFence) {
        blocks.push(
          <Text key={index} selectable style={[typography.caption, { color, fontFamily: "Menlo" }]}>
            {fence.join("\n")}
          </Text>
        );
        fence = [];
      }
      inFence = !inFence;
      return;
    }
    if (inFence) { fence.push(line); return; }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push(
        <Text key={index} selectable accessibilityRole="header"
          style={[typography.body, { color, fontWeight: "700", marginTop: 6 }]}>
          {renderInline(heading[2] ?? "", color, "h" + index)}
        </Text>
      );
      return;
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const numbered = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      blocks.push(
        <Text key={index} selectable style={[typography.body, { color, paddingLeft: 14 }]}>
          {(bullet ? "•  " : (numbered?.[1] ?? "") + ".  ")}
          {renderInline((bullet?.[1] ?? numbered?.[2]) ?? "", color, "l" + index)}
        </Text>
      );
      return;
    }
    if (line.trim().length === 0) return;
    blocks.push(
      <Text key={index} selectable style={[typography.body, { color }]}>
        {renderInline(line, color, "p" + index)}
      </Text>
    );
  });
  if (fence.length > 0) {
    blocks.push(
      <Text key="fence-tail" selectable style={[typography.caption, { color, fontFamily: "Menlo" }]}>
        {fence.join("\n")}
      </Text>
    );
  }
  return <View style={{ gap: 4 }}>{blocks}</View>;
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
  const { client, session } = useRuntime();
  const email = session?.email ?? "";

  const [id] = useState<string>(() => sessionId ?? "local_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [streamText, setStreamText] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<DescribedError | null>(null);
  const [stopped, setStopped] = useState(false);
  const draftSent = useRef(false);
  const partialRef = useRef("");
  const listRef = useRef<FlatList<Turn>>(null);
  const stickBottomRef = useRef(true);
  const [localPhase, setLocalPhase] = useState<LocalPhase>({ phase: "idle" });
  const [partialBytes, setPartialBytes] = useState<number | null>(null);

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
    if (!sessionId || !email) return;
    let cancelled = false;
    setLoading(true);
    const load = async (): Promise<Turn[]> => {
      const stored = await loadLocalTurns(email, sessionId);
      if (stored.length > 0 || !client) return stored;
      try {
        const remote = await client.getSession(sessionId);
        const migrated = turnsOf(remote);
        if (migrated.length > 0) {
          await saveLocalTurns(email, sessionId, migrated);
          await setLocalServerId(email, sessionId, sessionId);
        }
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
  }, [client, email, sessionId]);

  const send = useCallback(
    async (text: string) => {
      const history: Turn[] = [...turns, { id: "user-" + Date.now().toString(36) + "-" + turns.length, role: "user", text }];
      setTurns(history);
      // The user's message is saved before generation starts, so it is in
      // history even if generation fails, is stopped, or the app dies.
      if (email) void saveLocalTurns(email, id, history);
      // Register a server session lazily for account association.
      // Best-effort and never blocking; no transcript content is sent.
      if (client && email) {
        void (async () => {
          const entries = await loadLocalIndex(email);
          if (!entries.find((entry) => entry.id === id)?.serverId) {
            const created = await client.createSession({ channel: API_CHANNEL });
            await setLocalServerId(email, id, created.id);
          }
        })().catch(() => undefined);
      }
      setBusy(true);
      setError(null);
      setStopped(false);
      setStreamText("");

      let buffer = "";
      partialRef.current = "";
      try {
        // The runtime stays the account and session backend only. The answer
        // is generated on the phone by llama.rn and streamed token by token,
        // so it costs the server nothing.
        buffer = await streamLocalReply(
          history.map((turn) => ({ id: turn.id, role: turn.role, text: turn.text })),
          (textSoFar) => {
            // Keep the partial in a ref: on stop the promise rejects
            // and `buffer` is never assigned, but what streamed so far
            // must survive.
            partialRef.current = textSoFar;
            setStreamText(textSoFar);
          }
        );
        partialRef.current = buffer;
        if (buffer.length > 0) {
          const finished: Turn[] = [
            ...history,
            { id: "assistant-" + history.length, role: "assistant", text: buffer }
          ];
          setTurns(finished);
          if (email) await saveLocalTurns(email, id, finished);
        }
      } catch (caught) {
        // A stopped reply keeps what already streamed and is not an error.
        if (isAbort(caught)) {
          const partial = buffer.length > 0 ? buffer : partialRef.current;
          if (partial.length > 0) {
            const kept: Turn[] = [...history, { id: "assistant-" + history.length, role: "assistant", text: partial }];
            setTurns(kept);
            if (email) void saveLocalTurns(email, id, kept);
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
    [client, email, id, turns]
  );

  // A conversation opened from the home composer carries its first message.
  useEffect(() => {
    if (sessionId || draftSent.current) return;
    const text = (draft ?? "").trim();
    if (text.length === 0) return;
    draftSent.current = true;
    void send(text);
  }, [draft, sessionId, send]);

  const submit = useCallback(() => {
    const text = input.trim();
    if (text.length === 0 || busy) return;
    setInput("");
    void send(text);
  }, [busy, input, send]);

  // Backgrounding mid-generation: stop cleanly and keep the partial reply
  // rather than letting the OS kill the process mid-token.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active" && busy) cancelLocalReply();
    });
    return () => subscription.remove();
  }, [busy]);

  const downloadModel = useCallback(async () => {
    await giveModelConsent();
    setError(null);
    await ensureLocalContext().catch((caught) => {
      // Pausing/cancelling keeps the partial for resume; not an error.
      if (!isAbort(caught)) setError(describeError(caught));
    });
  }, []);

  // A kept partial turns the consent card into a resume offer.
  useEffect(() => {
    if (localPhase.phase !== "needs-consent" && localPhase.phase !== "paused") return;
    let cancelled = false;
    void partialModelDownload().then((partial) => {
      if (!cancelled) setPartialBytes(partial ? partial.bytesWritten : null);
    });
    return () => {
      cancelled = true;
    };
  }, [localPhase.phase]);

  const renderTurn = ({ item }: { item: Turn }) =>
    item.role === "user" ? (
      <View style={[styles.bubble, styles.userBubble, { backgroundColor: palette.surfaceRaised }]}>
        <Text selectable style={[typography.body, { color: palette.onSurface }]}>{item.text}</Text>
      </View>
    ) : (
      <View style={styles.assistantTurn}>
        <MarkdownText text={item.text} color={palette.onSurface} />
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
        {busy || localPhase.phase === "downloading" || localPhase.phase === "loading" || localPhase.phase === "verifying" ? (
            <Pressable
              onPress={() => {
                cancelLocalReply();
                cancelStream(currentStreamGeneration());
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

      {localPhase.phase === "needs-consent" || localPhase.phase === "paused" ? (
        <View style={[styles.errorCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
          <Text style={[typography.title, { color: palette.onSurface }]}>
            {partialBytes !== null ? "Resume the download?" : "Download blud on-device?"}
          </Text>
          <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
            Replies run on this phone. That needs a one-time download of about{" "}
            {Math.round((LOCAL_MODEL.expectedBytes / 1e9) * 10) / 10} GB. It may use mobile data on a
            metered connection — Wi-Fi is recommended — and needs the storage to spare. You can delete
            it later in Settings. Your messages stay on this phone either way.
            {partialBytes !== null
              ? " " +
                String(Math.round((partialBytes / 1e9) * 10) / 10) +
                " GB is already on this phone and will not be downloaded again."
              : ""}
          </Text>
          <Pressable
            onPress={() => void downloadModel()}
            accessibilityRole="button"
            accessibilityLabel={
              partialBytes !== null
                ? "Resume download (" +
                  String(Math.round((partialBytes / 1e9) * 10) / 10) +
                  " of " +
                  String(Math.round((LOCAL_MODEL.expectedBytes / 1e9) * 10) / 10) +
                  " GB)"
                 : "Download blud on-device"
            }
            style={[styles.headerButton, { borderWidth: 1, borderColor: palette.border, width: "auto", paddingHorizontal: spacing.md }]}
          >
            <Text style={[typography.body, { color: palette.onSurface }]}>
              {partialBytes !== null
                ? "Resume download (" +
                  String(Math.round((partialBytes / 1e9) * 10) / 10) +
                  " of " +
                  String(Math.round((LOCAL_MODEL.expectedBytes / 1e9) * 10) / 10) +
                  " GB)"
                : "Download"}
            </Text>
          </Pressable>
        </View>
      ) : null}
      {(
        <FlatList
          ref={listRef}
          data={turns}
          onContentSizeChange={() => {
            if (stickBottomRef.current) listRef.current?.scrollToEnd({ animated: false });
          }}
          onScroll={(event) => {
            const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
            stickBottomRef.current =
              contentSize.height - contentOffset.y - layoutMeasurement.height < 160;
          }}
          scrollEventThrottle={64}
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
                      <MarkdownText text={streamText} color={palette.onSurface} />
                      <Text style={{ color: palette.accent }}>{"\u258C"}</Text>
                    </View>
                  ) : (
                    <View style={styles.waiting}>
                      <TypingDots color={palette.onSurfaceMuted} />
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
          <Pressable onPress={onOpenSettings} accessibilityRole="button" accessibilityLabel="Open settings">
            <Text style={[typography.caption, { color: palette.accent }]}>Open Settings</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, spacing.md) }]}>
        <Composer
          value={input}
          onChangeText={setInput}
          onSend={submit}
          placeholder="Message Blud"
          disabled={false}
          busy={busy}
          onStop={() => {
            cancelLocalReply();
            cancelStream(currentStreamGeneration());
          }}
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
    width: 44,
    height: 44,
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
