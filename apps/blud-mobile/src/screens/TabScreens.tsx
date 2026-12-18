/**
 * The four tab surfaces beside Main chat, each backed by a real
 * runtime API:
 *
 *   Library — artifacts blud made (documents/apps/charts) with a text
 *             viewer, plus projects (name + instructions, full CRUD).
 *   Goals   — goals and todos blud tracks (read here; created in web
 *             chat, where the tools live — on-device chat has none).
 *   Code    — the workspace file tree, file viewer/editor, and search.
 *   Memory  — what blud remembers, editable and deletable here.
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

import { Icon, type IconName } from "../components/Icon";
import { MascotAvatar } from "../components/Mascot";
import { withPressed } from "../components/pressable";
import {
  useRuntimeApi,
  type ArtifactEntry,
  type GoalEntry,
  type MemoryEntry,
  type ProjectEntry,
  type TodoEntry,
  type WorkspaceEntry
} from "../lib/api";
import { describeError, formatError } from "../lib/errors";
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

/** Load-on-mount + pull-to-refresh state shared by the four screens. */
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

const KIND_LABEL: Record<ArtifactEntry["kind"], string> = {
  document: "Documents",
  app: "Apps",
  chart: "Charts"
};
const KIND_ICON: Record<ArtifactEntry["kind"], IconName> = {
  document: "file",
  app: "sparkle",
  chart: "activity"
};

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
  const [artifactError, setArtifactError] = useState<string | null>(null);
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
      setArtifactError(null);
      try {
        const result = await api.artifactContent(artifact.path);
        setArtifactText(result.content + (result.truncated ? "\n\n… (truncated)" : ""));
      } catch (caught) {
        setArtifactError(formatError(describeError(caught)));
      }
    },
    [api]
  );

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
    return (Object.keys(KIND_LABEL) as ArtifactEntry["kind"][])
      .map((kind) => ({ kind, items: artifacts.filter((item) => item.kind === kind) }))
      .filter((group) => group.items.length > 0);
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
                <Text
                  numberOfLines={1}
                  style={[typography.row, styles.flexText, { color: palette.onSurface }]}
                >
                  {openArtifact.name}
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
                {openArtifact.path} · {formatBytes(openArtifact.size)} ·{" "}
                {relativeTime(openArtifact.updatedAt)}
              </Text>
              {artifactText === null && !artifactError ? (
                <Loading label="Loading preview…" />
              ) : artifactError ? (
                <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                  {artifactError} Apps and binary files preview in the web console.
                </Text>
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
                  </Text>
                </ScrollView>
              )}
            </View>
          ) : null}

          {grouped.length === 0 ? (
            <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
              Nothing here yet. Documents, apps and charts blud makes for you on the server land
              in your library.
            </Text>
          ) : (
            grouped.map((group) => (
              <View key={group.kind}>
                <Eyebrow>{KIND_LABEL[group.kind].toUpperCase()}</Eyebrow>
                {group.items.map((artifact) => (
                  <Pressable
                    key={artifact.path}
                    onPress={() => void viewArtifact(artifact)}
                    accessibilityRole="button"
                    accessibilityLabel={"Preview " + artifact.name}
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
                      <Icon name={KIND_ICON[artifact.kind]} size={20} color={palette.onSurface} />
                    </View>
                    <View style={styles.flexText}>
                      <Text numberOfLines={1} style={[typography.row, { color: palette.onSurface }]}>
                        {artifact.name}
                      </Text>
                      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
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
  const loader = useLoader(
    useCallback(
      () =>
        api
          ? Promise.all([api.goals(), api.todos()]).then(([goals, todos]) => ({ goals, todos }))
          : null,
      [api]
    )
  );

  const goalCard = (goal: GoalEntry) => {
    const latest = goal.progress?.[goal.progress.length - 1];
    return (
      <View
        key={goal.id}
        style={[
          styles.card,
          shadows.card,
          { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
        ]}
      >
        <View style={styles.cardHeadRow}>
          <Text style={[typography.row, styles.flexText, { color: palette.onSurface }]}>
            {goal.title}
          </Text>
          <View
            style={[
              styles.statusPill,
              {
                backgroundColor: goal.status === "active" ? palette.bubbleUser : palette.surfaceInset,
                borderColor: palette.border
              }
            ]}
          >
            <Text
              style={[
                typography.label,
                { color: goal.status === "active" ? palette.onBubbleUser : palette.onSurfaceMuted }
              ]}
            >
              {goal.status === "active" ? "Active" : goal.status === "done" ? "Done" : "Paused"}
            </Text>
          </View>
        </View>
        {goal.why ? (
          <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>{goal.why}</Text>
        ) : null}
        <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
          {goal.targetDate ? "Target " + goal.targetDate : "No target date"}
          {goal.updatedAt ? " · updated " + relativeTime(goal.updatedAt) : ""}
        </Text>
        {latest ? (
          <Text style={[typography.body, { color: palette.onSurface }]}>
            Latest: {latest.note}{" "}
            <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
              ({relativeTime(latest.at)})
            </Text>
          </Text>
        ) : null}
      </View>
    );
  };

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
      ) : loader.data === null && !loader.error ? (
        <Loading label="Loading goals…" />
      ) : (
        <>
          {loader.error ? <ErrorRow message={loader.error} onRetry={() => void loader.reload()} /> : null}
          <Eyebrow>GOALS</Eyebrow>
          {(loader.data?.goals ?? []).length === 0 ? (
            <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
              No goals yet. Goals are created when you chat with blud on the web, where its tools
              live — replies on this phone run on-device without them. They'll show up here with
              their progress.
            </Text>
          ) : (
            (loader.data?.goals ?? []).map(goalCard)
          )}
          <Eyebrow>TO-DOS</Eyebrow>
          {(loader.data?.todos ?? []).length === 0 ? (
            <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
              No to-dos tracked right now.
            </Text>
          ) : (
            (loader.data?.todos ?? []).map(todoRow)
          )}
        </>
      )}
    </Shell>
  );
}

/* ------------------------------------------------------------------ */
/* Code                                                                */
/* ------------------------------------------------------------------ */

export function CodeScreen(props: TabScreenProps) {
  const { palette } = useTheme();
  const api = useRuntimeApi();
  const [path, setPath] = useState("");
  const loader = useLoader(
    useCallback(() => (api ? api.workspaceTree(path) : null), [api, path])
  );
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [fileText, setFileText] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<{ path: string; line: number; text: string }[] | null>(null);
  const [searching, setSearching] = useState(false);

  const viewFile = useCallback(
    async (filePath: string) => {
      if (!api) return;
      setOpenFile(filePath);
      setFileText(null);
      setFileError(null);
      setEditing(false);
      setSavedNote(null);
      try {
        const file = await api.workspaceFile(filePath);
        setFileText(file.content);
        setDraft(file.content);
      } catch (caught) {
        setFileError(formatError(describeError(caught)));
      }
    },
    [api]
  );

  const saveFile = useCallback(async () => {
    if (!api || !openFile || saving) return;
    setSaving(true);
    setFileError(null);
    try {
      await api.saveWorkspaceFile(openFile, draft);
      setFileText(draft);
      setEditing(false);
      setSavedNote("Saved.");
      await loader.reload();
    } catch (caught) {
      setFileError(formatError(describeError(caught)));
    } finally {
      setSaving(false);
    }
  }, [api, draft, loader, openFile, saving]);

  const runSearch = useCallback(async () => {
    if (!api || !query.trim() || searching) return;
    setSearching(true);
    setFileError(null);
    try {
      const result = await api.workspaceSearch(query.trim());
      setMatches(result.matches);
    } catch (caught) {
      setFileError(formatError(describeError(caught)));
      setMatches([]);
    } finally {
      setSearching(false);
    }
  }, [api, query, searching]);

  const crumbs = path ? path.split("/") : [];
  const entries: WorkspaceEntry[] = loader.data?.entries ?? [];

  return (
    <Shell title="Code" {...props} refreshing={loader.refreshing} onRefresh={loader.refresh}>
      {!api ? (
        <NoRuntime what="your workspace" />
      ) : (
        <>
          <Text style={[typography.caption, styles.note, { color: palette.onSurfaceMuted }]}>
            Your workspace on the server — the same files blud's coding tools use on the web.
          </Text>
          <View
            style={[styles.search, { backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
          >
            <Icon name="search" size={16} color={palette.onSurfaceMuted} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              onSubmitEditing={() => void runSearch()}
              placeholder="Search workspace files"
              placeholderTextColor={palette.onSurfaceMuted}
              selectionColor={palette.accent}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              accessibilityLabel="Search workspace files"
              style={[typography.body, styles.searchInput, { color: palette.onSurface }]}
            />
            {matches !== null || query.length > 0 ? (
              <Pressable
                onPress={() => {
                  setQuery("");
                  setMatches(null);
                }}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Clear search"
                style={withPressed(styles.iconButton)}
              >
                <Icon name="close" size={16} color={palette.onSurfaceMuted} />
              </Pressable>
            ) : null}
          </View>
          {searching ? <Loading label="Searching…" /> : null}
          {matches !== null && !searching ? (
            matches.length === 0 ? (
              <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
                No matches for “{query.trim()}”.
              </Text>
            ) : (
              matches.slice(0, 60).map((match, index) => (
                <Pressable
                  key={match.path + ":" + match.line + ":" + index}
                  onPress={() => void viewFile(match.path)}
                  accessibilityRole="button"
                  accessibilityLabel={"Open " + match.path + " line " + match.line}
                  style={withPressed(styles.matchRow)}
                >
                  <Text numberOfLines={1} style={[typography.caption, { color: palette.accent }]}>
                    {match.path}:{match.line}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[styles.codeTextSmall, { color: palette.onSurface }]}
                  >
                    {match.text.trim()}
                  </Text>
                </Pressable>
              ))
            )
          ) : null}

          {openFile ? (
            <View
              style={[
                styles.card,
                shadows.card,
                { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
              ]}
            >
              <View style={styles.cardHeadRow}>
                <Text
                  numberOfLines={1}
                  style={[typography.row, styles.flexText, { color: palette.onSurface }]}
                >
                  {openFile}
                </Text>
                {fileText !== null && !editing ? (
                  <Pressable
                    onPress={() => setEditing(true)}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={"Edit " + openFile}
                    style={withPressed(styles.iconButton)}
                  >
                    <Icon name="pencil" size={17} color={palette.onSurfaceMuted} />
                  </Pressable>
                ) : null}
                <Pressable
                  onPress={() => setOpenFile(null)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Close file"
                  style={withPressed(styles.iconButton)}
                >
                  <Icon name="close" size={18} color={palette.onSurfaceMuted} />
                </Pressable>
              </View>
              {fileError ? (
                <Text style={[typography.body, { color: palette.danger }]}>{fileError}</Text>
              ) : null}
              {savedNote && !editing ? (
                <Text style={[typography.label, { color: palette.live }]}>{savedNote}</Text>
              ) : null}
              {fileText === null && !fileError ? (
                <Loading label="Loading file…" />
              ) : editing ? (
                <>
                  <TextInput
                    value={draft}
                    onChangeText={setDraft}
                    multiline
                    autoCapitalize="none"
                    autoCorrect={false}
                    accessibilityLabel={"Editing " + openFile}
                    style={[
                      styles.codeEditor,
                      {
                        color: palette.onSurface,
                        backgroundColor: palette.surfaceInset,
                        borderColor: palette.border
                      }
                    ]}
                  />
                  <View style={styles.actions}>
                    <Pressable
                      onPress={() => void saveFile()}
                      disabled={saving}
                      accessibilityRole="button"
                      accessibilityLabel="Save file"
                      accessibilityState={{ disabled: saving }}
                      style={withPressed([styles.primaryPill, { backgroundColor: palette.accent }], saving)}
                    >
                      <Text style={[typography.label, { color: palette.accentContrast }]}>
                        {saving ? "Saving…" : "Save"}
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={() => {
                        setDraft(fileText ?? "");
                        setEditing(false);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel="Cancel editing"
                      style={withPressed(styles.textAction)}
                    >
                      <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>
                        Cancel
                      </Text>
                    </Pressable>
                  </View>
                </>
              ) : fileText !== null ? (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.codeWell}>
                  <Text
                    selectable
                    style={[
                      styles.codeText,
                      { color: palette.onSurface, backgroundColor: palette.surfaceInset }
                    ]}
                  >
                    {fileText.length > 0 ? fileText : "(empty file)"}
                  </Text>
                </ScrollView>
              ) : null}
            </View>
          ) : null}

          <View style={styles.crumbs}>
            <Pressable
              onPress={() => setPath("")}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Workspace root"
              style={withPressed(styles.textAction)}
            >
              <Text
                style={[
                  typography.label,
                  { color: path ? palette.accent : palette.onSurface }
                ]}
              >
                workspace
              </Text>
            </Pressable>
            {crumbs.map((crumb, index) => (
              <View key={index} style={styles.crumb}>
                <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>/</Text>
                <Pressable
                  onPress={() => setPath(crumbs.slice(0, index + 1).join("/"))}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel={"Open folder " + crumb}
                  style={withPressed(styles.textAction)}
                >
                  <Text
                    style={[
                      typography.label,
                      {
                        color:
                          index === crumbs.length - 1 ? palette.onSurface : palette.accent
                      }
                    ]}
                  >
                    {crumb}
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>

          {loader.data === null && !loader.error ? (
            <Loading label="Loading files…" />
          ) : loader.error ? (
            <ErrorRow message={loader.error} onRetry={() => void loader.reload()} />
          ) : entries.length === 0 ? (
            <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>
              This folder is empty.
            </Text>
          ) : (
            entries.map((entry) => (
              <Pressable
                key={entry.path}
                onPress={() => {
                  if (entry.type === "dir") setPath(entry.path);
                  else if (entry.type === "file") void viewFile(entry.path);
                }}
                disabled={entry.type !== "dir" && entry.type !== "file"}
                accessibilityRole="button"
                accessibilityLabel={
                  (entry.type === "dir" ? "Open folder " : "Open file ") + entry.name
                }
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
                  <Icon
                    name={entry.type === "dir" ? "folder" : "file"}
                    size={20}
                    color={palette.onSurface}
                  />
                </View>
                <View style={styles.flexText}>
                  <Text numberOfLines={1} style={[typography.row, { color: palette.onSurface }]}>
                    {entry.name}
                  </Text>
                  <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                    {entry.type === "dir"
                      ? "Folder"
                      : formatBytes(entry.size) + " · " + relativeTime(entry.modifiedAt)}
                  </Text>
                </View>
                <Icon name="chevron" size={16} color={palette.onSurfaceMuted} />
              </Pressable>
            ))
          )}
          {loader.data?.truncated ? (
            <Text style={[typography.caption, styles.note, { color: palette.onSurfaceMuted }]}>
              Showing the first entries only — this folder is large.
            </Text>
          ) : null}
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
  const loader = useLoader(useCallback(() => (api ? api.memories() : null), [api]));
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const visible = useMemo(() => {
    const memories = loader.data ?? [];
    const needle = query.trim().toLowerCase();
    if (!needle) return memories;
    return memories.filter(
      (memory) =>
        memory.text.toLowerCase().includes(needle) ||
        memory.tags.some((tag) => tag.toLowerCase().includes(needle))
    );
  }, [loader.data, query]);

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
            What blud remembers about you from chats on the server. Edit or forget anything here;
            new memories are saved during web chats.
          </Text>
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
  codeWell: { borderRadius: radii.sm },
  codeText: {
    fontFamily: MONO,
    fontSize: 13,
    lineHeight: 19,
    padding: spacing.md,
    borderRadius: radii.sm
  },
  codeTextSmall: { fontFamily: MONO, fontSize: 12, lineHeight: 17 },
  codeEditor: {
    fontFamily: MONO,
    fontSize: 13,
    lineHeight: 19,
    minHeight: 240,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    padding: spacing.md,
    textAlignVertical: "top"
  },
  crumbs: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", marginTop: spacing.sm },
  crumb: { flexDirection: "row", alignItems: "center" },
  matchRow: { paddingVertical: 6, paddingHorizontal: spacing.sm, borderRadius: radii.sm, gap: 1 }
});
