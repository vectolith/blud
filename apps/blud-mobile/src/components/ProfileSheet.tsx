/**
 * The profile/status sheet behind the header mascot: big mascot with an
 * edit pencil (it opens the Soul editor — the real way to change how
 * blud acts), live status, and segmented panels.
 *
 * Activity, Approvals, Goals, Memory and Soul are backed by the
 * runtime (activity feed, approval queue + caution dial, goals CRUD,
 * memories/projects, personality settings). Computer holds the
 * workspace terminal: blud's computer works behind the scenes from
 * chat, so there is no Code tab — the terminal is here only for
 * looking under the hood. Browser has no live session to show, so
 * that panel says exactly that instead of pretending.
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
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  useRuntimeApi,
  type ActivityEntry,
  type ApprovalEntry,
  type Caution,
  type JobEntry,
  type MemoryEntry,
  type SessionKind,
  type UsageEntry
} from "../lib/api";
import { loadChats } from "../lib/chats";
import { describeError, formatError } from "../lib/errors";
import { useRuntime } from "../lib/runtime";
import { elapsedLabel, useNow, type ConnectionState, type WorkingState } from "../lib/status";
import { relativeTime } from "../lib/time";
import { useTheme } from "../theme/theme";
import { layout, radii, shadows, spacing, typography } from "../theme/tokens";
import { Segmented } from "./controls";
import { GoalsPanel } from "./GoalsPanel";
import { Icon } from "./Icon";
import { MascotAvatar, useAssistantIdentity } from "./Mascot";
import { CAUTION_OPTIONS, PersonalityEditor } from "./PersonalityEditor";
import { TerminalPanel } from "./TerminalPanel";
import { withPressed } from "./pressable";
import type { TabId } from "./TabBar";

type Segment = "activity" | "approvals" | "goals" | "browser" | "computer" | "memory" | "soul";

const SEGMENTS: { id: Segment; label: string }[] = [
  { id: "activity", label: "Activity" },
  { id: "approvals", label: "Approvals" },
  { id: "goals", label: "Goals" },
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
  onOpenChat: (sessionId: string, kind?: SessionKind, title?: string) => void;
  onOpenSettings: () => void;
}

interface PanelData {
  usage: UsageEntry | null;
  jobs: JobEntry[] | null;
  memories: MemoryEntry[] | null;
  projectCount: number | null;
  recentChats: { id: string; title: string; updatedAt: string; kind: SessionKind }[] | null;
  github: string | null;
  failed: boolean;
  activity: ActivityEntry[] | null;
  activityError: string | null;
  approvals: ApprovalEntry[] | null;
  approvalsError: string | null;
  caution: Caution | null;
}

const EMPTY: PanelData = {
  usage: null,
  jobs: null,
  memories: null,
  projectCount: null,
  recentChats: null,
  github: null,
  failed: false,
  activity: null,
  activityError: null,
  approvals: null,
  approvalsError: null,
  caution: null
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
  const identity = useAssistantIdentity();
  const now = useNow(open && working !== null);

  const progress = useRef(new Animated.Value(0)).current;
  const [mounted, setMounted] = useState(false);
  const [segment, setSegment] = useState<Segment>("activity");
  const [data, setData] = useState<PanelData>(EMPTY);
  const [loading, setLoading] = useState(false);

  const [approvalBusy, setApprovalBusy] = useState<string | null>(null);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [cautionBusy, setCautionBusy] = useState(false);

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
      const attempt = async <T,>(
        promise: Promise<T> | undefined
      ): Promise<{ value: T | null; error: string | null }> => {
        if (!promise) return { value: null, error: null };
        try {
          return { value: await promise, error: null };
        } catch (caught) {
          return { value: null, error: formatError(describeError(caught)) };
        }
      };
      const [usage, jobs, memories, projects, chats, connections, settings, activity, approvals] =
        await Promise.all([
          settle(api?.usage()),
          settle(api?.jobs()),
          settle(api?.memories()),
          settle(api?.projects()),
          loadChats(client, email, api).catch(() => null),
          settle(client?.listConnections()),
          settle(api?.accountSettings()),
          attempt(api?.activity()),
          attempt(api?.approvals())
        ]);
      if (cancelled) return;
      const github = connections?.providers.find((provider) => provider.provider === "github");
      setData({
        usage,
        jobs,
        memories,
        projectCount: projects ? projects.length : null,
        recentChats: chats
          ? chats.chats.filter((chat) => !chat.archived).slice(0, 5)
          : null,
        github: github
          ? github.connected
            ? github.stale || github.needsReconnect
              ? "GitHub needs reconnecting"
              : "GitHub connected" + (github.login ? " as " + github.login : "")
            : "GitHub not connected"
          : null,
        failed: !api,
        activity: activity.value,
        activityError: activity.error,
        approvals: approvals.value,
        approvalsError: approvals.error,
        caution: settings?.caution ?? null
      });
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [api, client, email, open]);

  const decideApproval = useCallback(
    async (approval: ApprovalEntry, decision: "approve" | "reject") => {
      if (!api || approvalBusy) return;
      setApprovalBusy(approval.id);
      setApprovalError(null);
      try {
        await api.decideApproval(approval.id, decision);
        setData((current) => ({
          ...current,
          approvals: (current.approvals ?? []).filter((item) => item.id !== approval.id)
        }));
      } catch (caught) {
        setApprovalError(formatError(describeError(caught)));
      } finally {
        setApprovalBusy(null);
      }
    },
    [api, approvalBusy]
  );

  const saveCaution = useCallback(
    async (caution: Caution) => {
      if (!api || cautionBusy) return;
      const previous = data.caution;
      setData((current) => ({ ...current, caution }));
      setCautionBusy(true);
      setApprovalError(null);
      try {
        await api.saveAccountSettings({ caution });
      } catch (caught) {
        setData((current) => ({ ...current, caution: previous }));
        setApprovalError("Couldn't save caution: " + formatError(describeError(caught)));
      } finally {
        setCautionBusy(false);
      }
    },
    [api, cautionBusy, data.caution]
  );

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
              <MascotAvatar size={84} />
              <Pressable
                onPress={() => setSegment("soul")}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={"Edit how " + identity.name + " acts"}
                accessibilityHint="Opens the Soul editor"
                style={withPressed([
                  styles.pencil,
                  shadows.card,
                  { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                ])}
              >
                <Icon name="pencil" size={13} color={palette.onSurface} />
              </Pressable>
            </View>
            <Text style={[typography.wordmark, styles.name, { color: palette.onSurface }]}>
              {identity.name}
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
            {loading && segment !== "browser" && segment !== "computer" && segment !== "goals" && segment !== "soul" ? (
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
                    {data.usage.quota
                      ? stat(
                          "Daily share",
                          data.usage.quota.requestsUsed +
                            (data.usage.quota.requestsBudget === null
                              ? " requests"
                              : " / " + data.usage.quota.requestsBudget + " requests")
                        )
                      : null}
                  </View>
                ) : !loading ? (
                  unavailable("your activity")
                ) : null}
                <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
                  RECENT ACTIVITY
                </Text>
                {data.activity === null ? (
                  !loading ? (
                    <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                      {api
                        ? "Couldn't load activity" +
                          (data.activityError ? ": " + data.activityError : ".")
                        : "No runtime is configured, so activity can't load."}
                    </Text>
                  ) : null
                ) : data.activity.length === 0 ? (
                  <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                    Nothing yet. Work {identity.name} does on the server shows up here.
                  </Text>
                ) : (
                  data.activity.slice(0, 20).map((entry) => (
                    <View
                      key={entry.id}
                      style={[
                        styles.card,
                        { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                      ]}
                    >
                      <Text style={[typography.row, { color: palette.onSurface }]}>
                        {entry.title}
                      </Text>
                      {entry.detail && entry.detail !== entry.title ? (
                        <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                          {entry.detail}
                        </Text>
                      ) : null}
                      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                        {[
                          entry.kind,
                          entry.status,
                          entry.at ? relativeTime(entry.at) : null
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    </View>
                  ))
                )}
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
                      onPress={() => onOpenChat(chat.id, chat.kind, chat.title)}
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
                        {chat.kind === "main" ? "Main · " : "Side · "}
                        {relativeTime(chat.updatedAt)}
                      </Text>
                    </Pressable>
                  ))
                )}
              </View>
            ) : null}

            {segment === "approvals" ? (
              <View style={styles.panel}>
                <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
                  CAUTION
                </Text>
                {data.caution ? (
                  <>
                    <Segmented
                      label="Caution"
                      options={CAUTION_OPTIONS}
                      value={data.caution}
                      onChange={(caution) => void saveCaution(caution)}
                      disabled={cautionBusy}
                    />
                    <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                      How much {identity.name} asks before acting. Saved to your account.
                    </Text>
                  </>
                ) : (
                  <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                    {api
                      ? "Couldn't load your caution setting."
                      : "No runtime is configured, so caution can't load."}
                  </Text>
                )}
                <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
                  WAITING ON YOU
                </Text>
                {approvalError ? (
                  <Text
                    accessibilityLiveRegion="polite"
                    style={[typography.body, styles.note, { color: palette.danger }]}
                  >
                    {approvalError}
                  </Text>
                ) : null}
                {data.approvals === null ? (
                  !loading ? (
                    <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                      {api
                        ? "Couldn't load approvals" +
                          (data.approvalsError ? ": " + data.approvalsError : ".")
                        : "No runtime is configured, so approvals can't load."}
                    </Text>
                  ) : null
                ) : data.approvals.length === 0 ? (
                  <>
                    <View style={styles.emptyIcon}>
                      <Icon name="shield" size={30} color={palette.onSurfaceMuted} />
                    </View>
                    <Text style={[typography.title, styles.emptyTitle, { color: palette.onSurface }]}>
                      Nothing waiting on you
                    </Text>
                    <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                      When {identity.name} needs a yes before a consequential action, the
                      request lands here to approve or reject.
                    </Text>
                  </>
                ) : (
                  data.approvals.map((approval) => (
                    <View
                      key={approval.id}
                      style={[
                        styles.card,
                        { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                      ]}
                    >
                      <Text style={[typography.row, { color: palette.onSurface }]}>
                        {approval.title}
                      </Text>
                      {approval.detail ? (
                        <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                          {approval.detail}
                        </Text>
                      ) : null}
                      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                        {[
                          approval.action,
                          approval.risk ? "risk: " + approval.risk : null,
                          approval.createdAt ? relativeTime(approval.createdAt) : null
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                      <View style={styles.approvalActions}>
                        <Pressable
                          onPress={() => void decideApproval(approval, "approve")}
                          disabled={approvalBusy !== null}
                          accessibilityRole="button"
                          accessibilityLabel={"Approve: " + approval.title}
                          accessibilityState={{ disabled: approvalBusy !== null }}
                          style={withPressed(
                            [styles.savePill, { backgroundColor: palette.accent }],
                            approvalBusy !== null
                          )}
                        >
                          <Text style={[typography.label, { color: palette.accentContrast }]}>
                            {approvalBusy === approval.id ? "Working…" : "Approve"}
                          </Text>
                        </Pressable>
                        <Pressable
                          onPress={() => void decideApproval(approval, "reject")}
                          disabled={approvalBusy !== null}
                          accessibilityRole="button"
                          accessibilityLabel={"Reject: " + approval.title}
                          accessibilityState={{ disabled: approvalBusy !== null }}
                          style={withPressed(
                            [
                              styles.rejectPill,
                              {
                                backgroundColor: palette.surfaceInset,
                                borderColor: palette.border
                              }
                            ],
                            approvalBusy !== null
                          )}
                        >
                          <Text style={[typography.label, { color: palette.danger }]}>Reject</Text>
                        </Pressable>
                      </View>
                    </View>
                  ))
                )}
              </View>
            ) : null}

            {segment === "goals" ? (
              <View style={styles.panel}>
                <GoalsPanel />
                <Pressable
                  onPress={() => onOpenTab("goals")}
                  accessibilityRole="button"
                  accessibilityLabel="Open the Goals tab"
                  style={withPressed([
                    styles.actionPill,
                    { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                  ])}
                >
                  <Text style={[typography.label, { color: palette.onSurface }]}>
                    Open Goals tab
                  </Text>
                  <Icon name="chevron" size={15} color={palette.onSurfaceMuted} />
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
                blud's computer works behind the scenes from chat; finished work lands in
                your Library. This terminal is a direct window onto it.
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
                  Name, mascot, dials and standing instructions — saved to your account and
                  used by server chats. Replies generated on this phone use the name and
                  mascot; persona and instructions shape server chats.
                </Text>
                <PersonalityEditor compact />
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
    height: "88%",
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
  hero: { alignItems: "center", paddingTop: spacing.sm, paddingHorizontal: layout.gutter },
  pencil: {
    position: "absolute",
    right: 0,
    bottom: 0,
    width: 28,
    height: 28,
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center"
  },
  name: { marginTop: spacing.sm, fontSize: 24, lineHeight: 28 },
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
    marginTop: spacing.md,
    marginHorizontal: layout.gutter
  },
  segments: { flexDirection: "row", padding: 4, gap: 2 },
  segment: {
    minHeight: 36,
    justifyContent: "center",
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md
  },
  body: { flex: 1, marginTop: spacing.sm },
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
  note: { paddingVertical: 2, fontSize: 13.5, lineHeight: 19 },
  emptyIcon: { alignItems: "center", paddingTop: spacing.md },
  emptyTitle: { textAlign: "center" },
  actionPill: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    alignSelf: "flex-start",
    minHeight: 44,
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
  approvalActions: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginTop: spacing.xs },
  rejectPill: {
    minHeight: 44,
    minWidth: 96,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xl
  },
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
