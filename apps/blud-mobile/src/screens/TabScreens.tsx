/**
 * The three tab surfaces beside Main chat, each backed by a real
 * runtime API:
 *
 *   Library — artifacts blud made, grouped by kind with labels, a
 *             text viewer/editor and share, plus projects (full CRUD).
 *   Goals   — goals with full CRUD and progress notes, plus todos.
 *   Memory  — what blud remembers (create/edit/delete/export) and
 *             the people it knows (full CRUD).
 *
 * When no runtime is configured, each says so instead of showing
 * sample data.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { GoalsPanel } from "../components/GoalsPanel";
import { Icon, type IconName } from "../components/Icon";
import { MascotAvatar } from "../components/Mascot";
import { withPressed } from "../components/pressable";
import {
  useRuntimeApi,
  type ArtifactEntry,
  type MemoryEntry,
  type PersonEntry,
  type ProjectEntry,
  type TodoEntry
} from "../lib/api";
import { describeError, formatError } from "../lib/errors";
import { shareExportFile } from "../lib/exportFile";
import { relativeTime } from "../lib/time";
import { useTheme } from "../theme/theme";
import { layout, radii, shadows, spacing, typography } from "../theme/tokens";

export interface TabScreenProps {
  onOpenDrawer: () => void;
  onOpenProfile: () => void;
}

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return Math.round(bytes / 102.4) / 10 + " KB";
  return Math.round(bytes / (1024 * 102.4)) / 10 + " MB";
}

function Shell({
  title,
  onOpenDrawer,
  onOpenProfile,
  refreshing,
  onRefresh,
  children
}: TabScreenProps & {
  title: string;
  refreshing: boolean;
  onRefresh: () => void;
  children: ReactNode;
}) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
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
        <Text style={[typography.headline, { color: palette.onSurface }]}>{title}</Text>
        <Pressable
          onPress={onOpenProfile}
          accessibilityRole="button"
          accessibilityLabel="blud profile and status"
          style={withPressed(styles.headerButton)}
        >
          <MascotAvatar size={36} />
        </Pressable>
      </View>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={palette.onSurfaceMuted}
            colors={[palette.onSurfaceMuted]}
          />
        }
      >
        {children}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Loading({ label }: { label: string }) {
  const { palette } = useTheme();
  return (
    <View style={styles.loadingRow} accessibilityLiveRegion="polite">
      <ActivityIndicator color={palette.onSurfaceMuted} />
      <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>{label}</Text>
    </View>
  );
}

function ErrorRow({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { palette } = useTheme();
  return (
    <View style={styles.errorRow} accessibilityLiveRegion="polite">
      <Text style={[typography.body, styles.errorText, { color: palette.onSurface }]}>
        {message}
      </Text>
      <Pressable
        onPress={onRetry}
        hitSlop={6}
        accessibilityRole="button"
        accessibilityLabel="Try again"
        style={withPressed(styles.textAction)}
      >
        <Text style={[typography.label, { color: palette.accent }]}>Try again</Text>
      </Pressable>
    </View>
  );
}

function NoRuntime({ what }: { what: string }) {
  const { palette } = useTheme();
  return (
    <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
      No runtime is configured, so {what} can't load. Chats on this phone still work — add a
      runtime in Settings to see your server data here.
    </Text>
  );
}

function Eyebrow({ children }: { children: string }) {
  const { palette } = useTheme();
  return (
    <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
      {children}
    </Text>
  );
}

/** Load-on-mount + pull-to-refresh state shared by the three screens. */
function useLoader<T>(load: () => Promise<T> | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const run = useCallback(async () => {
    const pending = load();
    if (!pending) return;
    try {
      setData(await pending);
      setError(null);
    } catch (caught) {
      setError(formatError(describeError(caught)));
    }
    // load identity changes with api; the caller memoises what matters
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);
  useEffect(() => {
    void run();
  }, [run]);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    await run();
    setRefreshing(false);
  }, [run]);
  return { data, setData, error, setError, refreshing, refresh, reload: run };
}

/* ------------------------------------------------------------------ */
/* Library                                                             */
/* ------------------------------------------------------------------ */

/** Kind -> icon/label; unknown kinds from a newer runtime still render. */
function artifactKindMeta(artifact: ArtifactEntry): { label: string; icon: IconName } {
  const kind = artifact.kind.toLowerCase();
  const known: [string[], string, IconName][] = [
    [["document", "doc", "text", "markdown", "note", "pdf"], "Documents", "file"],
    [["app", "webapp", "site"], "Apps", "sparkle"],
    [["chart", "graph", "plot"], "Charts", "activity"],
    [["image", "photo", "picture"], "Images", "image"],
    [["code", "script"], "Code", "code"],
    [["spreadsheet", "sheet", "table", "csv"], "Spreadsheets", "table"],
    [["presentation", "slides", "deck"], "Presentations", "slides"],
    [["page"], "Pages", "slides"],
    [["file"], "Files", "file"],
    [["audio", "voice", "music"], "Audio", "audio"],
    [["video"], "Video", "video"]
  ];
  for (const [names, label, icon] of known) {
    if (names.some((name) => kind.includes(name))) {
      return { label, icon };
    }
  }
  const fallback = kind ? kind.charAt(0).toUpperCase() + kind.slice(1) + "s" : "Files";
  return { label: fallback, icon: "file" };
}

