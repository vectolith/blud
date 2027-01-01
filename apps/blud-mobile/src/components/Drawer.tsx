/**
 * The slide-over drawer: the blud wordmark, the tabs, connectors with
 * their real status, settings, and every chat grouped by date. The
 * bottom row is settings / search / new chat; search filters the chat
 * list in place. Nothing here is decorative — each row opens the
 * surface it names, and the connector row shows the connection state
 * the runtime actually reports.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Alert,
  Animated,
  Dimensions,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useRuntimeApi, type SessionKind } from "../lib/api";
import { groupChatsByDate, loadChats, type ChatEntry } from "../lib/chats";
import { setChatMeta } from "../lib/chatMeta";
import { describeError, formatError } from "../lib/errors";
import { removeCachedSession } from "../lib/cache";
import { deleteLocalSession } from "../lib/localSessions";
import { useRuntime } from "../lib/runtime";
import { elapsedLabel, useNow, type ConnectionState, type WorkingState } from "../lib/status";
import { relativeTime } from "../lib/time";
import { useTheme } from "../theme/theme";
import { radii, shadows, spacing, typography } from "../theme/tokens";
import { Icon, type IconName } from "./Icon";
import { MascotAvatar, useAssistantIdentity } from "./Mascot";
import { withPressed } from "./pressable";
import { TABS, type TabId } from "./TabBar";

export interface DrawerProps {
  open: boolean;
  activeTab: TabId;
  /** The chat currently open, highlighted in the list. */
  activeChatId?: string;
  working: WorkingState | null;
  connection: ConnectionState;
  onClose: () => void;
  onSelectTab: (tab: TabId) => void;
  onOpenChat: (sessionId: string, kind?: SessionKind, title?: string) => void;
  /** Start a new side chat (the main chat is the pinned row above). */
  onNewChat: () => void;
  onOpenSettings: () => void;
  onOpenConnectors: () => void;
}

type ConnectorStatus =
  | { state: "loading" }
  | { state: "connected"; login: string | null }
  | { state: "reconnect" }
  | { state: "disconnected" }
  | { state: "unknown" };

