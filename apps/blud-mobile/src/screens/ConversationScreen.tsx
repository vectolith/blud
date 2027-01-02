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
 * First run: the first message can be sent before blud on-device is
 * downloaded. It is kept, the download card appears, and the reply
 * starts by itself once the download finishes — nobody retypes.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { Session } from "@blud/sdk";
import React, { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  FlatList,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Composer } from "../components/Composer";
import { Segmented } from "../components/controls";
import { DownloadProgress } from "../components/DownloadProgress";
import { Icon } from "../components/Icon";
import { withPressed } from "../components/pressable";
import { MascotHeader } from "../components/Mascot";
import { MascotBlink } from "../components/MascotBlink";
import { useRuntimeApi, type QueueKind, type SessionKind } from "../lib/api";
import { setChatMeta } from "../lib/chatMeta";
import { API_CHANNEL, cancelStream, currentStreamGeneration } from "../lib/client";
import { readDraft, writeDraft } from "../lib/drafts";
import { describeError, formatError, isAbort, isGitHubReconnect, type DescribedError } from "../lib/errors";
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
import { layout, radii, spacing, typography, type Palette } from "../theme/tokens";
import { useTheme } from "../theme/theme";

interface Turn {
  id: string;
  role: "user" | "assistant";
  text: string;
}

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

function turnsOf(session: Session): Turn[] {
  return session.messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message, index) => ({
      id: (message as { id?: string }).id ?? message.role + "-" + index,
      role: message.role === "user" ? "user" : "assistant",
      text: message.content
    }));
}

function gb(bytes: number): string {
  return String(Math.round((bytes / 1e9) * 10) / 10);
}

function describePhase(phase: LocalPhase): string | null {
  if (phase.phase === "downloading") {
    return "Downloading blud on-device for this phone (first launch)…";
  }
  if (phase.phase === "paused") return "Download paused — resume it in Settings to use blud on-device.";
  if (phase.phase === "verifying") return "Verifying the download…";
  if (phase.phase === "loading") return "Loading blud on-device…";
  if (phase.phase === "error") {
    return "blud on-device unavailable: " + formatError({ message: phase.message });
  }
  return null;
}

