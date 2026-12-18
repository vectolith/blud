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
import type { HomeSession } from "@blud/sdk";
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

import { groupChatsByDate, loadChats } from "../lib/chats";
import { removeCachedSession } from "../lib/cache";
import { deleteLocalSession } from "../lib/localSessions";
import { useRuntime } from "../lib/runtime";
import { elapsedLabel, useNow, type ConnectionState, type WorkingState } from "../lib/status";
import { relativeTime } from "../lib/time";
import { useTheme } from "../theme/theme";
import { radii, shadows, spacing, typography } from "../theme/tokens";
import { Icon, type IconName } from "./Icon";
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
  onOpenChat: (sessionId: string) => void;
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
  const email = session?.email ?? "";
  const now = useNow(open && working !== null);

  const width = Math.min(Dimensions.get("window").width * 0.86, 348);
  const progress = useRef(new Animated.Value(0)).current;
  const [mounted, setMounted] = useState(false);
  const [chats, setChats] = useState<HomeSession[] | null>(null);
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
    void loadChats(client, email).then((result) => {
      if (cancelled) return;
      setChats(result.chats);
      setOffline(result.offline);
    });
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
  }, [client, email, open]);

  useEffect(() => {
    if (!open) {
      setSearching(false);
      setQuery("");
    }
  }, [open]);

  const removeChat = useCallback(
    (entry: HomeSession) => {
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

  const groups = useMemo(() => {
    if (!chats) return [];
    const needle = query.trim().toLowerCase();
    const visible = needle
      ? chats.filter((chat) => chat.title.toLowerCase().includes(needle))
      : chats;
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
          <Text style={[typography.wordmark, { color: palette.onSurface }]}>blud</Text>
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
            {offline ? "CHATS · OFFLINE" : "CHATS"}
          </Text>
          {chats === null ? (
            <Text style={[typography.body, styles.empty, { color: palette.onSurfaceMuted }]}>
              Loading chats…
            </Text>
          ) : groups.length === 0 ? (
            <Text style={[typography.body, styles.empty, { color: palette.onSurfaceMuted }]}>
              {query.trim()
                ? "No chats match “" + query.trim() + "”."
                : "No chats yet. Start one with the + below."}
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
                  return (
                    <Pressable
                      key={chat.id}
                      onPress={() => onOpenChat(chat.id)}
                      onLongPress={() => removeChat(chat)}
                      accessibilityRole="button"
                      accessibilityLabel={"Open chat: " + chat.title}
                      accessibilityHint="Long press to delete"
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
                        {chat.title}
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
            accessibilityLabel="New chat"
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
  eyebrow: { letterSpacing: 1, marginTop: spacing.xl, marginBottom: spacing.sm },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 48,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 6
  },
  rowText: { flex: 1, gap: 1 },
  groupLabel: { marginTop: spacing.md, marginBottom: 2, paddingHorizontal: spacing.md },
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
    width: 48,
    height: 48,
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
    minHeight: 48,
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
