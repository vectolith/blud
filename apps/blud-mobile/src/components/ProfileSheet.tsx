/**
 * The profile/status sheet behind the header mascot: big mascot with an
 * edit pencil (it opens the Soul editor — the real way to change how
 * blud acts), live status, and segmented panels.
 *
 * Activity, Memory and Soul are backed by the runtime (usage, jobs,
 * recent chats, memories/projects, persona + custom instructions).
 * Computer holds the workspace terminal: blud's computer works
 * behind the scenes from chat, so there is no Code tab — the
 * terminal is here only for looking under the hood. Approvals and
 * Browser have no live backing in blud today, so those panels say
 * exactly that instead of pretending.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useRuntimeApi, type JobEntry, type MemoryEntry, type UsageEntry } from "../lib/api";
import { loadChats } from "../lib/chats";
import { describeError, formatError } from "../lib/errors";
import { useRuntime } from "../lib/runtime";
import { elapsedLabel, useNow, type ConnectionState, type WorkingState } from "../lib/status";
import { relativeTime } from "../lib/time";
import { useTheme } from "../theme/theme";
import { layout, radii, shadows, spacing, typography } from "../theme/tokens";
import { Icon } from "./Icon";
import { MascotAvatar } from "./Mascot";
import { TerminalPanel } from "./TerminalPanel";
import { withPressed } from "./pressable";
import type { TabId } from "./TabBar";

type Segment = "activity" | "approvals" | "browser" | "computer" | "memory" | "soul";

const SEGMENTS: { id: Segment; label: string }[] = [
  { id: "activity", label: "Activity" },
  { id: "approvals", label: "Approvals" },
  { id: "browser", label: "Browser" },
  { id: "computer", label: "Computer" },
  { id: "memory", label: "Memory" },
  { id: "soul", label: "Soul" }
];

export interface ProfileSheetProps {
  open: boolean;
  working: WorkingState | null;
  connection: ConnectionState;
  onClose: () => void;
  onOpenTab: (tab: TabId) => void;
  onOpenChat: (sessionId: string) => void;
  onOpenSettings: () => void;
}

interface PanelData {
  usage: UsageEntry | null;
  jobs: JobEntry[] | null;
  memories: MemoryEntry[] | null;
  projectCount: number | null;
  recentChats: { id: string; title: string; updatedAt: string }[] | null;
  github: string | null;
  failed: boolean;
}

const EMPTY: PanelData = {
  usage: null,
  jobs: null,
  memories: null,
  projectCount: null,
  recentChats: null,
  github: null,
  failed: false
};

export function ProfileSheet({
  open,
  working,
  connection,
  onClose,
  onOpenTab,
  onOpenChat,
  onOpenSettings
}: ProfileSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { client, session } = useRuntime();
  const api = useRuntimeApi();
  const email = session?.email ?? "";
  const now = useNow(open && working !== null);

  const progress = useRef(new Animated.Value(0)).current;
  const [mounted, setMounted] = useState(false);
  const [segment, setSegment] = useState<Segment>("activity");
  const [data, setData] = useState<PanelData>(EMPTY);
  const [loading, setLoading] = useState(false);

  // Soul editor state.
  const [persona, setPersona] = useState("");
  const [instructions, setInstructions] = useState("");
  const [soulLoaded, setSoulLoaded] = useState(false);
  const [soulError, setSoulError] = useState<string | null>(null);
  const [soulSaving, setSoulSaving] = useState(false);
  const [soulSaved, setSoulSaved] = useState(false);

  useEffect(() => {
    if (open) setMounted(true);
    let cancelled = false;
    void AccessibilityInfo.isReduceMotionEnabled()
      .catch(() => false)
      .then((reduce) => {
        if (cancelled) return;
        if (reduce) {
          progress.setValue(open ? 1 : 0);
          if (!open) setMounted(false);
          return;
        }
        Animated.timing(progress, {
          toValue: open ? 1 : 0,
          duration: open ? 260 : 210,
          useNativeDriver: true
        }).start(({ finished }) => {
          if (finished && !open) setMounted(false);
        });
      });
    return () => {
      cancelled = true;
    };
  }, [open, progress]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    const settle = <T,>(promise: Promise<T> | undefined): Promise<T | null> =>
      promise ? promise.catch(() => null) : Promise.resolve(null);
    void (async () => {
      const [usage, jobs, memories, projects, chats, connections, settings] = await Promise.all([
        settle(api?.usage()),
        settle(api?.jobs()),
        settle(api?.memories()),
        settle(api?.projects()),
        loadChats(client, email).catch(() => null),
        settle(client?.listConnections()),
        settle(api?.accountSettings())
      ]);
      if (cancelled) return;
      const github = connections?.providers.find((provider) => provider.provider === "github");
      setData({
        usage,
        jobs,
        memories,
        projectCount: projects ? projects.length : null,
        recentChats: chats ? chats.chats.slice(0, 5) : null,
        github: github
          ? github.connected
            ? github.stale || github.needsReconnect
              ? "GitHub needs reconnecting"
              : "GitHub connected" + (github.login ? " as " + github.login : "")
            : "GitHub not connected"
          : null,
        failed: !api
      });
      if (settings) {
        setPersona(settings.persona ?? "");
        setInstructions(settings.customInstructions);
        setSoulLoaded(true);
        setSoulError(null);
      } else if (api) {
        setSoulError("Couldn't load your persona and instructions.");
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [api, client, email, open]);

  const saveSoul = useCallback(async () => {
    if (!api || soulSaving) return;
    setSoulSaving(true);
    setSoulSaved(false);
    setSoulError(null);
    try {
      const saved = await api.saveAccountSettings({
        persona: persona.trim() ? persona.trim() : null,
        customInstructions: instructions
      });
      setPersona(saved.persona ?? "");
      setInstructions(saved.customInstructions);
      setSoulSaved(true);
    } catch (caught) {
      setSoulError(formatError(describeError(caught)));
    } finally {
      setSoulSaving(false);
    }
  }, [api, instructions, persona, soulSaving]);

  if (!mounted) return null;

  const statusText = working
    ? "Working · " + working.activity + " · " + elapsedLabel(working.startedAt, now)
    : connection === "connected"
      ? "Connected"
      : connection === "checking"
        ? "Connecting…"
        : "On-device only";

  const stat = (label: string, value: string) => (
    <View
      key={label}
      style={[styles.stat, { backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
    >
      <Text style={[typography.title, { color: palette.onSurface }]}>{value}</Text>
      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>{label}</Text>
    </View>
  );

  const unavailable = (what: string) => (
    <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
      {api
        ? "Couldn't load " + what + " just now. Pull this sheet down and reopen it to retry."
        : "No runtime is configured, so " + what + " can't load. Chats on this phone still work; add a runtime in Settings."}
    </Text>
  );

  return (
    <View style={styles.overlay} pointerEvents={open ? "auto" : "none"}>
      <Animated.View style={[styles.scrim, { backgroundColor: palette.scrim, opacity: progress }]}>
        <Pressable
          style={styles.scrimPress}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close profile"
        />
      </Animated.View>
      <Animated.View
        accessibilityViewIsModal
        style={[
          styles.sheet,
          shadows.sheet,
          {
            backgroundColor: palette.surface,
            borderColor: palette.border,
            transform: [
              {
                translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [640, 0] })
              }
            ]
          }
        ]}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          style={styles.sheetInner}
        >
          <View style={[styles.grabber, { backgroundColor: palette.border }]} />
          <View style={styles.hero}>
            <View>
              <MascotAvatar size={96} />
              <Pressable
                onPress={() => setSegment("soul")}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Edit how blud acts"
                accessibilityHint="Opens the Soul editor"
                style={withPressed([
                  styles.pencil,
                  shadows.card,
                  { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                ])}
              >
                <Icon name="pencil" size={15} color={palette.onSurface} />
              </Pressable>
            </View>
            <Text style={[typography.wordmark, styles.name, { color: palette.onSurface }]}>
              blud
            </Text>
            {email ? (
              <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>{email}</Text>
            ) : null}
            <View
              accessibilityLiveRegion="polite"
              style={[
                styles.statusPill,
                { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
              ]}
            >
              <View
                style={[
                  styles.liveDot,
                  {
                    backgroundColor:
                      working || connection === "connected"
                        ? palette.live
                        : palette.onSurfaceMuted
                  }
                ]}
              />
              <Text style={[typography.label, { color: palette.onSurface }]}>{statusText}</Text>
            </View>
          </View>

          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.segments}
            style={[styles.segmentBar, { backgroundColor: palette.surfaceInset }]}
          >
            {SEGMENTS.map((item) => {
              const selected = item.id === segment;
              return (
                <Pressable
                  key={item.id}
                  onPress={() => setSegment(item.id)}
                  accessibilityRole="tab"
                  accessibilityLabel={item.label}
                  accessibilityState={{ selected }}
                  style={withPressed([
                    styles.segment,
                    selected
                      ? [shadows.card, { backgroundColor: palette.surfaceRaised }]
                      : null
                  ])}
                >
                  <Text
                    style={[
                      typography.label,
                      { color: selected ? palette.onSurface : palette.onSurfaceMuted }
                    ]}
                  >
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          <ScrollView
            style={styles.body}
            contentContainerStyle={[
              styles.bodyContent,
              { paddingBottom: Math.max(insets.bottom, spacing.lg) }
            ]}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
          >
            {loading && segment !== "approvals" && segment !== "browser" && segment !== "computer" ? (
              <View style={styles.loadingRow} accessibilityLiveRegion="polite">
                <ActivityIndicator color={palette.onSurfaceMuted} />
                <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>Loading…</Text>
              </View>
            ) : null}

            {segment === "activity" ? (
              <View style={styles.panel}>
                {working ? (
                  <View
                    style={[
                      styles.card,
                      { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                    ]}
                  >
                    <Text style={[typography.row, { color: palette.onSurface }]}>
                      Working now · {working.activity}
                    </Text>
                    <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                      Running for {elapsedLabel(working.startedAt, now)} on this phone.
                    </Text>
                  </View>
                ) : null}
                {data.usage ? (
                  <View style={styles.stats}>
                    {stat("Server chats", String(data.usage.sessions))}
                    {stat("Messages", String(data.usage.messages))}
                    {stat("Uploads", String(data.usage.uploads))}
                  </View>
                ) : !loading ? (
                  unavailable("your activity")
                ) : null}
                <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
                  SCHEDULED
                </Text>
                {data.jobs === null ? (
                  !loading ? unavailable("scheduled jobs") : null
                ) : data.jobs.length === 0 ? (
                  <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                    Nothing scheduled. Jobs you create with blud on the web show up here with
                    their last run.
                  </Text>
                ) : (
                  data.jobs.map((job) => (
                    <View
                      key={job.id}
                      style={[
                        styles.card,
                        { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                      ]}
                    >
                      <Text numberOfLines={1} style={[typography.row, { color: palette.onSurface }]}>
                        {job.name}
                      </Text>
                      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                        {job.expression}
                        {job.enabled ? "" : " · paused"}
                        {job.lastRunAt ? " · last ran " + relativeTime(job.lastRunAt) : " · not run yet"}
                        {job.lastError ? " · last run failed" : ""}
                      </Text>
                    </View>
                  ))
                )}
                <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
                  RECENT CHATS
                </Text>
                {data.recentChats === null || data.recentChats.length === 0 ? (
                  <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                    No chats yet.
                  </Text>
                ) : (
                  data.recentChats.map((chat) => (
                    <Pressable
                      key={chat.id}
                      onPress={() => onOpenChat(chat.id)}
                      accessibilityRole="button"
                      accessibilityLabel={"Open chat: " + chat.title}
                      style={withPressed(styles.listRow)}
                    >
                      <Icon name="chat" size={17} color={palette.onSurfaceMuted} />
                      <Text
                        numberOfLines={1}
                        style={[typography.row, styles.listTitle, { color: palette.onSurface }]}
                      >
                        {chat.title}
                      </Text>
                      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                        {relativeTime(chat.updatedAt)}
                      </Text>
                    </Pressable>
                  ))
                )}
              </View>
            ) : null}

            {segment === "approvals" ? (
              <View style={styles.panel}>
                <View style={styles.emptyIcon}>
                  <Icon name="shield" size={30} color={palette.onSurfaceMuted} />
                </View>
                <Text style={[typography.title, styles.emptyTitle, { color: palette.onSurface }]}>
                  Nothing waiting on you
                </Text>
                <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                  blud has no approval queue: work you ask for in chat runs as asked, and the
                  account-changing actions (password, sharing, deleting your account) confirm
                  with you in Settings before they happen. If blud ever needs a yes from you
                  mid-task, it will ask in the chat itself.
                </Text>
                <Pressable
                  onPress={onOpenSettings}
                  accessibilityRole="button"
                  accessibilityLabel="Open settings"
                  style={withPressed([
                    styles.actionPill,
                    { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                  ])}
                >
                  <Text style={[typography.label, { color: palette.onSurface }]}>Open Settings</Text>
                </Pressable>
              </View>
            ) : null}

            {segment === "browser" ? (
              <View style={styles.panel}>
                <View style={styles.emptyIcon}>
                  <Icon name="globe" size={30} color={palette.onSurfaceMuted} />
                </View>
                <Text style={[typography.title, styles.emptyTitle, { color: palette.onSurface }]}>
                  No live browser session
                </Text>
                <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                  When you chat with blud on the web, it can browse pages for you on the server.
                  There's no browser session to watch or steer from this phone, and replies on
                  this phone run on-device without browsing — so nothing is shown here rather
                  than a pretend window.
                </Text>
                {data.github ? (
                  <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                    {data.github}. Manage connections in Settings.
                  </Text>
                ) : null}
                <Pressable
                  onPress={onOpenSettings}
                  accessibilityRole="button"
                  accessibilityLabel="Open settings"
                  style={withPressed([
                    styles.actionPill,
                    { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                  ])}
                >
                  <Text style={[typography.label, { color: palette.onSurface }]}>Open Settings</Text>
                </Pressable>
              </View>
            ) : null}

            {/* Computer stays mounted while the sheet is open (hidden
                off-segment) so terminal output, cwd and history — and
                a running command — survive peeking at another panel. */}
            <View style={segment === "computer" ? styles.panel : styles.hiddenPanel}>
              <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                blud has a computer on the server — a terminal, files and a browser — and uses
                it behind the scenes when you ask in chat on the web. Documents, apps and
                charts it builds land in your Library; you don't need to drive the computer
                yourself. This terminal is here only if you want to look under the hood.
              </Text>
              {api ? (
                <TerminalPanel api={api} />
              ) : (
                <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                  No runtime is configured, so blud's computer can't be reached from this
                  phone. Chats on this phone still work; add a runtime in Settings.
                </Text>
              )}
              <Pressable
                onPress={() => onOpenTab("library")}
                accessibilityRole="button"
                accessibilityLabel="Open the Library tab"
                style={withPressed([
                  styles.actionPill,
                  { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                ])}
              >
                <Text style={[typography.label, { color: palette.onSurface }]}>
                  Open Library tab
                </Text>
                <Icon name="chevron" size={15} color={palette.onSurfaceMuted} />
              </Pressable>
            </View>

            {segment === "memory" ? (
              <View style={styles.panel}>
                {data.memories ? (
                  <View style={styles.stats}>
                    {stat("Memories", String(data.memories.length))}
                    {stat("Projects", data.projectCount === null ? "—" : String(data.projectCount))}
                  </View>
                ) : !loading ? (
                  unavailable("memory")
                ) : null}
                {data.memories && data.memories.length > 0 ? (
                  data.memories.slice(0, 4).map((memory) => (
                    <View
                      key={memory.id}
                      style={[
                        styles.card,
                        { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                      ]}
                    >
                      <Text numberOfLines={3} style={[typography.body, { color: palette.onSurface }]}>
                        {memory.text}
                      </Text>
                      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                        {relativeTime(memory.updatedAt ?? memory.createdAt)}
                        {memory.tags.length > 0 ? " · " + memory.tags.join(", ") : ""}
                      </Text>
                    </View>
                  ))
                ) : data.memories ? (
                  <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                    Nothing remembered yet. Memories blud saves while you chat on the web appear
                    here, and you can edit or delete them in the Memory tab.
                  </Text>
                ) : null}
                <Pressable
                  onPress={() => onOpenTab("memory")}
                  accessibilityRole="button"
                  accessibilityLabel="Open the Memory tab"
                  style={withPressed([
                    styles.actionPill,
                    { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                  ])}
                >
                  <Text style={[typography.label, { color: palette.onSurface }]}>
                    Open Memory tab
                  </Text>
                  <Icon name="chevron" size={15} color={palette.onSurfaceMuted} />
                </Pressable>
              </View>
            ) : null}

            {segment === "soul" ? (
              <View style={styles.panel}>
                <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                  How blud presents itself and what it should always keep in mind. This shapes
                  chats with blud on the server (the web console); replies generated on this
                  phone don't use it yet.
                </Text>
                <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
                  PERSONA
                </Text>
                <TextInput
                  value={persona}
                  onChangeText={(next) => {
                    setPersona(next);
                    setSoulSaved(false);
                  }}
                  placeholder="e.g. Warm, direct, a little dry. Short answers unless I ask for depth."
                  placeholderTextColor={palette.onSurfaceMuted}
                  selectionColor={palette.accent}
                  multiline
                  editable={soulLoaded && !soulSaving}
                  accessibilityLabel="Persona"
                  style={[
                    typography.body,
                    styles.editor,
                    {
                      color: palette.onSurface,
                      backgroundColor: palette.surfaceInset,
                      borderColor: palette.border
                    }
                  ]}
                />
                <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
                  CUSTOM INSTRUCTIONS
                </Text>
                <TextInput
                  value={instructions}
                  onChangeText={(next) => {
                    setInstructions(next);
                    setSoulSaved(false);
                  }}
                  placeholder="Standing instructions blud should follow in every server chat."
                  placeholderTextColor={palette.onSurfaceMuted}
                  selectionColor={palette.accent}
                  multiline
                  editable={soulLoaded && !soulSaving}
                  accessibilityLabel="Custom instructions"
                  style={[
                    typography.body,
                    styles.editor,
                    styles.editorTall,
                    {
                      color: palette.onSurface,
                      backgroundColor: palette.surfaceInset,
                      borderColor: palette.border
                    }
                  ]}
                />
                {soulError ? (
                  <Text
                    accessibilityLiveRegion="polite"
                    style={[typography.body, styles.note, { color: palette.danger }]}
                  >
                    {soulError}
                  </Text>
                ) : null}
                <View style={styles.soulActions}>
                  <Pressable
                    onPress={() => void saveSoul()}
                    disabled={!api || !soulLoaded || soulSaving}
                    accessibilityRole="button"
                    accessibilityLabel="Save persona and instructions"
                    accessibilityState={{ disabled: !api || !soulLoaded || soulSaving }}
                    style={withPressed(
                      [styles.savePill, { backgroundColor: palette.accent }],
                      !api || !soulLoaded || soulSaving
                    )}
                  >
                    <Text style={[typography.label, { color: palette.accentContrast }]}>
                      {soulSaving ? "Saving…" : "Save"}
                    </Text>
                  </Pressable>
                  {soulSaved ? (
                    <Text
                      accessibilityLiveRegion="polite"
                      style={[typography.label, { color: palette.live }]}
                    >
                      Saved
                    </Text>
                  ) : null}
                </View>
              </View>
            ) : null}
          </ScrollView>
        </KeyboardAvoidingView>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 50 },
  scrim: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
  scrimPress: { flex: 1 },
  sheet: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    height: "92%",
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    overflow: "hidden"
  },
  sheetInner: { flex: 1 },
  grabber: {
    width: 40,
    height: 5,
    borderRadius: radii.pill,
    alignSelf: "center",
    marginTop: spacing.sm
  },
  hero: { alignItems: "center", paddingTop: spacing.md, paddingHorizontal: layout.gutter },
  pencil: {
    position: "absolute",
    right: -4,
    bottom: -4,
    width: 32,
    height: 32,
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center"
  },
  name: { marginTop: spacing.sm },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: 5,
    marginTop: spacing.sm
  },
  liveDot: { width: 8, height: 8, borderRadius: 4 },
  segmentBar: {
    alignSelf: "center",
    maxWidth: "100%",
    borderRadius: radii.pill,
    marginTop: spacing.lg,
    marginHorizontal: layout.gutter
  },
  segments: { flexDirection: "row", padding: 4, gap: 2 },
  segment: {
    minHeight: 36,
    justifyContent: "center",
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md
  },
  body: { flex: 1, marginTop: spacing.md },
  bodyContent: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter
  },
  panel: { gap: spacing.sm },
  hiddenPanel: { display: "none" },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingVertical: spacing.sm },
  stats: { flexDirection: "row", gap: spacing.sm },
  stat: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    padding: spacing.md,
    gap: 2
  },
  eyebrow: { letterSpacing: 1, marginTop: spacing.md, marginBottom: 2 },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    padding: spacing.md,
    gap: 3
  },
  listRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 44,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.md
  },
  listTitle: { flex: 1 },
  note: { paddingVertical: 2 },
  emptyIcon: { alignItems: "center", paddingTop: spacing.md },
  emptyTitle: { textAlign: "center" },
  actionPill: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    alignSelf: "flex-start",
    minHeight: 42,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    marginTop: spacing.sm
  },
  editor: {
    minHeight: 76,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    padding: spacing.md,
    textAlignVertical: "top"
  },
  editorTall: { minHeight: 120 },
  soulActions: { flexDirection: "row", alignItems: "center", gap: spacing.md, marginTop: spacing.sm },
  savePill: {
    minHeight: 44,
    minWidth: 104,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xl
  }
});