/** Inline markdown: **bold**, *italic*, ~~strike~~, `code`, https links. */
function renderInline(text: string, palette: Palette, keyPrefix: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const re =
    /(\*\*([^*]+)\*\*)|(\*([^*\n]+)\*)|(?<![\w])_([^_\n]+)_(?![\w])|(~~([^~]+)~~)|(`([^`]+)`)|(\[([^\]]+)\]\((https:\/\/[^\s)]+)\))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let i = 0;
  const color = palette.onSurface;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    const key = keyPrefix + i;
    if (match[2]) {
      parts.push(<Text key={key} style={{ fontWeight: "700", color }}>{match[2]}</Text>);
    } else if (match[4] || match[6]) {
      parts.push(<Text key={key} style={{ fontStyle: "italic", color }}>{match[4] ?? match[6]}</Text>);
    } else if (match[8]) {
      parts.push(
        <Text key={key} style={{ textDecorationLine: "line-through", color }}>{match[8]}</Text>
      );
    } else if (match[10]) {
      parts.push(
        <Text
          key={key}
          style={{
            fontFamily: MONO,
            fontSize: 14,
            color,
            backgroundColor: palette.surfaceInset
          }}
        >
          {" " + match[10] + " "}
        </Text>
      );
    } else if (match[13]) {
      const url = match[13];
      let host = "";
      try { host = new URL(url).host; } catch { /* keep empty */ }
      parts.push(
        <Text
          key={key}
          accessibilityRole="link"
          onPress={() => void Linking.openURL(url).catch(() => undefined)}
          style={{ color: palette.accent, textDecorationLine: "underline" }}
        >
          {match[12]}{host && !(match[12] ?? "").includes(host) ? " (" + host + ")" : ""}
        </Text>
      );
    }
    last = match.index + match[0].length;
    i += 1;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

const TABLE_SEPARATOR = /^\s*\|?[\s:|-]+\|[\s:|-]*$/;

/** Block markdown: headings, lists, quotes, tables, code fences, rules. */
const MarkdownText = memo(function MarkdownText({
  text,
  palette: basePalette
}: {
  text: string;
  palette: Palette;
}) {
  // Code/table wells sit inside the gray assistant bubble, so they use
  // the bubble inset tone rather than the page inset.
  const palette = { ...basePalette, surfaceInset: basePalette.bubbleInset };
  const color = palette.onSurface;
  const lines = text.split("\n");
  const blocks: React.ReactNode[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const key = "b" + index;

    if (/^\s*```/.test(line)) {
      const fence: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index] ?? "")) {
        fence.push(lines[index] ?? "");
        index += 1;
      }
      index += 1; // closing fence (or past the end while streaming)
      blocks.push(
        <ScrollView
          key={key}
          horizontal
          showsHorizontalScrollIndicator={false}
          style={[styles.codeBlock, { backgroundColor: palette.surfaceInset }]}
          contentContainerStyle={styles.codeContent}
        >
          <Text selectable style={[styles.codeText, { color }]}>
            {fence.join("\n")}
          </Text>
        </ScrollView>
      );
      continue;
    }

    // Table: a pipe row followed by a --- separator row.
    if (line.includes("|") && TABLE_SEPARATOR.test(lines[index + 1] ?? "")) {
      const header = splitTableRow(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && (lines[index] ?? "").includes("|") && (lines[index] ?? "").trim()) {
        rows.push(splitTableRow(lines[index] ?? ""));
        index += 1;
      }
      const renderRow = (cells: string[], rowKey: string, head: boolean) => (
        <View
          key={rowKey}
          style={[
            styles.tableRow,
            head ? { backgroundColor: palette.surfaceInset } : null,
            { borderColor: palette.border }
          ]}
        >
          {header.map((_, cellIndex) => (
            <Text
              key={cellIndex}
              selectable
              style={[
                styles.tableCell,
                { color, fontWeight: head ? "700" : "400", borderColor: palette.border }
              ]}
            >
              {renderInline(cells[cellIndex] ?? "", palette, rowKey + "c" + cellIndex)}
            </Text>
          ))}
        </View>
      );
      blocks.push(
        <View key={key} style={[styles.table, { borderColor: palette.border }]}>
          {renderRow(header, key + "h", true)}
          {rows.map((row, rowIndex) => renderRow(row, key + "r" + rowIndex, false))}
        </View>
      );
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const level = (heading[1] ?? "#").length;
      blocks.push(
        <Text
          key={key}
          selectable
          accessibilityRole="header"
          style={[
            level === 1 ? styles.h1 : level === 2 ? typography.title : typography.body,
            { color, fontWeight: "700", marginTop: blocks.length > 0 ? spacing.sm : 0 }
          ]}
        >
          {renderInline(heading[2] ?? "", palette, key)}
        </Text>
      );
      index += 1;
      continue;
    }

    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<View key={key} style={[styles.rule, { backgroundColor: palette.border }]} />);
      index += 1;
      continue;
    }

    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      blocks.push(
        <Text
          key={key}
          selectable
          style={[typography.body, styles.quote, { color: palette.onSurfaceMuted, borderColor: palette.border }]}
        >
          {renderInline(quote[1] ?? "", palette, key)}
        </Text>
      );
      index += 1;
      continue;
    }

    const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    const numbered = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line);
    if (task || bullet || numbered) {
      const indent = Math.min(3, Math.floor(((task ?? bullet ?? numbered)?.[1] ?? "").length / 2));
      const marker = task
        ? (task[2] ?? " ").toLowerCase() === "x"
          ? "☑  "
          : "☐  "
        : bullet
          ? "•  "
          : (numbered?.[2] ?? "") + ".  ";
      const body = task?.[3] ?? bullet?.[2] ?? numbered?.[3] ?? "";
      blocks.push(
        <Text
          key={key}
          selectable
          style={[typography.body, { color, paddingLeft: 14 + indent * 16 }]}
        >
          {marker}
          {renderInline(body, palette, key)}
        </Text>
      );
      index += 1;
      continue;
    }

    if (line.trim().length === 0) {
      index += 1;
      continue;
    }
    blocks.push(
      <Text key={key} selectable style={[typography.body, { color }]}>
        {renderInline(line, palette, key)}
      </Text>
    );
    index += 1;
  }
  return <View style={styles.markdown}>{blocks}</View>;
});

