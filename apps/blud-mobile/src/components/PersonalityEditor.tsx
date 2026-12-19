/**
 * Personality / Soul editor, shared by Settings and the profile
 * sheet's Soul segment: assistant name, mascot variant, proactivity,
 * caution, morning briefing, persona and custom instructions — all
 * persisted server-side via PUT /v1/account/settings in one save.
 * Nothing is shown as saved until the runtime accepts it; a load
 * failure leaves the form disabled with the error, not defaults
 * dressed up as the user's settings.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, TextInput, View } from "react-native";

import {
  useRuntimeApi,
  type AccountSettings,
  type Caution,
  type Proactivity
} from "../lib/api";
import { describeError, formatError } from "../lib/errors";
import { useTheme } from "../theme/theme";
import { radii, spacing, typography } from "../theme/tokens";
import { Segmented } from "./controls";
import { MASCOT_VARIANTS, MascotAvatar, useAssistantIdentity } from "./Mascot";
import { withPressed } from "./pressable";

export const PROACTIVITY_OPTIONS: { id: Proactivity; label: string }[] = [
  { id: "off", label: "Off" },
  { id: "quiet", label: "Quiet" },
  { id: "proactive", label: "Proactive" }
];

export const CAUTION_OPTIONS: { id: Caution; label: string }[] = [
  { id: "cautious", label: "Cautious" },
  { id: "balanced", label: "Balanced" },
  { id: "autonomous", label: "Autonomous" }
];

export function PersonalityEditor({ compact = false }: { compact?: boolean }) {
  const { palette } = useTheme();
  const api = useRuntimeApi();
  const identity = useAssistantIdentity();
  const [settings, setSettings] = useState<AccountSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!api) return;
    setLoadError(null);
    try {
      setSettings(await api.accountSettings());
    } catch (caught) {
      setLoadError(formatError(describeError(caught)));
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const patch = useCallback((next: Partial<AccountSettings>) => {
    setSettings((current) => (current ? { ...current, ...next } : current));
    setSaved(false);
  }, []);

  const save = useCallback(async () => {
    if (!api || !settings || saving) return;
    if (!settings.assistantName.trim()) {
      setSaveError("Give your assistant a name first.");
      return;
    }
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    const body = {
      assistantName: settings.assistantName.trim(),
      mascotVariant: settings.mascotVariant,
      proactivity: settings.proactivity,
      caution: settings.caution,
      morningBriefing: settings.morningBriefing,
      persona: settings.persona?.trim() ? settings.persona.trim() : null,
      customInstructions: settings.customInstructions
    };
    try {
      const returned = await api.saveAccountSettings(body);
      const next = returned ?? { ...settings, ...body };
      setSettings(next);
      identity.apply({ name: next.assistantName, mascotVariant: next.mascotVariant });
      setSaved(true);
    } catch (caught) {
      setSaveError(formatError(describeError(caught)));
    } finally {
      setSaving(false);
    }
  }, [api, identity, saving, settings]);

  if (!api) {
    return (
      <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
        No runtime is configured, so personality settings can't load or save. Add a runtime in
        Settings; chats on this phone keep the default name and mascot meanwhile.
      </Text>
    );
  }
  if (!settings) {
    return loadError ? (
      <View style={styles.panel}>
        <Text accessibilityLiveRegion="polite" style={[typography.body, { color: palette.danger }]}>
          Couldn't load personality settings. {loadError}
        </Text>
        <Pressable
          onPress={() => void load()}
          accessibilityRole="button"
          accessibilityLabel="Retry loading personality settings"
          style={withPressed(styles.textAction)}
        >
          <Text style={[typography.label, { color: palette.accent }]}>Try again</Text>
        </Pressable>
      </View>
    ) : (
      <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
        Loading personality…
      </Text>
    );
  }

  const variants = MASCOT_VARIANTS.some((variant) => variant.id === settings.mascotVariant)
    ? MASCOT_VARIANTS
    : [...MASCOT_VARIANTS, { id: settings.mascotVariant, label: settings.mascotVariant }];
  const inputStyle = [
    typography.body,
    styles.input,
    { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }
  ];
  const eyebrow = (text: string) => (
    <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
      {text}
    </Text>
  );

  return (
    <View style={styles.panel}>
      {eyebrow("ASSISTANT NAME")}
      <TextInput
        value={settings.assistantName}
        onChangeText={(next) => patch({ assistantName: next })}
        placeholder="blud"
        placeholderTextColor={palette.onSurfaceMuted}
        selectionColor={palette.accent}
        maxLength={40}
        accessibilityLabel="Assistant name"
        style={inputStyle}
      />

      {eyebrow("MASCOT")}
      <View style={styles.variantRow}>
        {variants.map((variant) => {
          const selected = variant.id === settings.mascotVariant;
          return (
            <Pressable
              key={variant.id}
              onPress={() => patch({ mascotVariant: variant.id })}
              accessibilityRole="radio"
              accessibilityLabel={"Mascot variant: " + variant.label}
              accessibilityState={{ selected }}
              style={withPressed([
                styles.variant,
                {
                  backgroundColor: selected ? palette.selectedPill : palette.surfaceInset,
                  borderColor: selected ? palette.accent : palette.border
                }
              ])}
            >
              <MascotAvatar size={40} variant={variant.id} />
              <Text
                style={[
                  typography.label,
                  { color: selected ? palette.onSurface : palette.onSurfaceMuted }
                ]}
              >
                {variant.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {eyebrow("PROACTIVITY")}
      <Segmented
        label="Proactivity"
        options={PROACTIVITY_OPTIONS}
        value={settings.proactivity}
        onChange={(proactivity) => patch({ proactivity })}
      />
      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
        {settings.proactivity === "off"
          ? "Never reaches out first."
          : settings.proactivity === "quiet"
            ? "Surfaces things sparingly, when they matter."
            : "Checks in and suggests next steps on its own."}
      </Text>

      {eyebrow("CAUTION")}
      <Segmented
        label="Caution"
        options={CAUTION_OPTIONS}
        value={settings.caution}
        onChange={(caution) => patch({ caution })}
      />
      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
        {settings.caution === "cautious"
          ? "Asks before anything consequential."
          : settings.caution === "balanced"
            ? "Acts on routine things, asks on consequential ones."
            : "Acts first and reports after, within your approvals."}
      </Text>

      <View style={[styles.switchRow, { borderColor: palette.border }]}>
        <View style={styles.switchText}>
          <Text style={[typography.body, { color: palette.onSurface }]}>Morning briefing</Text>
          <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
            Off unless you turn it on. A short start-of-day summary from the server.
          </Text>
        </View>
        <Switch
          value={settings.morningBriefing}
          onValueChange={(morningBriefing) => patch({ morningBriefing })}
          trackColor={{ true: palette.accent, false: palette.border }}
          thumbColor={palette.onSurface}
          accessibilityLabel="Morning briefing"
        />
      </View>

      {eyebrow("PERSONA (SOUL)")}
      <TextInput
        value={settings.persona ?? ""}
        onChangeText={(persona) => patch({ persona })}
        placeholder="e.g. Warm, direct, a little dry. Short answers unless I ask for depth."
        placeholderTextColor={palette.onSurfaceMuted}
        selectionColor={palette.accent}
        multiline
        accessibilityLabel="Persona"
        style={[...inputStyle, styles.editor]}
      />

      {eyebrow("CUSTOM INSTRUCTIONS")}
      <TextInput
        value={settings.customInstructions}
        onChangeText={(customInstructions) => patch({ customInstructions })}
        placeholder="Standing instructions to follow in every server chat."
        placeholderTextColor={palette.onSurfaceMuted}
        selectionColor={palette.accent}
        multiline
        accessibilityLabel="Custom instructions"
        style={[...inputStyle, compact ? styles.editor : styles.editorTall]}
      />

      {saveError ? (
        <Text accessibilityLiveRegion="polite" style={[typography.body, { color: palette.danger }]}>
          {saveError}
        </Text>
      ) : null}
      <View style={styles.actions}>
        <Pressable
          onPress={() => void save()}
          disabled={saving}
          accessibilityRole="button"
          accessibilityLabel="Save personality settings"
          accessibilityState={{ disabled: saving }}
          style={withPressed([styles.savePill, { backgroundColor: palette.accent }], saving)}
        >
          <Text style={[typography.label, { color: palette.accentContrast }]}>
            {saving ? "Saving…" : "Save"}
          </Text>
        </Pressable>
        {saved ? (
          <Text accessibilityLiveRegion="polite" style={[typography.label, { color: palette.live }]}>
            Saved
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { gap: spacing.sm },
  eyebrow: { letterSpacing: 1, marginTop: spacing.md, marginBottom: 2 },
  input: {
    minHeight: 48,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm
  },
  editor: { minHeight: 76, textAlignVertical: "top" },
  editorTall: { minHeight: 120, textAlignVertical: "top" },
  variantRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  variant: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    minHeight: 48,
    borderWidth: 1,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    marginTop: spacing.sm
  },
  switchText: { flex: 1, gap: 2 },
  actions: { flexDirection: "row", alignItems: "center", gap: spacing.md, marginTop: spacing.sm },
  savePill: {
    minHeight: 44,
    minWidth: 104,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xl
  },
  textAction: { minHeight: 36, justifyContent: "center", alignSelf: "flex-start" }
});
