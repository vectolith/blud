/**
 * blud's computer, under the hood: the workspace terminal that lives
 * in the profile sheet's Computer segment. There is no Code tab or
 * IDE — blud uses its computer (terminal, files, browser) behind the
 * scenes from chat and what it builds lands in the Library. This
 * panel is only for looking under the hood yourself.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useCallback, useEffect, useRef, useState, type ComponentRef } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";

import type { RuntimeApi, TerminalEvent, TerminalHandle } from "../lib/api";
import { describeError, formatError, isAbort } from "../lib/errors";
import { useTheme } from "../theme/theme";
import { radii, spacing, typography } from "../theme/tokens";
import { Icon } from "./Icon";
import { withPressed } from "./pressable";

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

type TermLineKind = "cmd" | "out" | "err" | "meta";
interface TermLine {
  id: number;
  kind: TermLineKind;
  text: string;
}

const TERM_MAX_CHARS = 262_144;
const TERM_MAX_LINES = 400;

function stripAnsi(text: string): string {
  // Same scrub as the web terminal: CSI and OSC escape sequences out.
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
}

/** Same cwd resolution as the web terminal's client-side `cd`. */
function resolveTermCwd(base: string, target: string): string {
  if (!target || target === "~") return "";
  const raw = target.startsWith("/")
    ? target.slice(1)
    : target.startsWith("~/")
      ? target.slice(2)
      : base
        ? base + "/" + target
        : target;
  const segs: string[] = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") segs.pop();
    else segs.push(seg);
  }
  return segs.join("/");
}

function formatDuration(ms: number): string {
  if (ms < 1000) return ms + "ms";
  return Math.round(ms / 100) / 10 + "s";
}

/**
 * The workspace terminal: same endpoint and NDJSON stream as the
 * web console, same client-side cwd (a bare `cd` is resolved
 * and validated against the tree, `clear` clears locally, everything
 * else runs on the server). Stop aborts the request, which kills the
 * server process group. The sandbox line only ever says what the
 * server's meta event reported — never a guess.
 */