export function LibraryScreen(props: TabScreenProps) {
  const { palette } = useTheme();
  const api = useRuntimeApi();
  const loader = useLoader(
    useCallback(
      () =>
        api
          ? Promise.all([api.artifacts(), api.projects()]).then(([artifacts, projects]) => ({
              artifacts,
              projects
            }))
          : null,
      [api]
    )
  );
  const [openArtifact, setOpenArtifact] = useState<ArtifactEntry | null>(null);
  const [artifactText, setArtifactText] = useState<string | null>(null);
  const [artifactTruncated, setArtifactTruncated] = useState(false);
  const [artifactError, setArtifactError] = useState<string | null>(null);
  const [artifactDraft, setArtifactDraft] = useState<string | null>(null);
  const [artifactBusy, setArtifactBusy] = useState(false);
  const [artifactNotice, setArtifactNotice] = useState<string | null>(null);
  const [editingProject, setEditingProject] = useState<ProjectEntry | "new" | null>(null);
  const [projectName, setProjectName] = useState("");
  const [projectInstructions, setProjectInstructions] = useState("");
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);

  const viewArtifact = useCallback(
    async (artifact: ArtifactEntry) => {
      if (!api) return;
      setOpenArtifact(artifact);
      setArtifactText(null);
      setArtifactTruncated(false);
      setArtifactDraft(null);
      setArtifactNotice(null);
      setArtifactError(null);
      try {
        const result = await api.artifactContent(artifact.path);
        setArtifactText(result.content);
        setArtifactTruncated(result.truncated);
      } catch (caught) {
        setArtifactError(formatError(describeError(caught)));
      }
    },
    [api]
  );

  const saveArtifact = useCallback(async () => {
    if (!api || !openArtifact || artifactDraft === null || artifactBusy) return;
    setArtifactBusy(true);
    setArtifactNotice(null);
    try {
      await api.saveArtifactContent(openArtifact.path, artifactDraft);
      setArtifactText(artifactDraft);
      setArtifactDraft(null);
      setArtifactNotice("Saved.");
      await loader.reload();
    } catch (caught) {
      setArtifactError(formatError(describeError(caught)));
    } finally {
      setArtifactBusy(false);
    }
  }, [api, artifactBusy, artifactDraft, loader, openArtifact]);

  const shareArtifact = useCallback(async () => {
    if (!openArtifact || artifactText === null || artifactBusy) return;
    setArtifactBusy(true);
    setArtifactNotice(null);
    try {
      const shared = await shareExportFile(
        artifactDraft ?? artifactText,
        openArtifact.name,
        openArtifact.name
      );
      setArtifactNotice(
        shared.kind === "saved-only"
          ? "Written to " + shared.fileName + " in the app cache — too large to share as text on Android."
          : "Shared " + shared.fileName + "."
      );
    } catch (caught) {
      setArtifactError(formatError(describeError(caught)));
    } finally {
      setArtifactBusy(false);
    }
  }, [artifactBusy, artifactDraft, artifactText, openArtifact]);

  const saveProject = useCallback(async () => {
    if (!api || projectBusy) return;
    const name = projectName.trim();
    if (!name) {
      setProjectError("Give the project a name first.");
      return;
    }
    setProjectBusy(true);
    setProjectError(null);
    try {
      if (editingProject === "new") await api.createProject(name, projectInstructions);
      else if (editingProject) {
        await api.updateProject(editingProject.id, { name, instructions: projectInstructions });
      }
      setEditingProject(null);
      await loader.reload();
    } catch (caught) {
      setProjectError(formatError(describeError(caught)));
    } finally {
      setProjectBusy(false);
    }
  }, [api, editingProject, loader, projectBusy, projectInstructions, projectName]);

  const deleteProject = useCallback(
    (project: ProjectEntry) => {
      if (!api) return;
      Alert.alert(
        "Delete project “" + project.name + "”?",
        "Its chats survive; they just stop belonging to the project.",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Delete",
            style: "destructive",
            onPress: () => {
              void api
                .deleteProject(project.id)
                .then(() => loader.reload())
                .catch((caught) => setProjectError(formatError(describeError(caught))));
            }
          }
        ]
      );
    },
    [api, loader]
  );

  const grouped = useMemo(() => {
    const artifacts = loader.data?.artifacts ?? [];
    const groups = new Map<string, { label: string; icon: IconName; items: ArtifactEntry[] }>();
    for (const artifact of artifacts) {
      const meta = artifactKindMeta(artifact);
      const group = groups.get(meta.label) ?? { ...meta, items: [] };
      group.items.push(artifact);
      groups.set(meta.label, group);
    }
    return [...groups.values()];
  }, [loader.data]);

  return (
    <Shell title="Library" {...props} refreshing={loader.refreshing} onRefresh={loader.refresh}>
      {!api ? (
        <NoRuntime what="your library" />
      ) : loader.data === null && !loader.error ? (
        <Loading label="Loading library…" />
      ) : (
        <>
          {loader.error ? <ErrorRow message={loader.error} onRetry={() => void loader.reload()} /> : null}

          {openArtifact ? (
            <View
              style={[
                styles.card,
                shadows.card,
                { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
              ]}
            >
              <View style={styles.cardHeadRow}>
                <Icon
                  name={artifactKindMeta(openArtifact).icon}
                  size={20}
                  color={palette.onSurface}
                />
                <Text
                  numberOfLines={1}
                  style={[typography.row, styles.flexText, { color: palette.onSurface }]}
                >
                  {openArtifact.label ?? openArtifact.name}
                </Text>
                <Pressable
                  onPress={() => setOpenArtifact(null)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Close preview"
                  style={withPressed(styles.iconButton)}
                >
                  <Icon name="close" size={18} color={palette.onSurfaceMuted} />
                </Pressable>
              </View>
              <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                {artifactKindMeta(openArtifact).label.replace(/s$/, "")} · {openArtifact.path} ·{" "}
                {formatBytes(openArtifact.size)} · {relativeTime(openArtifact.updatedAt)}
                {artifactTruncated ? " · preview truncated" : ""}
              </Text>
              {artifactText === null && !artifactError ? (
                <Loading label="Loading preview…" />
              ) : artifactError && artifactText === null ? (
                <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                  {artifactError} Apps and binary files preview in the web console.
                </Text>
              ) : artifactDraft !== null ? (
                <TextInput
                  value={artifactDraft}
                  onChangeText={setArtifactDraft}
                  multiline
                  accessibilityLabel={"Edit " + openArtifact.name}
                  selectionColor={palette.accent}
                  style={[
                    styles.codeText,
                    styles.artifactEditor,
                    {
                      color: palette.onSurface,
                      backgroundColor: palette.surfaceInset,
                      borderColor: palette.border
                    }
                  ]}
                />
              ) : (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.codeWell}>
                  <Text
                    selectable
                    style={[
                      styles.codeText,
                      { color: palette.onSurface, backgroundColor: palette.surfaceInset }
                    ]}
                  >
                    {artifactText}
                    {artifactTruncated ? "\n\n… (truncated)" : ""}
                  </Text>
                </ScrollView>
              )}
              {artifactError && artifactText !== null ? (
                <Text
                  accessibilityLiveRegion="polite"
                  style={[typography.body, { color: palette.danger }]}
                >
                  {artifactError}
                </Text>
              ) : null}
              {artifactNotice ? (
                <Text
                  accessibilityLiveRegion="polite"
                  style={[typography.label, { color: palette.live }]}
                >
                  {artifactNotice}
                </Text>
              ) : null}
              {artifactText !== null ? (
                <View style={styles.actions}>
                  {artifactDraft !== null ? (
                    <>
                      <Pressable
                        onPress={() => void saveArtifact()}
                        disabled={artifactBusy}
                        accessibilityRole="button"
                        accessibilityLabel="Save artifact"
                        accessibilityState={{ disabled: artifactBusy }}
                        style={withPressed(
                          [styles.primaryPill, { backgroundColor: palette.accent }],
                          artifactBusy
                        )}
                      >
                        <Text style={[typography.label, { color: palette.accentContrast }]}>
                          {artifactBusy ? "Saving…" : "Save"}
                        </Text>
                      </Pressable>
                      <Pressable
                        onPress={() => setArtifactDraft(null)}
                        accessibilityRole="button"
                        accessibilityLabel="Cancel editing artifact"
                        style={withPressed(styles.textAction)}
                      >
                        <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>
                          Cancel
                        </Text>
                      </Pressable>
                    </>
                  ) : (
                    <Pressable
                      onPress={() => {
                        if (artifactTruncated) {
                          setArtifactError(
                            "This preview is truncated, so editing it here would lose the rest. Edit it in the web console."
                          );
                          return;
                        }
                        setArtifactError(null);
                        setArtifactDraft(artifactText);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={"Edit " + openArtifact.name}
                      style={withPressed(styles.textAction)}
                    >
                      <Text style={[typography.label, { color: palette.accent }]}>Edit</Text>
                    </Pressable>
                  )}
                  <Pressable
                    onPress={() => void shareArtifact()}
                    disabled={artifactBusy}
                    accessibilityRole="button"
                    accessibilityLabel={"Download or share " + openArtifact.name}
                    accessibilityState={{ disabled: artifactBusy }}
                    style={withPressed(styles.textAction, artifactBusy)}
                  >
                    <Text style={[typography.label, { color: palette.accent }]}>
                      Download / share
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          ) : null}

          {grouped.length === 0 ? (
            <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
              Nothing here yet. Documents, apps, charts and files blud makes for you on the
              server land in your library.
            </Text>
          ) : (
            grouped.map((group) => (
              <View key={group.label}>
                <Eyebrow>{group.label.toUpperCase()}</Eyebrow>
                {group.items.map((artifact) => (
                  <Pressable
                    key={artifact.path}
                    onPress={() => void viewArtifact(artifact)}
                    accessibilityRole="button"
                    accessibilityLabel={"Open " + artifact.name + ", " + artifactKindMeta(artifact).label}
                    style={withPressed([
                      styles.listCard,
                      shadows.card,
                      { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                    ])}
                  >
                    <View
                      style={[
                        styles.iconWell,
                        { backgroundColor: palette.surfaceInset, borderColor: palette.border }
                      ]}
                    >
                      <Icon name={artifactKindMeta(artifact).icon} size={20} color={palette.onSurface} />
                    </View>
                    <View style={styles.flexText}>
                      <Text numberOfLines={1} style={[typography.row, { color: palette.onSurface }]}>
                        {artifact.label ?? artifact.name}
                      </Text>
                      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                        {artifactKindMeta(artifact).label.replace(/s$/, "")} ·{" "}
                        {formatBytes(artifact.size)} · {relativeTime(artifact.updatedAt)}
                      </Text>
                    </View>
                    <Icon name="chevron" size={16} color={palette.onSurfaceMuted} />
                  </Pressable>
                ))}
              </View>
            ))
          )}

          <View style={styles.sectionHead}>
            <Eyebrow>PROJECTS</Eyebrow>
            <Pressable
              onPress={() => {
                setEditingProject("new");
                setProjectName("");
                setProjectInstructions("");
                setProjectError(null);
              }}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="New project"
              style={withPressed(styles.textAction)}
            >
              <Text style={[typography.label, { color: palette.accent }]}>New project</Text>
            </Pressable>
          </View>
          <Text style={[typography.caption, styles.note, { color: palette.onSurfaceMuted }]}>
            A project carries standing instructions into its server chats.
          </Text>

          {editingProject ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
              ]}
            >
              <TextInput
                value={projectName}
                onChangeText={setProjectName}
                placeholder="Project name"
                placeholderTextColor={palette.onSurfaceMuted}
                selectionColor={palette.accent}
                accessibilityLabel="Project name"
                style={[
                  typography.body,
                  styles.input,
                  {
                    color: palette.onSurface,
                    backgroundColor: palette.surfaceInset,
                    borderColor: palette.border
                  }
                ]}
              />
              <TextInput
                value={projectInstructions}
                onChangeText={setProjectInstructions}
                placeholder="Instructions for chats in this project"
                placeholderTextColor={palette.onSurfaceMuted}
                selectionColor={palette.accent}
                multiline
                accessibilityLabel="Project instructions"
                style={[
                  typography.body,
                  styles.input,
                  styles.inputTall,
                  {
                    color: palette.onSurface,
                    backgroundColor: palette.surfaceInset,
                    borderColor: palette.border
                  }
                ]}
              />
              {projectError ? (
                <Text style={[typography.body, { color: palette.danger }]}>{projectError}</Text>
              ) : null}
              <View style={styles.actions}>
                <Pressable
                  onPress={() => void saveProject()}
                  disabled={projectBusy}
                  accessibilityRole="button"
                  accessibilityLabel="Save project"
                  accessibilityState={{ disabled: projectBusy }}
                  style={withPressed([styles.primaryPill, { backgroundColor: palette.accent }], projectBusy)}
                >
                  <Text style={[typography.label, { color: palette.accentContrast }]}>
                    {projectBusy ? "Saving…" : "Save"}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => setEditingProject(null)}
                  accessibilityRole="button"
                  accessibilityLabel="Cancel editing project"
                  style={withPressed(styles.textAction)}
                >
                  <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>Cancel</Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {(loader.data?.projects ?? []).length === 0 && !editingProject ? (
            <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
              No projects yet.
            </Text>
          ) : (
            (loader.data?.projects ?? []).map((project) => (
              <View
                key={project.id}
                style={[
                  styles.listCard,
                  shadows.card,
                  { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                ]}
              >
                <View
                  style={[
                    styles.iconWell,
                    { backgroundColor: palette.surfaceInset, borderColor: palette.border }
                  ]}
                >
                  <Icon name="folder" size={20} color={palette.onSurface} />
                </View>
                <View style={styles.flexText}>
                  <Text numberOfLines={1} style={[typography.row, { color: palette.onSurface }]}>
                    {project.name}
                  </Text>
                  <Text numberOfLines={2} style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                    {project.instructions || "No instructions yet."}
                  </Text>
                </View>
                <Pressable
                  onPress={() => {
                    setEditingProject(project);
                    setProjectName(project.name);
                    setProjectInstructions(project.instructions);
                    setProjectError(null);
                  }}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel={"Edit project " + project.name}
                  style={withPressed(styles.iconButton)}
                >
                  <Icon name="pencil" size={17} color={palette.onSurfaceMuted} />
                </Pressable>
                <Pressable
                  onPress={() => deleteProject(project)}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel={"Delete project " + project.name}
                  style={withPressed(styles.iconButton)}
                >
                  <Icon name="trash" size={17} color={palette.onSurfaceMuted} />
                </Pressable>
              </View>
            ))
          )}
        </>
      )}
    </Shell>
  );
}

/* ------------------------------------------------------------------ */
/* Goals                                                               */
/* ------------------------------------------------------------------ */

export function GoalsScreen(props: TabScreenProps) {
  const { palette } = useTheme();
  const api = useRuntimeApi();
  const loader = useLoader(useCallback(() => (api ? api.todos() : null), [api]));

  const todoRow = (todo: TodoEntry) => (
    <View
      key={todo.id}
      style={[
        styles.listCard,
        shadows.card,
        { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
      ]}
    >
      <Icon
        name={todo.status === "done" ? "check" : "clock"}
        size={19}
        color={todo.status === "done" ? palette.live : palette.onSurfaceMuted}
      />
      <View style={styles.flexText}>
        <Text
          style={[
            typography.row,
            {
              color: palette.onSurface,
              textDecorationLine: todo.status === "done" ? "line-through" : "none"
            }
          ]}
        >
          {todo.title}
        </Text>
        <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
          {todo.due ? "Due " + todo.due : "No due date"}
          {todo.priority && todo.priority !== "normal" ? " · " + todo.priority + " priority" : ""}
          {todo.notes ? " · " + todo.notes : ""}
        </Text>
      </View>
    </View>
  );

  return (
    <Shell title="Goals" {...props} refreshing={loader.refreshing} onRefresh={loader.refresh}>
      {!api ? (
        <NoRuntime what="your goals" />
      ) : (
        <>
          <GoalsPanel />
          <Eyebrow>TO-DOS</Eyebrow>
          {loader.error ? (
            <ErrorRow message={loader.error} onRetry={() => void loader.reload()} />
          ) : loader.data === null ? (
            <Loading label="Loading to-dos…" />
          ) : loader.data.length === 0 ? (
            <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
              No to-dos tracked right now.
            </Text>
          ) : (
            loader.data.map(todoRow)
          )}
        </>
      )}
    </Shell>
  );
}

/* ------------------------------------------------------------------ */
/* Memory                                                              */
/* ------------------------------------------------------------------ */

export function MemoryScreen(props: TabScreenProps) {
  const { palette } = useTheme();
  const api = useRuntimeApi();
  const loader = useLoader(
    useCallback(
      () =>
        api
          ? Promise.all([
              api.memories(),
              api.people().then(
                (people) => ({ people, peopleError: null as string | null }),
                (caught: unknown) => ({
                  people: [] as PersonEntry[],
                  peopleError: formatError(describeError(caught))
                })
              )
            ]).then(([memories, peopleResult]) => ({
              memories,
              people: peopleResult.people,
              peopleError: peopleResult.peopleError
            }))
          : null,
      [api]
    )
  );
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [newMemory, setNewMemory] = useState("");
  const [newTags, setNewTags] = useState("");
  const [creating, setCreating] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [editingPerson, setEditingPerson] = useState<PersonEntry | "new" | null>(null);
  const [personName, setPersonName] = useState("");
  const [personRelationship, setPersonRelationship] = useState("");
  const [personNotes, setPersonNotes] = useState("");
  const [personBusy, setPersonBusy] = useState(false);

  const visible = useMemo(() => {
    const memories = loader.data?.memories ?? [];
    const needle = query.trim().toLowerCase();
    if (!needle) return memories;
    return memories.filter(
      (memory) =>
        memory.text.toLowerCase().includes(needle) ||
        memory.tags.some((tag) => tag.toLowerCase().includes(needle))
    );
  }, [loader.data, query]);

  const create = useCallback(async () => {
    if (!api || creating) return;
    if (!newMemory.trim()) {
      setError("Write the memory first.");
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const tags = newTags.split(",").map((tag) => tag.trim()).filter(Boolean);
      await api.createMemory(newMemory.trim(), tags);
      setNewMemory("");
      setNewTags("");
      await loader.reload();
    } catch (caught) {
      setError(formatError(describeError(caught)));
    } finally {
      setCreating(false);
    }
  }, [api, creating, loader, newMemory, newTags]);

  const save = useCallback(
    async (memory: MemoryEntry) => {
      if (!api || busyId) return;
      if (!draft.trim()) {
        setError("A memory can't be empty — delete it instead.");
        return;
      }
      setBusyId(memory.id);
      setError(null);
      try {
        await api.updateMemory(memory.id, draft.trim());
        setEditingId(null);
        await loader.reload();
      } catch (caught) {
        setError(formatError(describeError(caught)));
      } finally {
        setBusyId(null);
      }
    },
    [api, busyId, draft, loader]
  );

  const remove = useCallback(
    (memory: MemoryEntry) => {
      if (!api) return;
      Alert.alert("Forget this?", "blud will no longer remember:\n\n" + memory.text, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Forget",
          style: "destructive",
          onPress: () => {
            void (async () => {
              setBusyId(memory.id);
              try {
                await api.deleteMemory(memory.id);
                await loader.reload();
              } catch (caught) {
                setError(formatError(describeError(caught)));
              } finally {
                setBusyId(null);
              }
            })();
          }
        }
      ]);
    },
    [api, loader]
  );

  const exportMemory = useCallback(async () => {
    if (!api || exporting) return;
    setExporting(true);
    setError(null);
    setNotice(null);
    try {
      const payload = await api.memoryExport();
      const record =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
      const text =
        typeof payload === "string"
          ? payload
          : typeof record?.content === "string"
            ? record.content
            : typeof record?.markdown === "string"
              ? record.markdown
              : JSON.stringify(payload, null, 2);
      const isMarkdown =
        typeof record?.markdown === "string" || (typeof payload === "string" && !payload.trim().startsWith("{"));
      const stamp = new Date().toISOString().slice(0, 10);
      const shared = await shareExportFile(
        text,
        "blud-memory-" + stamp + (isMarkdown ? ".md" : ".json"),
        "blud memory export"
      );
      setNotice(
        shared.kind === "saved-only"
          ? "Export written to " + shared.fileName + " in the app cache — too large to share as text on Android."
          : "Memory export ready (" + shared.fileName + ")."
      );
    } catch (caught) {
      setError(formatError(describeError(caught)));
    } finally {
      setExporting(false);
    }
  }, [api, exporting]);

  const openPersonEditor = useCallback((person: PersonEntry | "new") => {
    setEditingPerson(person);
    setPersonName(person === "new" ? "" : person.name);
    setPersonRelationship(person === "new" ? "" : (person.relationship ?? ""));
    setPersonNotes(person === "new" ? "" : (person.notes ?? ""));
    setError(null);
  }, []);

  const savePerson = useCallback(async () => {
    if (!api || !editingPerson || personBusy) return;
    if (!personName.trim()) {
      setError("Give the person a name first.");
      return;
    }
    setPersonBusy(true);
    setError(null);
    try {
      const body = {
        name: personName.trim(),
        relationship: personRelationship.trim(),
        notes: personNotes.trim()
      };
      if (editingPerson === "new") await api.createPerson(body);
      else await api.updatePerson(editingPerson.id, body);
      setEditingPerson(null);
      await loader.reload();
    } catch (caught) {
      setError(formatError(describeError(caught)));
    } finally {
      setPersonBusy(false);
    }
  }, [api, editingPerson, loader, personBusy, personName, personNotes, personRelationship]);

  const removePerson = useCallback(
    (person: PersonEntry) => {
      if (!api) return;
      Alert.alert("Forget " + person.name + "?", "blud will no longer keep notes about them.", [
        { text: "Cancel", style: "cancel" },
        {
          text: "Forget",
          style: "destructive",
          onPress: () => {
            void (async () => {
              setPersonBusy(true);
              try {
                await api.deletePerson(person.id);
                await loader.reload();
              } catch (caught) {
                setError(formatError(describeError(caught)));
              } finally {
                setPersonBusy(false);
              }
            })();
          }
        }
      ]);
    },
    [api, loader]
  );

  const inputStyle = [
    typography.body,
    styles.input,
    { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }
  ];

  return (
    <Shell title="Memory" {...props} refreshing={loader.refreshing} onRefresh={loader.refresh}>
      {!api ? (
        <NoRuntime what="memory" />
      ) : loader.data === null && !loader.error ? (
        <Loading label="Loading memory…" />
      ) : (
        <>
          {loader.error ? <ErrorRow message={loader.error} onRetry={() => void loader.reload()} /> : null}
          <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
            What blud remembers about you from chats on the server. Add, edit, forget or export
            anything here.
          </Text>

          <View
            style={[
              styles.card,
              { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
            ]}
          >
            <TextInput
              value={newMemory}
              onChangeText={setNewMemory}
              placeholder="Remember this…"
              placeholderTextColor={palette.onSurfaceMuted}
              selectionColor={palette.accent}
              multiline
              accessibilityLabel="New memory"
              style={[...inputStyle, styles.inputTall]}
            />
            <TextInput
              value={newTags}
              onChangeText={setNewTags}
              placeholder="Tags, comma separated (optional)"
              placeholderTextColor={palette.onSurfaceMuted}
              selectionColor={palette.accent}
              autoCapitalize="none"
              accessibilityLabel="Memory tags"
              style={inputStyle}
            />
            <View style={styles.actions}>
              <Pressable
                onPress={() => void create()}
                disabled={creating}
                accessibilityRole="button"
                accessibilityLabel="Save new memory"
                accessibilityState={{ disabled: creating }}
                style={withPressed([styles.primaryPill, { backgroundColor: palette.accent }], creating)}
              >
                <Text style={[typography.label, { color: palette.accentContrast }]}>
                  {creating ? "Saving…" : "Remember"}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => void exportMemory()}
                disabled={exporting}
                accessibilityRole="button"
                accessibilityLabel="Export memory"
                accessibilityState={{ disabled: exporting }}
                style={withPressed(styles.textAction, exporting)}
              >
                <Text style={[typography.label, { color: palette.accent }]}>
                  {exporting ? "Exporting…" : "Export memory"}
                </Text>
              </Pressable>
            </View>
          </View>

          <View
            style={[styles.search, { backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
          >
            <Icon name="search" size={16} color={palette.onSurfaceMuted} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Search memories"
              placeholderTextColor={palette.onSurfaceMuted}
              selectionColor={palette.accent}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              accessibilityLabel="Search memories"
              style={[typography.body, styles.searchInput, { color: palette.onSurface }]}
            />
            {query.length > 0 ? (
              <Pressable
                onPress={() => setQuery("")}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Clear search"
                style={withPressed(styles.iconButton)}
              >
                <Icon name="close" size={16} color={palette.onSurfaceMuted} />
              </Pressable>
            ) : null}
          </View>
          {error ? (
            <Text accessibilityLiveRegion="polite" style={[typography.body, { color: palette.danger }]}>
              {error}
            </Text>
          ) : null}
          {notice ? (
            <Text accessibilityLiveRegion="polite" style={[typography.label, { color: palette.live }]}>
              {notice}
            </Text>
          ) : null}
          {visible.length === 0 ? (
            <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
              {query.trim()
                ? "No memories match “" + query.trim() + "”."
                : "Nothing remembered yet."}
            </Text>
          ) : (
            visible.map((memory) => (
              <View
                key={memory.id}
                style={[
                  styles.card,
                  shadows.card,
                  { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                ]}
              >
                {editingId === memory.id ? (
                  <>
                    <TextInput
                      value={draft}
                      onChangeText={setDraft}
                      multiline
                      accessibilityLabel="Edit memory"
                      selectionColor={palette.accent}
                      style={[...inputStyle, styles.inputTall]}
                    />
                    <View style={styles.actions}>
                      <Pressable
                        onPress={() => void save(memory)}
                        disabled={busyId === memory.id}
                        accessibilityRole="button"
                        accessibilityLabel="Save memory"
                        accessibilityState={{ disabled: busyId === memory.id }}
                        style={withPressed(
                          [styles.primaryPill, { backgroundColor: palette.accent }],
                          busyId === memory.id
                        )}
                      >
                        <Text style={[typography.label, { color: palette.accentContrast }]}>
                          {busyId === memory.id ? "Saving…" : "Save"}
                        </Text>
                      </Pressable>
                      <Pressable
                        onPress={() => setEditingId(null)}
                        accessibilityRole="button"
                        accessibilityLabel="Cancel editing memory"
                        style={withPressed(styles.textAction)}
                      >
                        <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>
                          Cancel
                        </Text>
                      </Pressable>
                    </View>
                  </>
                ) : (
                  <>
                    <Text selectable style={[typography.body, { color: palette.onSurface }]}>
                      {memory.text}
                    </Text>
                    <View style={styles.cardHeadRow}>
                      <Text
                        style={[typography.caption, styles.flexText, { color: palette.onSurfaceMuted }]}
                      >
                        {relativeTime(memory.updatedAt ?? memory.createdAt)}
                        {memory.tags.length > 0 ? " · " + memory.tags.join(", ") : ""}
                        {memory.source ? " · " + memory.source : ""}
                      </Text>
                      <Pressable
                        onPress={() => {
                          setEditingId(memory.id);
                          setDraft(memory.text);
                          setError(null);
                        }}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel="Edit memory"
                        style={withPressed(styles.iconButton)}
                      >
                        <Icon name="pencil" size={17} color={palette.onSurfaceMuted} />
                      </Pressable>
                      <Pressable
                        onPress={() => remove(memory)}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel="Forget this memory"
                        style={withPressed(styles.iconButton)}
                      >
                        <Icon name="trash" size={17} color={palette.onSurfaceMuted} />
                      </Pressable>
                    </View>
                  </>
                )}
              </View>
            ))
          )}

          <View style={styles.sectionHead}>
            <Eyebrow>PEOPLE</Eyebrow>
            <Pressable
              onPress={() => openPersonEditor("new")}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Add a person"
              style={withPressed(styles.textAction)}
            >
              <Text style={[typography.label, { color: palette.accent }]}>Add person</Text>
            </Pressable>
          </View>
          {loader.data?.peopleError ? (
            <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
              Couldn't load people: {loader.data.peopleError}
            </Text>
          ) : null}
          {editingPerson ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
              ]}
            >
              <TextInput
                value={personName}
                onChangeText={setPersonName}
                placeholder="Name"
                placeholderTextColor={palette.onSurfaceMuted}
                selectionColor={palette.accent}
                accessibilityLabel="Person name"
                style={inputStyle}
              />
              <TextInput
                value={personRelationship}
                onChangeText={setPersonRelationship}
                placeholder="Relationship, e.g. sister, manager (optional)"
                placeholderTextColor={palette.onSurfaceMuted}
                selectionColor={palette.accent}
                accessibilityLabel="Relationship"
                style={inputStyle}
              />
              <TextInput
                value={personNotes}
                onChangeText={setPersonNotes}
                placeholder="Notes blud should remember about them"
                placeholderTextColor={palette.onSurfaceMuted}
                selectionColor={palette.accent}
                multiline
                accessibilityLabel="Notes about this person"
                style={[...inputStyle, styles.inputTall]}
              />
              <View style={styles.actions}>
                <Pressable
                  onPress={() => void savePerson()}
                  disabled={personBusy}
                  accessibilityRole="button"
                  accessibilityLabel="Save person"
                  accessibilityState={{ disabled: personBusy }}
                  style={withPressed(
                    [styles.primaryPill, { backgroundColor: palette.accent }],
                    personBusy
                  )}
                >
                  <Text style={[typography.label, { color: palette.accentContrast }]}>
                    {personBusy ? "Saving…" : "Save"}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => setEditingPerson(null)}
                  accessibilityRole="button"
                  accessibilityLabel="Cancel editing person"
                  style={withPressed(styles.textAction)}
                >
                  <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>Cancel</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
          {(loader.data?.people ?? []).length === 0 && !editingPerson ? (
            <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
              No people saved yet.
            </Text>
          ) : (
            (loader.data?.people ?? []).map((person) => (
              <View
                key={person.id}
                style={[
                  styles.listCard,
                  shadows.card,
                  { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                ]}
              >
                <View
                  style={[
                    styles.iconWell,
                    { backgroundColor: palette.surfaceInset, borderColor: palette.border }
                  ]}
                >
                  <Icon name="users" size={20} color={palette.onSurface} />
                </View>
                <View style={styles.flexText}>
                  <Text numberOfLines={1} style={[typography.row, { color: palette.onSurface }]}>
                    {person.name}
                    {person.relationship ? (
                      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                        {" · " + person.relationship}
                      </Text>
                    ) : null}
                  </Text>
                  <Text numberOfLines={2} style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                    {person.notes || "No notes yet."}
                  </Text>
                </View>
                <Pressable
                  onPress={() => openPersonEditor(person)}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel={"Edit " + person.name}
                  style={withPressed(styles.iconButton)}
                >
                  <Icon name="pencil" size={17} color={palette.onSurfaceMuted} />
                </Pressable>
                <Pressable
                  onPress={() => removePerson(person)}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel={"Forget " + person.name}
                  style={withPressed(styles.iconButton)}
                >
                  <Icon name="trash" size={17} color={palette.onSurfaceMuted} />
                </Pressable>
              </View>
            ))
          )}
        </>
      )}
    </Shell>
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
  scroll: { flex: 1 },
  content: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.sm,
    paddingBottom: spacing.lg,
    gap: spacing.sm
  },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingVertical: spacing.md },
  errorRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: spacing.xs },
  errorText: { flexShrink: 1 },
  textAction: { minHeight: 36, justifyContent: "center", paddingHorizontal: spacing.sm },
  note: { paddingVertical: 2 },
  eyebrow: { letterSpacing: 1, marginTop: spacing.md, marginBottom: 2 },
  sectionHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: spacing.md
  },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.lg,
    padding: spacing.md,
    gap: spacing.sm
  },
  listCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.lg,
    padding: spacing.md,
    minHeight: 64
  },
  cardHeadRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  flexText: { flex: 1, gap: 2 },
  iconWell: {
    width: 44,
    height: 44,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center"
  },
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
  search: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    minHeight: 48
  },
  searchInput: { flex: 1, paddingVertical: spacing.sm },
  input: {
    minHeight: 48,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    padding: spacing.md
  },
  inputTall: { minHeight: 96, textAlignVertical: "top" },
  actions: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  primaryPill: {
    minHeight: 44,
    minWidth: 96,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.xl
  },
  artifactEditor: {
    minHeight: 220,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.sm,
    textAlignVertical: "top"
  },
  codeWell: { borderRadius: radii.sm },
  codeText: {
    fontFamily: MONO,
    fontSize: 13,
    lineHeight: 19,
    padding: spacing.md,
    borderRadius: radii.sm
  },
});