export function Drawer({
  open,
  activeTab,
  activeChatId,
  working,
  connection,
  onClose,
  onSelectTab,
  onOpenChat,
  onNewChat,
  onOpenSettings,
  onOpenConnectors
}: DrawerProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { client, session } = useRuntime();
  const api = useRuntimeApi();
  const identity = useAssistantIdentity();
  const email = session?.email ?? "";
  const now = useNow(open && working !== null);

  const width = Math.min(Dimensions.get("window").width * 0.84, 320);
  const progress = useRef(new Animated.Value(0)).current;
  const [mounted, setMounted] = useState(false);
  const [chats, setChats] = useState<ChatEntry[] | null>(null);
  const [mainError, setMainError] = useState<string | null>(null);
  const [ensuredMain, setEnsuredMain] = useState<ChatEntry | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [connector, setConnector] = useState<ConnectorStatus>({ state: "loading" });
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const searchRef = useRef<React.ElementRef<typeof TextInput>>(null);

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
          duration: open ? 240 : 200,
          useNativeDriver: true
        }).start(({ finished }) => {
          if (finished && !open) setMounted(false);
        });
      });
    return () => {
      cancelled = true;
    };
  }, [open, progress]);

  // Fresh data every open: chats and connector status are live facts,
  // not something to cache across a working reply.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void (async () => {
      // Get-or-create the pinned main chat so it always has a row;
      // failure is shown on that row, side chats still list.
      if (api) {
        try {
          const main = await api.ensureMainSession();
          if (!cancelled) {
            setMainError(null);
            // The session list hides empty sessions, so a brand-new
            // main chat may not be in it yet — keep the ensured row.
            if (main) {
              setEnsuredMain({
                id: main.id,
                serverId: main.id,
                title: main.title ?? "Main chat",
                updatedAt: main.updatedAt,
                messages: main.messages,
                source: "server",
                kind: "main",
                archived: false,
                tags: main.tags,
                pinned: main.pinned
              });
            }
          }
        } catch (caught) {
          if (!cancelled) setMainError(formatError(describeError(caught)));
        }
      }
      const result = await loadChats(client, email, api);
      if (cancelled) return;
      setChats(result.chats);
      setOffline(result.offline);
    })();
    if (client) {
      setConnector({ state: "loading" });
      void client
        .listConnections()
        .then((result) => {
          if (cancelled) return;
          const github = result.providers.find((provider) => provider.provider === "github");
          if (!github || !github.connected) setConnector({ state: "disconnected" });
          else if (github.stale || github.needsReconnect) setConnector({ state: "reconnect" });
          else setConnector({ state: "connected", login: github.login });
        })
        .catch(() => {
          if (!cancelled) setConnector({ state: "unknown" });
        });
    } else {
      setConnector({ state: "unknown" });
    }
    return () => {
      cancelled = true;
    };
  }, [api, client, email, open]);

  useEffect(() => {
    if (!open) {
      setRenamingId(null);
      setSearching(false);
      setQuery("");
    }
  }, [open]);

  const removeChat = useCallback(
    (entry: ChatEntry) => {
      if (entry.kind === "main") return; // The main chat is protected.
      Alert.alert(
        "Delete conversation?",
        "This removes it from this phone" + (entry.serverId ? " and from the server." : "."),
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Delete",
            style: "destructive",
            onPress: () => {
              void (async () => {
                if (entry.serverId && client) {
                  try {
                    await client.deleteSession(entry.serverId);
                  } catch {
                    Alert.alert(
                      "Couldn't delete",
                      "The server didn't confirm, so the conversation is kept here. Try again when you're back online."
                    );
                    return;
                  }
                }
                if (email) {
                  await deleteLocalSession(email, entry.id);
                  await removeCachedSession(email, entry.serverId ?? entry.id);
                  if (entry.serverId && entry.serverId !== entry.id) {
                    await removeCachedSession(email, entry.id);
                  }
                }
                setChats((current) => (current ?? []).filter((item) => item.id !== entry.id));
              })();
            }
          }
        ]
      );
    },
    [client, email]
  );


  const reloadChats = useCallback(async () => {
    const result = await loadChats(client, email, api);
    setChats(result.chats);
    setOffline(result.offline);
  }, [api, client, email]);

  const renameChat = useCallback(
    async (entry: ChatEntry) => {
      const title = renameDraft.trim();
      if (!title || entry.kind === "main") return;
      setChatError(null);
      try {
        if (entry.serverId && api) await api.renameSession(entry.serverId, title);
        if (email) {
          await setChatMeta(email, entry.id, { title });
          if (entry.serverId && entry.serverId !== entry.id) {
            await setChatMeta(email, entry.serverId, { title });
          }
        }
        setRenamingId(null);
        await reloadChats();
      } catch (caught) {
        setChatError("Couldn't rename: " + formatError(describeError(caught)));
      }
    },
    [api, email, reloadChats, renameDraft]
  );

  const archiveChat = useCallback(
    async (entry: ChatEntry, archived: boolean) => {
      if (entry.kind === "main") return;
      setChatError(null);
      try {
        if (entry.serverId && api) await api.archiveSession(entry.serverId, archived);
        if (email) {
          await setChatMeta(email, entry.id, { archived });
          if (entry.serverId && entry.serverId !== entry.id) {
            await setChatMeta(email, entry.serverId, { archived });
          }
        }
        await reloadChats();
      } catch (caught) {
        setChatError(
          "Couldn't " + (archived ? "archive" : "unarchive") + ": " +
            formatError(describeError(caught))
        );
      }
    },
    [api, email, reloadChats]
  );

  const chatMenu = useCallback(
    (entry: ChatEntry) => {
      if (entry.kind === "main") return;
      Alert.alert(entry.title, undefined, [
        {
          text: "Rename",
          onPress: () => {
            setRenamingId(entry.id);
            setRenameDraft(entry.title);
          }
        },
        {
          text: entry.pinned ? "Unpin" : "Pin",
          onPress: () => {
            if (entry.serverId && api) void api.setSessionPinned(entry.serverId, !entry.pinned).then(reloadChats).catch((e) => setChatError("Couldn't pin: " + formatError(describeError(e))));
          }
        },
        {
          text: "Edit tags",
          onPress: () => {
            if (!entry.serverId || !api) { setChatError("Tags need a server chat."); return; }
            Alert.prompt("Tags", "Comma separated, up to 8", (value) => {
              const tags = (value ?? "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 8);
              void api.setSessionTags(entry.serverId as string, tags).then(reloadChats).catch((e) => setChatError("Couldn't save tags: " + formatError(describeError(e))));
            }, "plain-text", entry.tags.join(", "));
          }
        },
        entry.archived
          ? { text: "Unarchive", onPress: () => void archiveChat(entry, false) }
          : { text: "Archive", onPress: () => void archiveChat(entry, true) },
        { text: "Delete", style: "destructive", onPress: () => removeChat(entry) },
        { text: "Cancel", style: "cancel" }
      ]);
    },
    [api, archiveChat, reloadChats, removeChat]
  );

  const mainChat = useMemo(
    () => (chats ?? []).find((chat) => chat.kind === "main") ?? ensuredMain,
    [chats, ensuredMain]
  );
  const archivedChats = useMemo(
    () => (chats ?? []).filter((chat) => chat.kind === "side" && chat.archived),
    [chats]
  );

  const groups = useMemo(() => {
    if (!chats) return [];
    const needle = query.trim().toLowerCase();
    const side = chats.filter((chat) => chat.kind === "side" && !chat.archived);
    const visible = needle
      ? side.filter((chat) => chat.title.toLowerCase().includes(needle) || chat.tags.some((t) => t.toLowerCase().includes(needle)))
      : side;
    return groupChatsByDate(visible.slice(0, 80));
  }, [chats, query]);

  if (!mounted) return null;

  const connectorText =
    connector.state === "connected"
      ? connector.login
        ? "GitHub · " + connector.login
        : "GitHub · Connected"
      : connector.state === "reconnect"
        ? "GitHub · Needs reconnect"
        : connector.state === "disconnected"
          ? "GitHub · Not connected"
          : connector.state === "loading"
            ? "GitHub · Checking…"
            : "GitHub · Status unavailable";

  const statusText = working
    ? "Working · " + working.activity + " · " + elapsedLabel(working.startedAt, now)
    : connection === "connected"
      ? "Connected"
      : connection === "checking"
        ? "Connecting…"
        : "On-device only";

  const row = (
    key: string,
    icon: IconName,
    label: string,
    detail: string | null,
    selected: boolean,
    onPress: () => void,
    accessibilityLabel?: string
  ) => (
    <Pressable
      key={key}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected }}
      style={withPressed([
        styles.row,
        selected ? { backgroundColor: palette.selectedPill } : null
      ])}
    >
      <Icon name={icon} size={20} color={selected ? palette.onSurface : palette.onSurfaceMuted} />
      <View style={styles.rowText}>
        <Text
          numberOfLines={1}
          style={[typography.row, { color: palette.onSurface, fontWeight: selected ? "700" : "500" }]}
        >
          {label}
        </Text>
        {detail ? (
          <Text numberOfLines={1} style={[typography.caption, { color: palette.onSurfaceMuted }]}>
            {detail}
          </Text>
        ) : null}
      </View>
      {key === "main" && working ? (
        <View style={[styles.liveDot, { backgroundColor: palette.live }]} />
      ) : null}
    </Pressable>
  );

  return (
    <View style={styles.overlay} pointerEvents={open ? "auto" : "none"}>
      <Animated.View
        style={[styles.scrim, { backgroundColor: palette.scrim, opacity: progress }]}
      >
        <Pressable
          style={styles.scrimPress}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close menu"
        />
      </Animated.View>
      <Animated.View
        accessibilityViewIsModal
        style={[
          styles.panel,
          shadows.sheet,
          {
            width,
            backgroundColor: palette.surface,
            borderColor: palette.border,
            paddingTop: insets.top + spacing.md,
            transform: [
              {
                translateX: progress.interpolate({
                  inputRange: [0, 1],
                  outputRange: [-width - 24, 0]
                })
              }
            ]
          }
        ]}
      >
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          <Text style={[typography.wordmark, { color: palette.onSurface }]}>{identity.name}</Text>
          <View style={styles.statusRow} accessibilityLiveRegion="polite">
            <View
              style={[
                styles.liveDot,
                {
                  backgroundColor:
                    working || connection === "connected" ? palette.live : palette.onSurfaceMuted
                }
              ]}
            />
            <Text numberOfLines={1} style={[typography.caption, { color: palette.onSurfaceMuted }]}>
              {statusText}
              {email ? " · " + email : ""}
            </Text>
          </View>

          <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
            TABS
          </Text>
          {TABS.map((tab) =>
            row(tab.id, tab.icon, tab.label, null, tab.id === activeTab, () => onSelectTab(tab.id))
          )}

          <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
            MORE
          </Text>
          {row(
            "connectors",
            "github",
            "Connectors",
            connectorText,
            false,
            onOpenConnectors,
            "Connectors. " + connectorText + ". Opens the connectors catalog."
          )}
          {row("settings", "settings", "Settings", null, false, onOpenSettings)}

          <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
            MAIN CHAT
          </Text>
          {chats === null ? (
            <Text style={[typography.body, styles.empty, { color: palette.onSurfaceMuted }]}>
              Loading chats…
            </Text>
          ) : mainChat ? (
            <Pressable
              onPress={() => onOpenChat(mainChat.id, "main", mainChat.title)}
              accessibilityRole="button"
              accessibilityLabel={"Open main chat: " + mainChat.title}
              accessibilityHint="Pinned. The main chat can't be renamed, archived or deleted"
              accessibilityState={{ selected: mainChat.id === activeChatId }}
              style={withPressed([
                styles.chatRow,
                mainChat.id === activeChatId
                  ? { backgroundColor: palette.selectedPill }
                  : null
              ])}
            >
              <MascotAvatar size={32} />
              <View style={styles.rowText}>
                <Text
                  numberOfLines={1}
                  style={[
                    typography.row,
                    {
                      color: palette.onSurface,
                      fontWeight: mainChat.id === activeChatId ? "700" : "600"
                    }
                  ]}
                >
                  Main chat
                </Text>
                <Text numberOfLines={1} style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                  {mainChat.title !== "Main chat" ? mainChat.title + " · " : ""}
                  {relativeTime(mainChat.updatedAt)}
                </Text>
              </View>
              <Icon name="pin" size={16} color={palette.onSurfaceMuted} />
            </Pressable>
          ) : (
            <Text style={[typography.body, styles.empty, { color: palette.onSurfaceMuted }]}>
              {!api
                ? "No runtime is configured, so there's no main chat yet. Side chats on this phone still work."
                : mainError
                  ? "Couldn't load the main chat: " + mainError
                  : "Main chat unavailable right now. Reopen the menu to retry."}
            </Text>
          )}

          <View style={styles.sectionHead}>
            <Text
              style={[typography.eyebrow, styles.eyebrowInline, { color: palette.onSurfaceMuted }]}
            >
              {offline ? "SIDE CHATS · OFFLINE" : "SIDE CHATS"}
            </Text>
            <Pressable
              onPress={onNewChat}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="New side chat"
              style={withPressed(styles.textAction)}
            >
              <Text style={[typography.label, { color: palette.accent }]}>New side chat</Text>
            </Pressable>
          </View>
          {chatError ? (
            <Text
              accessibilityLiveRegion="polite"
              style={[typography.body, styles.empty, { color: palette.danger }]}
            >
              {chatError}
            </Text>
          ) : null}
          {chats === null ? null : groups.length === 0 ? (
            <Text style={[typography.body, styles.empty, { color: palette.onSurfaceMuted }]}>
              {query.trim()
                ? "No side chats match “" + query.trim() + "”."
                : "No side chats yet. Start one with New side chat."}
            </Text>
          ) : (
            groups.map((group) => (
              <View key={group.label}>
                <Text
                  style={[typography.caption, styles.groupLabel, { color: palette.onSurfaceMuted }]}
                >
                  {group.label}
                </Text>
                {group.chats.map((chat) => {
                  const selected = chat.id === activeChatId;
                  if (renamingId === chat.id) {
                    return (
                      <View key={chat.id} style={styles.renameRow}>
                        <TextInput
                          value={renameDraft}
                          onChangeText={setRenameDraft}
                          autoFocus
                          returnKeyType="done"
                          onSubmitEditing={() => void renameChat(chat)}
                          accessibilityLabel={"Rename side chat " + chat.title}
                          selectionColor={palette.accent}
                          style={[
                            typography.body,
                            styles.renameInput,
                            {
                              color: palette.onSurface,
                              backgroundColor: palette.surfaceInset,
                              borderColor: palette.border
                            }
                          ]}
                        />
                        <Pressable
                          onPress={() => void renameChat(chat)}
                          hitSlop={6}
                          accessibilityRole="button"
                          accessibilityLabel="Save chat name"
                          style={withPressed(styles.textAction)}
                        >
                          <Text style={[typography.label, { color: palette.accent }]}>Save</Text>
                        </Pressable>
                        <Pressable
                          onPress={() => setRenamingId(null)}
                          hitSlop={6}
                          accessibilityRole="button"
                          accessibilityLabel="Cancel renaming"
                          style={withPressed(styles.textAction)}
                        >
                          <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>
                            Cancel
                          </Text>
                        </Pressable>
                      </View>
                    );
                  }
                  return (
                    <Pressable
                      key={chat.id}
                      onPress={() => onOpenChat(chat.id, "side", chat.title)}
                      onLongPress={() => chatMenu(chat)}
                      accessibilityRole="button"
                      accessibilityLabel={"Open side chat: " + chat.title}
                      accessibilityHint="Long press to rename, archive or delete"
                      accessibilityState={{ selected }}
                      style={withPressed([
                        styles.chatRow,
                        selected ? { backgroundColor: palette.selectedPill } : null
                      ])}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          typography.row,
                          styles.chatTitle,
                          { color: palette.onSurface, fontWeight: selected ? "700" : "500" }
                        ]}
                      >
                        {(chat.pinned ? "📌 " : "") + chat.title + (chat.tags.length ? "  · " + chat.tags.map((t) => "#" + t).join(" ") : "")}
                      </Text>
                      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                        {relativeTime(chat.updatedAt)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ))
          )}

          {archivedChats.length > 0 ? (
            <>
              <Pressable
                onPress={() => setShowArchived((current) => !current)}
                accessibilityRole="button"
                accessibilityLabel={
                  (showArchived ? "Hide" : "Show") + " archived side chats (" + archivedChats.length + ")"
                }
                accessibilityState={{ expanded: showArchived }}
                style={withPressed(styles.archivedHead)}
              >
                <Icon name="archive" size={16} color={palette.onSurfaceMuted} />
                <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>
                  Archived ({archivedChats.length})
                </Text>
                <Icon name="chevron" size={14} color={palette.onSurfaceMuted} />
              </Pressable>
              {showArchived
                ? archivedChats.map((chat) => (
                    <Pressable
                      key={chat.id}
                      onPress={() => onOpenChat(chat.id, "side", chat.title)}
                      onLongPress={() => chatMenu(chat)}
                      accessibilityRole="button"
                      accessibilityLabel={"Open archived side chat: " + chat.title}
                      accessibilityHint="Long press to rename, unarchive or delete"
                      style={withPressed(styles.chatRow)}
                    >
                      <Text
                        numberOfLines={1}
                        style={[typography.row, styles.chatTitle, { color: palette.onSurfaceMuted }]}
                      >
                        {(chat.pinned ? "📌 " : "") + chat.title + (chat.tags.length ? "  · " + chat.tags.map((t) => "#" + t).join(" ") : "")}
                      </Text>
                      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                        {relativeTime(chat.updatedAt)}
                      </Text>
                    </Pressable>
                  ))
                : null}
            </>
          ) : null}
        </ScrollView>

        <View
          style={[
            styles.bottomBar,
            { borderColor: palette.border, paddingBottom: Math.max(insets.bottom, spacing.md) }
          ]}
        >
          <Pressable
            onPress={onOpenSettings}
            accessibilityRole="button"
            accessibilityLabel="Settings"
            style={withPressed([
              styles.circle,
              { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
            ])}
          >
            <Icon name="settings" size={20} color={palette.onSurface} />
          </Pressable>
          {searching ? (
            <View
              style={[
                styles.searchPill,
                { backgroundColor: palette.surfaceInset, borderColor: palette.border }
              ]}
            >
              <Icon name="search" size={16} color={palette.onSurfaceMuted} />
              <TextInput
                ref={searchRef}
                value={query}
                onChangeText={setQuery}
                placeholder="Search chats"
                placeholderTextColor={palette.onSurfaceMuted}
                selectionColor={palette.accent}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="search"
                accessibilityLabel="Search chats"
                style={[typography.body, styles.searchInput, { color: palette.onSurface }]}
              />
              <Pressable
                onPress={() => {
                  setQuery("");
                  setSearching(false);
                }}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Close search"
                style={withPressed(styles.searchClear)}
              >
                <Icon name="close" size={16} color={palette.onSurfaceMuted} />
              </Pressable>
            </View>
          ) : (
            <Pressable
              onPress={() => {
                setSearching(true);
                setTimeout(() => searchRef.current?.focus(), 60);
              }}
              accessibilityRole="button"
              accessibilityLabel="Search chats"
              style={withPressed([
                styles.searchPill,
                styles.searchButton,
                { backgroundColor: palette.surfaceInset, borderColor: palette.border }
              ])}
            >
              <Icon name="search" size={16} color={palette.onSurfaceMuted} />
              <Text style={[typography.row, { color: palette.onSurfaceMuted }]}>Search</Text>
            </Pressable>
          )}
          <Pressable
            onPress={onNewChat}
            accessibilityRole="button"
            accessibilityLabel="New side chat"
            style={withPressed([styles.circle, { backgroundColor: palette.accent }])}
          >
            <Icon name="plus" size={21} color={palette.accentContrast} />
          </Pressable>
        </View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 40 },
  scrim: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
  scrimPress: { flex: 1 },
  panel: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderTopRightRadius: 24,
    borderBottomRightRadius: 24,
    overflow: "hidden"
  },
  scroll: { flex: 1 },
  content: { paddingHorizontal: spacing.lg, paddingBottom: spacing.lg },
  statusRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 },
  liveDot: { width: 8, height: 8, borderRadius: 4 },
  eyebrow: { letterSpacing: 1, marginTop: spacing.lg, marginBottom: spacing.xs },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 44,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 5
  },
  rowText: { flex: 1, gap: 1 },
  sectionHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: spacing.lg,
    marginBottom: spacing.xs,
    gap: spacing.sm
  },
  eyebrowInline: { letterSpacing: 1, flex: 1 },
  textAction: { minHeight: 36, justifyContent: "center", paddingHorizontal: spacing.sm, flexShrink: 0 },
  renameRow: { flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingHorizontal: spacing.sm },
  renameInput: {
    flex: 1,
    minHeight: 44,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md
  },
  archivedHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    minHeight: 44,
    paddingHorizontal: spacing.md,
    marginTop: spacing.md
  },
  groupLabel: { marginTop: spacing.sm, marginBottom: 2, paddingHorizontal: spacing.md },
  chatRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 44,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 6
  },
  chatTitle: { flex: 1 },
  empty: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  bottomBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md
  },
  circle: {
    width: 44,
    height: 44,
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center"
  },
  searchPill: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    minHeight: 44,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg
  },
  searchButton: { justifyContent: "flex-start" },
  searchInput: { flex: 1, paddingVertical: spacing.sm },
  searchClear: {
    width: 28,
    height: 28,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center"
  }
});
