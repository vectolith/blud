/**
 * Goals with full CRUD, shared by the Goals tab and the profile
 * sheet: create, edit (title/why/target/status), add a progress
 * note, delete. Every change round-trips the runtime and the list
 * reloads from it — nothing is edited only on the phone.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";

import { useRuntimeApi, type GoalEntry } from "../lib/api";
import { describeError, formatError } from "../lib/errors";
import { relativeTime } from "../lib/time";
import { useTheme } from "../theme/theme";
import { radii, shadows, spacing, typography } from "../theme/tokens";
import { Segmented } from "./controls";
import { Icon } from "./Icon";
import { withPressed } from "./pressable";

const STATUS_OPTIONS: { id: GoalEntry["status"]; label: string }[] = [
  { id: "active", label: "Active" },
  { id: "paused", label: "Paused" },
  { id: "done", label: "Done" }
];

export function GoalsPanel({ onLoaded }: { onLoaded?: (goals: GoalEntry[]) => void }) {
  const { palette } = useTheme();
  const api = useRuntimeApi();
  const [goals, setGoals] = useState<GoalEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<GoalEntry | "new" | null>(null);
  const [title, setTitle] = useState("");
  const [why, setWhy] = useState("");
  const [targetDate, setTargetDate] = useState("");
  const [status, setStatus] = useState<GoalEntry["status"]>("active");
  const [progressDraft, setProgressDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!api) return;
    try {
      const next = await api.goals();
      setGoals(next);
      setError(null);
      onLoaded?.(next);
    } catch (caught) {
      setError(formatError(describeError(caught)));
      setGoals((current) => current ?? []);
    }
  }, [api, onLoaded]);

  useEffect(() => {
    void load();
  }, [load]);

  const openEditor = useCallback((goal: GoalEntry | "new") => {
    setEditing(goal);
    setTitle(goal === "new" ? "" : goal.title);
    setWhy(goal === "new" ? "" : (goal.why ?? ""));
    setTargetDate(goal === "new" ? "" : (goal.targetDate ?? ""));
    setStatus(goal === "new" ? "active" : goal.status);
    setError(null);
  }, []);

  const save = useCallback(async () => {
    if (!api || !editing || busy) return;
    if (!title.trim()) {
      setError("Give the goal a title first.");
      return;
    }
    setBusy("save");
    setError(null);
    try {
      if (editing === "new") {
        await api.createGoal({
          title: title.trim(),
          ...(why.trim() ? { why: why.trim() } : {}),
          ...(targetDate.trim() ? { targetDate: targetDate.trim() } : {})
        });
      } else {
        await api.updateGoal(editing.id, {
          title: title.trim(),
          why: why.trim(),
          status,
          targetDate: targetDate.trim() ? targetDate.trim() : null
        });
      }
      setEditing(null);
      await load();
    } catch (caught) {
      setError(formatError(describeError(caught)));
    } finally {
      setBusy(null);
    }
  }, [api, busy, editing, load, status, targetDate, title, why]);

  const addProgress = useCallback(
    async (goal: GoalEntry) => {
      const note = (progressDraft[goal.id] ?? "").trim();
      if (!api || !note || busy) return;
      setBusy(goal.id);
      setError(null);
      try {
        await api.updateGoal(goal.id, { progressNote: note });
        setProgressDraft((current) => ({ ...current, [goal.id]: "" }));
        await load();
      } catch (caught) {
        setError(formatError(describeError(caught)));
      } finally {
        setBusy(null);
      }
    },
    [api, busy, load, progressDraft]
  );

  const remove = useCallback(
    (goal: GoalEntry) => {
      if (!api) return;
      Alert.alert("Delete goal “" + goal.title + "”?", "Its progress notes go with it.", [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => {
            void (async () => {
              setBusy(goal.id);
              try {
                await api.deleteGoal(goal.id);
                await load();
              } catch (caught) {
                setError(formatError(describeError(caught)));
              } finally {
                setBusy(null);
              }
            })();
          }
        }
      ]);
    },
    [api, load]
  );

  if (!api) {
    return (
      <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
        No runtime is configured, so goals can't load. Chats on this phone still work — add a
        runtime in Settings.
      </Text>
    );
  }

  const inputStyle = [
    typography.body,
    styles.input,
    { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }
  ];

  return (
    <View style={styles.panel}>
      <View style={styles.headRow}>
        <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
          GOALS
        </Text>
        <Pressable
          onPress={() => openEditor("new")}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel="New goal"
          style={withPressed(styles.textAction)}
        >
          <Text style={[typography.label, { color: palette.accent }]}>New goal</Text>
        </Pressable>
      </View>

      {error ? (
        <View style={styles.errorRow} accessibilityLiveRegion="polite">
          <Text style={[typography.body, styles.flexText, { color: palette.danger }]}>{error}</Text>
          <Pressable
            onPress={() => void load()}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel="Retry loading goals"
            style={withPressed(styles.textAction)}
          >
            <Text style={[typography.label, { color: palette.accent }]}>Retry</Text>
          </Pressable>
        </View>
      ) : null}

      {editing ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
          ]}
        >
          <TextInput
            value={title}
            onChangeText={setTitle}
            placeholder="Goal title"
            placeholderTextColor={palette.onSurfaceMuted}
            selectionColor={palette.accent}
            accessibilityLabel="Goal title"
            style={inputStyle}
          />
          <TextInput
            value={why}
            onChangeText={setWhy}
            placeholder="Why it matters (optional)"
            placeholderTextColor={palette.onSurfaceMuted}
            selectionColor={palette.accent}
            multiline
            accessibilityLabel="Why this goal matters"
            style={[...inputStyle, styles.inputTall]}
          />
          <TextInput
            value={targetDate}
            onChangeText={setTargetDate}
            placeholder="Target date, e.g. 2027-01-31 (optional)"
            placeholderTextColor={palette.onSurfaceMuted}
            selectionColor={palette.accent}
            autoCapitalize="none"
            accessibilityLabel="Target date"
            style={inputStyle}
          />
          {editing !== "new" ? (
            <Segmented label="Goal status" options={STATUS_OPTIONS} value={status} onChange={setStatus} />
          ) : null}
          <View style={styles.actions}>
            <Pressable
              onPress={() => void save()}
              disabled={busy === "save"}
              accessibilityRole="button"
              accessibilityLabel="Save goal"
              accessibilityState={{ disabled: busy === "save" }}
              style={withPressed([styles.primaryPill, { backgroundColor: palette.accent }], busy === "save")}
            >
              <Text style={[typography.label, { color: palette.accentContrast }]}>
                {busy === "save" ? "Saving…" : "Save"}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setEditing(null)}
              accessibilityRole="button"
              accessibilityLabel="Cancel editing goal"
              style={withPressed(styles.textAction)}
            >
              <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {goals === null ? (
        <View style={styles.loadingRow} accessibilityLiveRegion="polite">
          <ActivityIndicator color={palette.onSurfaceMuted} />
          <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>Loading goals…</Text>
        </View>
      ) : goals.length === 0 && !editing ? (
        <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
          No goals yet. Add one above, or ask in chat — it will show up here with its progress.
        </Text>
      ) : (
        goals.map((goal) => {
          const progress = goal.progress ?? [];
          const latest = progress[progress.length - 1];
          return (
            <View
              key={goal.id}
              style={[
                styles.card,
                shadows.card,
                { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
              ]}
            >
              <View style={styles.headRow}>
                <Text style={[typography.row, styles.flexText, { color: palette.onSurface }]}>
                  {goal.title}
                </Text>
                <View
                  style={[
                    styles.statusPill,
                    {
                      backgroundColor:
                        goal.status === "active" ? palette.bubbleUser : palette.surfaceInset,
                      borderColor: palette.border
                    }
                  ]}
                >
                  <Text
                    style={[
                      typography.label,
                      {
                        color:
                          goal.status === "active" ? palette.onBubbleUser : palette.onSurfaceMuted
                      }
                    ]}
                  >
                    {goal.status === "active" ? "Active" : goal.status === "done" ? "Done" : "Paused"}
                  </Text>
                </View>
                <Pressable
                  onPress={() => openEditor(goal)}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel={"Edit goal " + goal.title}
                  style={withPressed(styles.iconButton)}
                >
                  <Icon name="pencil" size={17} color={palette.onSurfaceMuted} />
                </Pressable>
                <Pressable
                  onPress={() => remove(goal)}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel={"Delete goal " + goal.title}
                  style={withPressed(styles.iconButton)}
                >
                  <Icon name="trash" size={17} color={palette.onSurfaceMuted} />
                </Pressable>
              </View>
              {goal.why ? (
                <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>{goal.why}</Text>
              ) : null}
              <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                {goal.targetDate ? "Target " + goal.targetDate : "No target date"}
                {goal.updatedAt ? " · updated " + relativeTime(goal.updatedAt) : ""}
                {progress.length > 0
                  ? " · " + progress.length + (progress.length === 1 ? " progress note" : " progress notes")
                  : ""}
              </Text>
              {goal.progressPercent !== undefined ? (
                <View
                  accessibilityRole="progressbar"
                  accessibilityLabel={"Progress " + goal.progressPercent + " percent"}
                  style={[styles.progressTrack, { backgroundColor: palette.surfaceInset }]}
                >
                  <View
                    style={[
                      styles.progressFill,
                      { backgroundColor: palette.accent, width: goal.progressPercent + "%" }
                    ]}
                  />
                </View>
              ) : null}
              {latest ? (
                <Text style={[typography.body, { color: palette.onSurface }]}>
                  Latest: {latest.note}
                  {latest.at ? (
                    <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                      {" (" + relativeTime(latest.at) + ")"}
                    </Text>
                  ) : null}
                </Text>
              ) : null}
              <View style={styles.progressRow}>
                <TextInput
                  value={progressDraft[goal.id] ?? ""}
                  onChangeText={(next) =>
                    setProgressDraft((current) => ({ ...current, [goal.id]: next }))
                  }
                  placeholder="Add progress…"
                  placeholderTextColor={palette.onSurfaceMuted}
                  selectionColor={palette.accent}
                  accessibilityLabel={"Add progress to " + goal.title}
                  style={[...inputStyle, styles.progressInput]}
                />
                <Pressable
                  onPress={() => void addProgress(goal)}
                  disabled={busy === goal.id || !(progressDraft[goal.id] ?? "").trim()}
                  accessibilityRole="button"
                  accessibilityLabel={"Save progress for " + goal.title}
                  accessibilityState={{
                    disabled: busy === goal.id || !(progressDraft[goal.id] ?? "").trim()
                  }}
                  style={withPressed(
                    [styles.progressButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }],
                    busy === goal.id || !(progressDraft[goal.id] ?? "").trim()
                  )}
                >
                  <Text style={[typography.label, { color: palette.onSurface }]}>
                    {busy === goal.id ? "Saving…" : "Add"}
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        })
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { gap: spacing.sm },
  headRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  eyebrow: { letterSpacing: 1, flex: 1 },
  flexText: { flex: 1 },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.lg,
    padding: spacing.md,
    gap: spacing.sm
  },
  input: {
    minHeight: 48,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm
  },
  inputTall: { minHeight: 72, textAlignVertical: "top" },
  actions: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  primaryPill: {
    minHeight: 44,
    minWidth: 96,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xl
  },
  textAction: { minHeight: 36, justifyContent: "center", paddingHorizontal: spacing.sm },
  iconButton: {
    width: 36,
    height: 36,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  statusPill: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: 4
  },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingVertical: spacing.md },
  errorRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  progressTrack: { height: 6, borderRadius: radii.pill, overflow: "hidden" },
  progressFill: { height: "100%", borderRadius: radii.pill },
  progressRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  progressInput: { flex: 1, minHeight: 44 },
  progressButton: {
    minHeight: 44,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.lg
  }
});