export function TerminalPanel({ api }: { api: RuntimeApi }) {
  const { palette } = useTheme();
  const [lines, setLines] = useState<TermLine[]>([]);
  const [input, setInput] = useState("");
  const [cwd, setCwd] = useState("");
  const [running, setRunning] = useState(false);
  const [hasRun, setHasRun] = useState(false);
  const [sandbox, setSandbox] = useState<{ jailed: boolean; network: boolean } | null>(null);
  const [denied, setDenied] = useState<string | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState(-1);
  const handleRef = useRef<TerminalHandle | null>(null);
  const activeRunRef = useRef<object | null>(null);
  const lineIdRef = useRef(0);
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const followRef = useRef(true);

  const print = useCallback((text: string, kind: TermLineKind) => {
    let clean = stripAnsi(text);
    if (clean.length > 65_536) clean = clean.slice(0, 65_536) + "\n… output truncated\n";
    if (!clean) return;
    lineIdRef.current += 1;
    const line: TermLine = { id: lineIdRef.current, kind, text: clean };
    setLines((previous) => {
      const next = [...previous, line];
      let total = 0;
      for (const entry of next) total += entry.text.length;
      while ((total > TERM_MAX_CHARS || next.length > TERM_MAX_LINES) && next.length > 1) {
        total -= next[0].text.length;
        next.shift();
      }
      return next;
    });
  }, []);

  // A different runtime/session is a different workspace: stop any
  // running command (the abort kills it server-side) and start clean
  // rather than showing the previous account's output or cwd.
  useEffect(() => {
    return () => {
      activeRunRef.current = null;
      handleRef.current?.abort();
      handleRef.current = null;
    };
  }, [api]);
  useEffect(() => {
    setLines([]);
    setCwd("");
    setSandbox(null);
    setDenied(null);
    setHasRun(false);
    setHistory([]);
    setHistIdx(-1);
    setRunning(false);
  }, [api]);

  const run = useCallback(async () => {
    const command = input.trim();
    if (!command || running) return;
    setInput("");
    setHasRun(true);
    const nextHistory = [...history, command];
    setHistory(nextHistory);
    setHistIdx(nextHistory.length);
    print("$ " + command + "\n", "cmd");
    followRef.current = true;

    // Web semantics: bare `cd` and `clear` never reach the server.
    const cd = /^cd(?:\s+(.+))?$/.exec(command);
    if (cd) {
      const target = resolveTermCwd(cwd, (cd[1] ?? "").trim().replace(/^["']|["']$/g, ""));
      try {
        await api.workspaceTree(target);
        setCwd(target);
      } catch {
        print("cd: no such directory: " + (target || "~") + "\n", "err");
      }
      return;
    }
    if (command === "clear") {
      setLines([]);
      return;
    }

    setRunning(true);
    const token = {};
    activeRunRef.current = token;
    const onEvent = (event: TerminalEvent) => {
      if (activeRunRef.current !== token) return;
      if (event.type === "meta") {
        setSandbox({ jailed: event.jailed, network: event.network });
        setDenied(null);
        if (event.cwd !== cwd) setCwd(event.cwd);
      } else if (event.type === "stdout") {
        print(event.data, "out");
      } else if (event.type === "stderr") {
        print(event.data, "err");
      } else if (event.type === "exit") {
        if (event.cwd !== cwd) setCwd(event.cwd);
        const parts: string[] = [];
        if (event.timedOut) parts.push("timed out");
        if (event.signal) parts.push("killed by " + event.signal);
        else parts.push("exit " + (event.code ?? "?"));
        if (event.truncated) parts.push("output truncated");
        parts.push(formatDuration(event.durationMs));
        print("[" + parts.join(" · ") + "]\n", "meta");
      }
    };
    const handle = api.terminal(command, cwd, onEvent);
    handleRef.current = handle;
    try {
      await handle.promise;
    } catch (caught) {
      // Superseded by an account/runtime switch: stay silent rather
      // than printing the old workspace's ending into the new one.
      if (activeRunRef.current !== token) return;
      if (isAbort(caught)) {
        print("[stopped]\n", "meta");
      } else {
        const described = describeError(caught);
        // The server's terminal refusals are written for the user
        // (owner-only 403, jail-unavailable 503, busy 429) — show its
        // words, not the generic status copy formatError would use.
        const message =
          described.status !== undefined && described.message && described.message.length <= 240
            ? described.message
            : formatError(described);
        if (described.status === 403) setDenied(message);
        print(message + "\n", "err");
      }
    } finally {
      if (handleRef.current === handle) handleRef.current = null;
      if (activeRunRef.current === token) {
        activeRunRef.current = null;
        setRunning(false);
      }
    }
  }, [api, cwd, history, input, print, running]);

  const stepHistory = useCallback(
    (delta: number) => {
      if (history.length === 0) return;
      const next = Math.min(history.length, Math.max(0, histIdx + delta));
      setHistIdx(next);
      setInput(history[next] ?? "");
    },
    [histIdx, history]
  );

  const sandboxCopy = sandbox
    ? sandbox.jailed
      ? "Sandboxed · network " + (sandbox.network ? "on" : "off")
      : "Not sandboxed on this server (owner-only) · network on"
    : null;

  return (
    <View style={styles.termWrap}>
      <Text style={[typography.caption, styles.note, { color: palette.onSurfaceMuted }]}>
        {sandboxCopy ??
          "Commands run in your workspace on the server."}
      </Text>
      {denied ? (
        <View
          accessibilityLiveRegion="polite"
          style={[
            styles.termDenied,
            { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
          ]}
        >
          <Icon name="shield" size={18} color={palette.danger} />
          <Text style={[typography.body, styles.flexText, { color: palette.onSurface }]}>
            {denied}
          </Text>
        </View>
      ) : null}
      <View style={styles.termWell}>
        <ScrollView
          ref={scrollRef}
          style={styles.termScroll}
          contentContainerStyle={styles.termContent}
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          onScroll={(event) => {
            const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
            followRef.current =
              contentSize.height - contentOffset.y - layoutMeasurement.height < 120;
          }}
          scrollEventThrottle={64}
          onContentSizeChange={() => {
            if (followRef.current) scrollRef.current?.scrollToEnd({ animated: false });
          }}
        >
          {lines.length === 0 ? (
            <Text selectable style={styles.termTextMeta}>
              {hasRun
                ? ""
                : "Workspace terminal. Commands run in your workspace; try ls, npm test, or git status.\n"}
            </Text>
          ) : (
            <Text selectable style={styles.termText}>
              {lines.map((line) => (
                <Text
                  key={line.id}
                  style={
                    line.kind === "cmd"
                      ? styles.termTextCmd
                      : line.kind === "err"
                        ? styles.termTextErr
                        : line.kind === "meta"
                          ? styles.termTextMeta
                          : undefined
                  }
                >
                  {line.text}
                </Text>
              ))}
            </Text>
          )}
        </ScrollView>
        <View style={styles.termBar}>
          <Text numberOfLines={1} style={styles.termCwd}>
            {"~/" + (cwd ? cwd + "/" : "")}
          </Text>
          <Text style={styles.termPrompt}>$</Text>
          <TextInput
            value={input}
            onChangeText={setInput}
            onSubmitEditing={() => void run()}
            placeholder="Run a command…"
            placeholderTextColor="#7d8ea3"
            selectionColor="#8ECBFF"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="send"
            accessibilityLabel="Terminal command"
            style={styles.termInput}
          />
          {running ? (
            <Pressable
              onPress={() => handleRef.current?.abort()}
              accessibilityRole="button"
              accessibilityLabel="Stop command"
              style={withPressed(styles.termStopButton)}
            >
              <Icon name="stop" size={16} color="#FFFFFF" />
              <Text style={styles.termButtonText}>Stop</Text>
            </Pressable>
          ) : (
            <Pressable
              onPress={() => void run()}
              disabled={!input.trim()}
              accessibilityRole="button"
              accessibilityLabel="Run command"
              accessibilityState={{ disabled: !input.trim() }}
              style={withPressed(styles.termRunButton, !input.trim())}
            >
              <Icon name="send" size={16} color="#FFFFFF" />
              <Text style={styles.termButtonText}>Run</Text>
            </Pressable>
          )}
        </View>
      </View>
      <View style={styles.termControls}>
        <Pressable
          onPress={() => stepHistory(-1)}
          disabled={history.length === 0 || histIdx <= 0}
          accessibilityRole="button"
          accessibilityLabel="Previous command"
          accessibilityState={{ disabled: history.length === 0 || histIdx <= 0 }}
          style={withPressed(styles.termControlButton, history.length === 0 || histIdx <= 0)}
        >
          <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>↑ Prev</Text>
        </Pressable>
        <Pressable
          onPress={() => stepHistory(1)}
          disabled={histIdx >= history.length}
          accessibilityRole="button"
          accessibilityLabel="Next command"
          accessibilityState={{ disabled: histIdx >= history.length }}
          style={withPressed(styles.termControlButton, histIdx >= history.length)}
        >
          <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>↓ Next</Text>
        </Pressable>
        <Pressable
          onPress={() => setLines([])}
          disabled={lines.length === 0}
          accessibilityRole="button"
          accessibilityLabel="Clear terminal"
          accessibilityState={{ disabled: lines.length === 0 }}
          style={withPressed(styles.termControlButton, lines.length === 0)}
        >
          <Icon name="trash" size={15} color={palette.onSurfaceMuted} />
          <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>Clear</Text>
        </Pressable>
        {running ? (
          <View style={styles.termRunning}>
            <ActivityIndicator size="small" color={palette.onSurfaceMuted} />
            <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
              Running — Stop kills it on the server.
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  note: { paddingVertical: 2 },
  flexText: { flex: 1, gap: 2 },
  termWrap: { gap: spacing.sm },
  termDenied: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.lg,
    padding: spacing.md
  },
  // The terminal well is dark in both themes, like the web terminal.
  termWell: { backgroundColor: "#14161A", borderRadius: radii.lg, overflow: "hidden" },
  termScroll: { height: 340 },
  termContent: { padding: spacing.md },
  termText: { fontFamily: MONO, fontSize: 12.5, lineHeight: 19, color: "#E6F0F8" },
  termTextCmd: { color: "#8ECBFF", fontWeight: "700" },
  termTextErr: { color: "#FF9D97" },
  termTextMeta: {
    fontFamily: MONO,
    fontSize: 12.5,
    lineHeight: 19,
    color: "#9FB3C8"
  },
  termBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    padding: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: "#2A2E36"
  },
  termCwd: {
    fontFamily: MONO,
    fontSize: 12.5,
    color: "#8ECBFF",
    maxWidth: "34%"
  },
  termPrompt: { fontFamily: MONO, fontSize: 14, fontWeight: "700", color: "#5FD68B" },
  termInput: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    fontFamily: MONO,
    fontSize: 14,
    color: "#E6F0F8",
    paddingHorizontal: spacing.sm
  },
  termRunButton: {
    minHeight: 44,
    borderRadius: radii.pill,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: spacing.lg,
    backgroundColor: "#1E7B45"
  },
  termStopButton: {
    minHeight: 44,
    borderRadius: radii.pill,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: spacing.lg,
    backgroundColor: "#B3261E"
  },
  termButtonText: { fontSize: 14, fontWeight: "600", color: "#FFFFFF" },
  termControls: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: spacing.sm },
  termControlButton: {
    minHeight: 40,
    borderRadius: radii.pill,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: spacing.md
  },
  termRunning: { flexDirection: "row", alignItems: "center", gap: spacing.sm }
});