/** One turn. Memoized so streaming tokens never re-render settled turns. */
const TurnRow = memo(function TurnRow({ item, palette, rating, onFeedback }: { item: Turn; palette: Palette; rating?: number; onFeedback?: (item: Turn, rating: 1 | -1 | 0) => void }) {
  if (item.role === "user") {
    return (
      <View style={[styles.bubble, styles.userBubble, { backgroundColor: palette.bubbleUser }]}>
        <Text selectable style={[typography.body, { color: palette.onBubbleUser }]}>
          {item.text}
        </Text>
      </View>
    );
  }
  return (
    <View>
      <View style={[styles.bubble, styles.assistantBubble, { backgroundColor: palette.bubbleAssistant }]}>
        <MarkdownText text={item.text} palette={palette} />
      </View>
      {onFeedback ? (
        <View style={{ flexDirection: "row", gap: 4, marginLeft: 6, marginTop: 2 }}>
          {([1, -1] as const).map((value) => (
            <Pressable key={value} hitSlop={8} accessibilityRole="button"
              accessibilityLabel={value === 1 ? "Good reply" : "Bad reply"}
              accessibilityState={{ selected: rating === value }}
              onPress={() => onFeedback(item, rating === value ? 0 : value)}
              style={withPressed({ padding: 4, opacity: rating === value ? 1 : 0.45 })}>
              <Text style={{ fontSize: 14 }}>{value === 1 ? "👍" : "👎"}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
});

export interface ConversationScreenProps {
  sessionId?: string;
  draft?: string;
  /** Main chats are pinned/protected; everything else is a side chat. */
  kind?: SessionKind;
  title?: string;
  onOpenSettings: () => void;
  onOpenDrawer: () => void;
  onOpenProfile: () => void;
  onNewChat: () => void;
  /** Space under the composer (tab bar / safe area), from the shell. */
  bottomPad: number;
  /** Live activity for the header status pill; null when idle. */
  workingStatus: string | null;
  onWorkingChange: (activity: string | null) => void;
}

interface QueuedChip {
  localId: string;
  serverId?: string;
  text: string;
  kind: QueueKind;
  /** True while the server enqueue is still in flight. */
  pendingServer: boolean;
  /** True when it lives only on this phone (no runtime / enqueue failed). */
  localOnly: boolean;
}

export function ConversationScreen({
  sessionId,
  draft,
  kind = "side",
  title: routeTitle,
  onOpenSettings,
  onOpenDrawer,
  onOpenProfile,
  onNewChat,
  bottomPad,
  workingStatus,
  onWorkingChange
}: ConversationScreenProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { client, session } = useRuntime();
  const api = useRuntimeApi();
  const [feedback, setFeedback] = useState<Record<string, number>>({});
  const email = session?.email ?? "";

  const [id] = useState<string>(
    () => sessionId ?? "local_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
  );
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [streamText, setStreamText] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<DescribedError | null>(null);
  const [stopped, setStopped] = useState(false);
  const [consentDismissed, setConsentDismissed] = useState(false);
  const draftSent = useRef(false);
  const partialRef = useRef("");
  /** History waiting on the first download; answered when it lands. */
  const pendingRef = useRef<Turn[] | null>(null);
  const listRef = useRef<FlatList<Turn>>(null);
  const stickBottomRef = useRef(true);
  const [localPhase, setLocalPhase] = useState<LocalPhase>({ phase: "idle" });
  const [partialBytes, setPartialBytes] = useState<number | null>(null);
  const [queue, setQueue] = useState<QueuedChip[]>([]);
  const [queueKind, setQueueKind] = useState<QueueKind>("task");
  const [queueError, setQueueError] = useState<string | null>(null);
  const turnsRef = useRef<Turn[]>([]);
  const busyRef = useRef(false);
  const queueRef = useRef<QueuedChip[]>([]);
  const serverIdRef = useRef<string | null>(
    sessionId && !sessionId.startsWith("local_") ? sessionId : null
  );
  const stopReasonRef = useRef<"user" | "steer">("user");
  const processingQueueRef = useRef(false);
  const queueLoadedForRef = useRef<string | null>(null);
  const propSessionIdRef = useRef(sessionId);
  propSessionIdRef.current = sessionId;
  const initialSessionIdRef = useRef(sessionId);

  const applyTurns = useCallback((next: Turn[]) => {
    turnsRef.current = next;
    setTurns(next);
  }, []);
  const applyQueue = useCallback((next: QueuedChip[]) => {
    queueRef.current = next;
    setQueue(next);
  }, []);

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
        const fb = (remote as { feedback?: Record<string, number> }).feedback;
        if (fb) setFeedback(fb);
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
        if (cancelled) return;
        // A server id that arrives after mount (new side chat
        // registering) must not wipe a transcript already started.
        if (sessionId !== initialSessionIdRef.current && turnsRef.current.length > 0) {
          serverIdRef.current = sessionId;
          return;
        }
        applyTurns(loaded);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applyTurns, client, email, sessionId]);

  // An unsent follow-up survives leaving and relaunching.
  useEffect(() => {
    if (!sessionId || !email) return;
    let cancelled = false;
    void readDraft(email, sessionId).then((saved) => {
      if (!cancelled && saved) setInput((current) => current || saved);
    });
    return () => {
      cancelled = true;
    };
  }, [email, sessionId]);

  const updateInput = useCallback(
    (next: string) => {
      setInput(next);
      if (sessionId) writeDraft(email, sessionId, next);
    },
    [email, sessionId]
  );

  /**
   * The server session this conversation is associated with, creating
   * it (main via its pinned endpoint, side chats as kind:"side") when
   * needed. Null when no runtime is reachable — the chat still works
   * on-device and queued messages stay local, labelled as such.
   */
  const ensureServerSession = useCallback(
    async (titleHint?: string): Promise<string | null> => {
      if (serverIdRef.current) return serverIdRef.current;
      const fromProp = propSessionIdRef.current;
      if (fromProp && !fromProp.startsWith("local_")) {
        serverIdRef.current = fromProp;
        return fromProp;
      }
      if (email) {
        const entries = await loadLocalIndex(email).catch(() => []);
        const known = entries.find((entry) => entry.id === id)?.serverId;
        if (known) {
          serverIdRef.current = known;
          return known;
        }
      }
      try {
        let createdId: string | null = null;
        if (api) {
          const created =
            kind === "main"
              ? await api.ensureMainSession()
              : await api.createSession({ channel: API_CHANNEL, kind, title: titleHint });
          createdId = created?.id ?? null;
        }
        if (!createdId && client) {
          createdId = (await client.createSession({ channel: API_CHANNEL })).id;
        }
        if (createdId) {
          serverIdRef.current = createdId;
          if (email) {
            await setLocalServerId(email, id, createdId);
            void setChatMeta(email, id, { kind });
            if (createdId !== id) void setChatMeta(email, createdId, { kind });
          }
        }
        return createdId;
      } catch {
        return null;
      }
    },
    [api, client, email, id, kind]
  );

  // Queued messages the server already holds for this session (queued
  // from the web, or before a relaunch) show as chips here too.
  useEffect(() => {
    if (!api) return;
    void (async () => {
      const serverId =
        serverIdRef.current ??
        (sessionId && !sessionId.startsWith("local_") ? sessionId : undefined) ??
        (email
          ? (await loadLocalIndex(email).catch(() => [])).find((entry) => entry.id === id)
              ?.serverId
          : undefined);
      if (!serverId || queueLoadedForRef.current === serverId) return;
      queueLoadedForRef.current = serverId;
      serverIdRef.current = serverId;
      try {
        const items = await api.listQueue(serverId);
        const known = new Set(queueRef.current.map((chip) => chip.serverId));
        const fresh = items
          .filter((item) => !known.has(item.id))
          .map(
            (item): QueuedChip => ({
              localId: "server-" + item.id,
              serverId: item.id,
              text: item.text,
              kind: item.kind,
              pendingServer: false,
              localOnly: false
            })
          );
        if (fresh.length > 0) applyQueue([...queueRef.current, ...fresh]);
      } catch {
        // Queue unreadable right now: local chips still work, and the
        // next enqueue surfaces any real error.
      }
    })();
  }, [api, applyQueue, email, id, sessionId]);

  const processQueueRef = useRef<() => Promise<void>>(async () => undefined);

  /** Generate a reply to `history` (whose last turn is the user's). */
  const generate = useCallback(
    async (history: Turn[]) => {
      busyRef.current = true;
      setBusy(true);
      setError(null);
      setStopped(false);
      setStreamText("");
      stickBottomRef.current = true;
      let outcome: "done" | "stopped" | "error" | "consent" = "done";

      let buffer = "";
      partialRef.current = "";
      try {
        // The runtime stays the account and session backend only. The answer
        // is generated on the phone and streamed token by token, so it
        // costs the server nothing.
        buffer = await streamLocalReply(
          history.map((turn) => ({ id: turn.id, role: turn.role, text: turn.text })),
          (textSoFar) => {
            // Keep the partial in a ref: on stop the promise rejects
            // and `buffer` is never assigned, but what streamed so far
            // must survive.
            partialRef.current = textSoFar;
            setStreamText(textSoFar);
          },
          // Weather fork: Bearer-authed SDK tool call when signed in;
          // offline/disconnect falls back to a local finish inside.
          client ? { callServerTool: (name, args) => client.callTool(name, args) } : {}
        );
        partialRef.current = buffer;
        if (buffer.trim().length > 0) {
          const finished: Turn[] = [
            ...history,
            { id: "assistant-" + history.length, role: "assistant", text: buffer }
          ];
          applyTurns(finished);
          if (email) await saveLocalTurns(email, id, finished);
        } else {
          // An empty reply is a failure the user can retry, not silence.
          outcome = "error";
          setError({ message: "blud didn't produce a reply. Try again." });
        }
      } catch (caught) {
        if (caught instanceof Error && caught.name === "NeedsConsent") {
          // First run: keep the message, show the download card, and let
          // the ready-phase effect answer it when the download lands.
          outcome = "consent";
          pendingRef.current = history;
          setConsentDismissed(false);
        } else if (isAbort(caught)) {
          outcome = "stopped";
          // A stopped reply keeps what already streamed and is not an error.
          const partial = buffer.length > 0 ? buffer : partialRef.current;
          if (partial.length > 0) {
            const kept: Turn[] = [
              ...history,
              { id: "assistant-" + history.length, role: "assistant", text: partial }
            ];
            applyTurns(kept);
            if (email) void saveLocalTurns(email, id, kept);
          }
          setStopped(true);
        } else {
          outcome = "error";
          setError(describeError(caught));
        }
      } finally {
        setStreamText("");
        busyRef.current = false;
        setBusy(false);
        // Queued follow-ups run next on a normal finish, and a steer
        // runs right after the reply it interrupted. A manual stop or
        // an error leaves the chips in place to run or cancel by hand.
        const steerRun = outcome === "stopped" && stopReasonRef.current === "steer";
        stopReasonRef.current = "user";
        if ((outcome === "done" || steerRun) && !processingQueueRef.current) {
          void processQueueRef.current();
        }
      }
    },
    [applyTurns, client, email, id]
  );

  // The download finished with a message waiting: answer it now.
  useEffect(() => {
    if (localPhase.phase !== "ready" || !pendingRef.current) return;
    const pending = pendingRef.current;
    pendingRef.current = null;
    void generate(pending);
  }, [generate, localPhase.phase]);

  const send = useCallback(
    async (text: string) => {
      const current = turnsRef.current;
      const history: Turn[] = [
        ...current,
        { id: "user-" + Date.now().toString(36) + "-" + current.length, role: "user", text }
      ];
      applyTurns(history);
      // The user's message is saved before generation starts, so it is in
      // history even if generation fails, is stopped, or the app dies.
      if (email) void saveLocalTurns(email, id, history);
      // Register a server session lazily for account association.
      // Best-effort and never blocking; no transcript content is sent.
      void ensureServerSession(text.slice(0, 80));
      await generate(history);
    },
    [applyTurns, email, ensureServerSession, generate, id]
  );

  /**
   * Drain the queue one message at a time. A server-backed item is
   * deleted from the server queue before it runs here, so the runtime
   * cannot also run it; if that delete fails the chip stays and
   * nothing runs twice.
   */
  const processQueue = useCallback(async () => {
    if (processingQueueRef.current || busyRef.current) return;
    processingQueueRef.current = true;
    try {
      while (queueRef.current.length > 0 && !busyRef.current) {
        let chip = queueRef.current[0] as QueuedChip;
        // Wait briefly for an in-flight enqueue to settle so a
        // server item is never run locally and left queued remotely.
        for (let attempt = 0; chip.pendingServer && attempt < 25; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          chip = queueRef.current.find((item) => item.localId === chip.localId) ?? chip;
          if (!queueRef.current.some((item) => item.localId === chip.localId)) break;
        }
        if (!queueRef.current.some((item) => item.localId === chip.localId)) continue;
        if (chip.serverId && api) {
          const serverId = serverIdRef.current ?? (await ensureServerSession());
          if (!serverId) {
            setQueueError("Couldn't reach the server queue — the message stays queued.");
            return;
          }
          try {
            const removed = await api.deleteQueueItem(serverId, chip.serverId);
            if (!removed) {
              // Already drained (e.g. by a web turn) or cancelled
              // elsewhere: drop the chip instead of running it twice.
              applyQueue(queueRef.current.filter((item) => item.localId !== chip.localId));
              continue;
            }
          } catch (caught) {
            setQueueError(
              "Couldn't clear the queued message on the server, so it hasn't run: " +
                formatError(describeError(caught))
            );
            return;
          }
        }
        applyQueue(queueRef.current.filter((item) => item.localId !== chip.localId));
        setQueueError(null);
        await send(chip.text);
      }
    } finally {
      processingQueueRef.current = false;
    }
  }, [api, applyQueue, ensureServerSession, send]);
  processQueueRef.current = processQueue;

  /** Queue a follow-up while a reply is running (steer or next task). */
  const enqueue = useCallback(
    async (text: string, chipKind: QueueKind) => {
      const chip: QueuedChip = {
        localId: "q-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        text,
        kind: chipKind,
        pendingServer: Boolean(api),
        localOnly: !api
      };
      // A steer jumps the queue; tasks run in the order they were sent.
      applyQueue(
        chipKind === "steer" ? [chip, ...queueRef.current] : [...queueRef.current, chip]
      );
      setQueueError(null);
      if (api) {
        try {
          const serverId = await ensureServerSession(text.slice(0, 80));
          if (!serverId) throw new Error("No server session");
          const saved = await api.enqueue(serverId, text, chipKind);
          applyQueue(
            queueRef.current.map((item) =>
              item.localId === chip.localId
                ? {
                    ...item,
                    serverId: saved?.id,
                    pendingServer: false,
                    localOnly: !saved
                  }
                : item
            )
          );
          if (!saved) {
            setQueueError("Queued on this phone — the server didn't confirm it.");
          }
        } catch {
          applyQueue(
            queueRef.current.map((item) =>
              item.localId === chip.localId
                ? { ...item, pendingServer: false, localOnly: true }
                : item
            )
          );
          setQueueError("Queued on this phone — the server queue couldn't be reached.");
        }
      }
      if (chipKind === "steer" && busyRef.current) {
        // Steering interrupts the current reply; the steer message
        // runs immediately after, with the partial kept above.
        stopReasonRef.current = "steer";
        cancelLocalReply();
        cancelStream(currentStreamGeneration());
      } else if (!busyRef.current) {
        void processQueue();
      }
    },
    [api, applyQueue, ensureServerSession, processQueue]
  );

  const cancelChip = useCallback(
    async (chip: QueuedChip) => {
      if (chip.pendingServer) return;
      if (chip.serverId && api) {
        const serverId = serverIdRef.current;
        if (!serverId) {
          setQueueError("Couldn't reach the server queue to cancel that message.");
          return;
        }
        try {
          await api.deleteQueueItem(serverId, chip.serverId);
        } catch (caught) {
          setQueueError(
            "Couldn't cancel the queued message on the server: " +
              formatError(describeError(caught))
          );
          return;
        }
      }
      applyQueue(queueRef.current.filter((item) => item.localId !== chip.localId));
      setQueueError(null);
    },
    [api, applyQueue]
  );

  /** Re-answer the last user message, replacing the reply after it. */
  const regenerate = useCallback(() => {
    if (busyRef.current) return;
    const current = turnsRef.current;
    const lastUser = current.map((turn) => turn.role).lastIndexOf("user");
    if (lastUser < 0) return;
    const history = current.slice(0, lastUser + 1);
    applyTurns(history);
    if (email) void saveLocalTurns(email, id, history);
    void generate(history);
  }, [applyTurns, email, generate, id]);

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
    if (text.length === 0) return;
    updateInput("");
    if (busyRef.current) {
      void enqueue(text, queueKind);
      return;
    }
    void send(text);
  }, [enqueue, input, queueKind, send, updateInput]);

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

  // Report live activity to the shell: the header status pill, drawer
  // and profile sheet all read the same measured state.
  const baseActivity = busy
    ? streamText.length > 0
      ? "Replying"
      : "Thinking"
    : localPhase.phase === "downloading"
      ? "Downloading"
      : localPhase.phase === "verifying"
        ? "Verifying download"
        : localPhase.phase === "loading"
          ? "Loading"
          : null;
  const activity =
    baseActivity && queue.length > 0
      ? baseActivity + " · " + queue.length + " queued"
      : baseActivity;
  useEffect(() => {
    onWorkingChange(activity);
  }, [activity, onWorkingChange]);
  useEffect(() => () => onWorkingChange(null), [onWorkingChange]);

  const renderTurn = useCallback(
    ({ item }: { item: Turn }) => (
      <TurnRow item={item} palette={palette} rating={feedback[item.id]}
        onFeedback={api && serverIdRef.current ? (turn, rating) => {
          setFeedback((cur) => ({ ...cur, [turn.id]: rating }));
          void api.sendFeedback(serverIdRef.current as string, turn.id, rating).catch(() => {
            setFeedback((cur) => ({ ...cur, [turn.id]: 0 }));
          });
        } : undefined} />
    ),
    [api, feedback, palette]
  );

  const needsDownload =
    (localPhase.phase === "needs-consent" || localPhase.phase === "paused") && !consentDismissed;
  const phaseNote = needsDownload || error ? null : describePhase(localPhase);
  const lastTurn = turns[turns.length - 1];
  const firstUser = turns.find((turn) => turn.role === "user");
  const title =
    routeTitle?.trim() ||
    (firstUser
      ? firstUser.text.length > 42
        ? firstUser.text.slice(0, 42).trimEnd() + "…"
        : firstUser.text
      : sessionId
        ? "Conversation"
        : "New conversation");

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
          onPress={onOpenProfile}
          accessibilityRole="button"
          accessibilityLabel={"Profile and status. " + (kind === "main" ? "Main chat. " : "Side chat. ") + title}
          style={withPressed(styles.headerCenter)}
        >
          <MascotHeader busy={activity !== null} status={workingStatus} hideAvatar={busy && streamText.length === 0} />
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

      <Text
        style={[typography.caption, styles.kindLabel, { color: palette.onSurfaceMuted }]}
        accessibilityLabel={kind === "main" ? "Main chat, pinned" : "Side chat"}
      >
        {kind === "main" ? "Main chat · pinned" : "Side chat"}
        {queue.length > 0 ? " · " + queue.length + " queued" : ""}
      </Text>

      {phaseNote ? (
        <View style={styles.noteWrap} accessibilityLiveRegion="polite">
          <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>{phaseNote}</Text>
          {localPhase.phase === "downloading" ? (
            <View style={styles.downloadRow}>
              <View style={styles.downloadBar}>
                <DownloadProgress
                  fraction={
                    localPhase.progress.totalBytes > 0
                      ? localPhase.progress.bytesWritten / localPhase.progress.totalBytes
                      : 0
                  }
                  label="Downloading blud on-device"
                />
              </View>
              <Pressable
                onPress={() => cancelLocalReply()}
                accessibilityRole="button"
                hitSlop={6}
                accessibilityLabel="Pause download"
                accessibilityHint="What has downloaded is kept and can resume"
                style={withPressed(styles.textAction)}
              >
                <Text style={[typography.label, { color: palette.accent }]}>Pause</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}

      {needsDownload ? (
        <View style={styles.cardWrap}>
        <View
          style={[styles.card, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}
        >
          <Text style={[typography.title, { color: palette.onSurface }]}>
            {partialBytes !== null ? "Resume the download?" : "Download blud on-device?"}
          </Text>
          <Text style={[typography.caption, styles.cardBody, { color: palette.onSurfaceMuted }]}>
            Replies run on this phone. That needs a one-time download of about{" "}
            {gb(LOCAL_MODEL.expectedBytes)} GB. It may use mobile data on a metered connection —
            Wi-Fi is recommended — and needs the storage to spare. You can delete it later in
            Settings. Your messages stay on this phone either way.
            {partialBytes !== null
              ? " " + gb(partialBytes) + " GB is already on this phone and will not be downloaded again."
              : ""}
            {pendingRef.current ? " Your message above will be answered as soon as it is ready." : ""}
          </Text>
          {partialBytes !== null ? (
            <DownloadProgress
              fraction={partialBytes / LOCAL_MODEL.expectedBytes}
              label="Download kept on this phone"
            />
          ) : null}
          <View style={styles.cardActions}>
            <Pressable
              onPress={() => void downloadModel()}
              accessibilityRole="button"
              accessibilityLabel={
                partialBytes !== null
                  ? "Resume download (" + gb(partialBytes) + " of " + gb(LOCAL_MODEL.expectedBytes) + " GB)"
                  : "Download blud on-device"
              }
              style={withPressed([styles.primaryAction, { backgroundColor: palette.accent }])}
            >
              <Text style={[typography.label, { color: palette.accentContrast }]}>
                {partialBytes !== null
                  ? "Resume download (" + gb(partialBytes) + " of " + gb(LOCAL_MODEL.expectedBytes) + " GB)"
                  : "Download"}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setConsentDismissed(true)}
              accessibilityRole="button"
              hitSlop={6}
              accessibilityLabel="Not now"
              style={withPressed(styles.textAction)}
            >
              <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>Not now</Text>
            </Pressable>
          </View>
        </View>
        </View>
      ) : null}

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
        keyboardDismissMode="interactive"
        initialNumToRender={12}
        maxToRenderPerBatch={8}
        windowSize={7}
        ListEmptyComponent={
          loading ? (
            <View style={styles.loadingRow} accessibilityLiveRegion="polite">
              <ActivityIndicator color={palette.onSurfaceMuted} />
              <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                Loading conversation…
              </Text>
            </View>
          ) : (
            <Text style={[typography.body, styles.emptyText, { color: palette.onSurfaceMuted }]}>
              {draft ? "Sending your first message…" : "Say hello — replies run on this phone."}
            </Text>
          )
        }
        ListFooterComponent={
          busy ? (
            streamText.length > 0 ? (
              <View
                style={[styles.bubble, styles.assistantBubble, { backgroundColor: palette.bubbleAssistant }]}
              >
                <MarkdownText text={streamText} palette={palette} />
                <Text
                  accessibilityElementsHidden
                  importantForAccessibility="no"
                  style={{ color: palette.accent, lineHeight: 18 }}
                >
                  {"▌"}
                </Text>
              </View>
            ) : (
              <View
                style={[styles.bubble, styles.waiting, { backgroundColor: palette.bubbleAssistant }]}
              >
                <MascotBlink size={30} />
              </View>
            )
          ) : lastTurn && !error ? (
            <Pressable
              onPress={regenerate}
              accessibilityRole="button"
              hitSlop={6}
              accessibilityLabel={lastTurn.role === "assistant" ? "Regenerate reply" : "Try again"}
              style={withPressed(styles.regenerate)}
            >
              <Icon name="refresh" size={15} color={palette.onSurfaceMuted} />
              <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>
                {lastTurn.role === "assistant" ? "Regenerate" : "Try again"}
              </Text>
            </Pressable>
          ) : undefined
        }
      />

      {stopped ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[typography.caption, styles.note, { color: palette.onSurfaceMuted }]}
        >
          Stopped. What arrived is kept above.
        </Text>
      ) : null}

      {error ? (
        <View style={styles.cardWrap}>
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
                style={withPressed(styles.textAction)}
              >
                <Text style={[typography.label, { color: palette.accent }]}>Open Settings</Text>
              </Pressable>
            ) : (
              <Pressable
                onPress={() => {
                  setError(null);
                  regenerate();
                }}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Try again"
                style={withPressed(styles.textAction)}
              >
                <Text style={[typography.label, { color: palette.accent }]}>Try again</Text>
              </Pressable>
            )}
            <Pressable
              onPress={() => setError(null)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Dismiss"
              style={withPressed(styles.textAction)}
            >
              <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>Dismiss</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <View style={[styles.footer, { paddingBottom: bottomPad }]}>
        {busy ? (
          <View style={styles.queueToggle}>
            <Segmented
              label="Send while responding as"
              options={[
                { id: "task", label: "Queue next" },
                { id: "steer", label: "Steer" }
              ]}
              value={queueKind}
              onChange={setQueueKind}
              compact
            />
          </View>
        ) : null}
        {queue.length > 0 ? (
          <View style={styles.queueChips} accessibilityLiveRegion="polite">
            {queue.map((chip) => (
              <View
                key={chip.localId}
                style={[
                  styles.queueChip,
                  { backgroundColor: palette.surfaceInset, borderColor: palette.border }
                ]}
              >
                <Icon
                  name={chip.kind === "steer" ? "sparkle" : "queue"}
                  size={14}
                  color={palette.onSurfaceMuted}
                />
                <Pressable
                  onPress={() => {
                    if (!busy) void processQueue();
                  }}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel={
                    (chip.kind === "steer" ? "Steering: " : "Queued: ") +
                    chip.text +
                    (busy ? "" : ". Tap to run now")
                  }
                  style={withPressed(styles.queueChipText)}
                >
                  <Text numberOfLines={1} style={[typography.label, { color: palette.onSurface }]}>
                    {chip.kind === "steer" ? "Steer · " : "Queued · "}
                    {chip.text}
                    {chip.pendingServer
                      ? " · queueing…"
                      : chip.localOnly
                        ? " · on this phone"
                        : ""}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => void cancelChip(chip)}
                  disabled={chip.pendingServer}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={"Cancel queued message: " + chip.text}
                  accessibilityState={{ disabled: chip.pendingServer }}
                  style={withPressed(styles.queueChipCancel, chip.pendingServer)}
                >
                  <Icon name="close" size={14} color={palette.onSurfaceMuted} />
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}
        {queueError ? (
          <Text
            accessibilityLiveRegion="polite"
            style={[typography.caption, styles.queueError, { color: palette.danger }]}
          >
            {queueError}
          </Text>
        ) : null}
        <Composer
          value={input}
          onChangeText={updateInput}
          onSend={submit}
          placeholder={
            busy
              ? queueKind === "steer"
                ? "Steer this reply…"
                : "Queue a follow-up…"
              : "Message"
          }
          busy={busy}
          onStop={() => {
            stopReasonRef.current = "user";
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
  headerCenter: { flex: 1, alignItems: "center" },
  list: {
    paddingHorizontal: layout.gutter,
    paddingVertical: spacing.md,
    gap: spacing.sm,
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center"
  },
  bubble: { maxWidth: "92%", paddingHorizontal: 12, paddingVertical: 8, borderRadius: 18 },
  assistantBubble: { alignSelf: "flex-start" },
  userBubble: { alignSelf: "flex-end" },
  waiting: { alignSelf: "flex-start", paddingHorizontal: 8, paddingVertical: 3, borderRadius: radii.pill },
  regenerate: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 36,
    alignSelf: "flex-start",
    paddingHorizontal: spacing.sm,
    marginLeft: -spacing.sm
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    paddingVertical: spacing.lg
  },
  emptyText: { textAlign: "center", paddingVertical: spacing.lg },
  noteWrap: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingBottom: spacing.sm,
    gap: spacing.sm
  },
  note: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingBottom: spacing.sm
  },
  downloadRow: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  downloadBar: { flex: 1 },
  cardWrap: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter
  },
  card: {
    marginBottom: spacing.sm,
    padding: spacing.md,
    borderWidth: 1,
    borderRadius: radii.md,
    gap: spacing.sm
  },
  inlineError: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: spacing.xs,
    paddingVertical: spacing.xs
  },
  inlineErrorText: { flexShrink: 1 },
  cardBody: { lineHeight: 18 },
  cardActions: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: spacing.sm },
  primaryAction: {
    minHeight: 48,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.xl
  },
  textAction: {
    minHeight: 36,
    justifyContent: "center",
    paddingHorizontal: spacing.sm
  },
  kindLabel: { textAlign: "center", paddingBottom: spacing.xs },
  queueToggle: { alignSelf: "flex-start", paddingBottom: spacing.xs },
  queueChips: { flexDirection: "row", flexWrap: "wrap", gap: spacing.xs, paddingBottom: spacing.xs },
  queueChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    maxWidth: "100%",
    minHeight: 30,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingLeft: spacing.md,
    paddingRight: spacing.xs
  },
  queueChipText: { flexShrink: 1, justifyContent: "center", minHeight: 30 },
  queueChipCancel: {
    width: 26,
    height: 26,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  queueError: { paddingBottom: spacing.sm },
  footer: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.sm
  },
  markdown: { gap: 8 },
  h1: { fontSize: 20, lineHeight: 26 },
  codeBlock: { borderRadius: radii.sm },
  codeContent: { padding: spacing.md },
  codeText: { fontFamily: MONO, fontSize: 13, lineHeight: 18 },
  table: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radii.sm, overflow: "hidden" },
  tableRow: { flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth },
  tableCell: {
    flex: 1,
    fontSize: 14,
    lineHeight: 19,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRightWidth: StyleSheet.hairlineWidth
  },
  quote: {
    borderLeftWidth: 3,
    paddingLeft: spacing.md
  },
  rule: { height: StyleSheet.hairlineWidth, marginVertical: spacing.xs }
});
