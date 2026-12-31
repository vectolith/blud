/**
 * Blud mobile shell.
 *
 * One state value routes between Main chat (home / conversation) and
 * the Library, Goals and Memory tabs; the drawer, profile sheet,
 * connectors hub and Settings are overlays that never unmount the
 * screen beneath them, so a half-typed message, the scroll position,
 * and a streaming reply all survive the round trip. The floating tab
 * pill sits under the composer and hides while the keyboard is open.
 * No navigation library: the app is shallow, has no deep links and no
 * history requirement yet, so typed state is smaller and plainer than
 * the dependency would be.
 *
 * The shell also owns live status: the conversation reports its
 * activity (thinking / replying / downloading), the shell clocks it
 * and checks the runtime's /healthz, and the header pill, drawer and
 * profile sheet all read that one measured state.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  BackHandler,
  Keyboard,
  Platform,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  View,
  useColorScheme
} from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";

import { Drawer } from "./src/components/Drawer";
import { AssistantIdentityProvider } from "./src/components/Mascot";
import { ProfileSheet } from "./src/components/ProfileSheet";
import { withPressed } from "./src/components/pressable";
import { TabBar, type TabId } from "./src/components/TabBar";
import { useRuntimeApi, type SessionKind } from "./src/lib/api";
import { setChatMeta } from "./src/lib/chatMeta";
import { RuntimeProvider, useRuntime } from "./src/lib/runtime";
import {
  elapsedLabel,
  useNow,
  type ConnectionState,
  type WorkingState
} from "./src/lib/status";
import { AuthScreen } from "./src/screens/AuthScreen";
import { ConnectorsScreen } from "./src/screens/ConnectorsScreen";
import { ConversationScreen } from "./src/screens/ConversationScreen";
import { HomeScreen } from "./src/screens/HomeScreen";
import { SettingsScreen } from "./src/screens/SettingsScreen";
import { GoalsScreen, LibraryScreen, MemoryScreen } from "./src/screens/TabScreens";
import { ThemeProvider, useTheme } from "./src/theme/theme";
import { palettes, radii, spacing, typography } from "./src/theme/tokens";

export type Route =
  | { name: "home" }
  | {
      name: "conversation";
      sessionId?: string;
      draft?: string;
      kind: SessionKind;
      title?: string;
      nonce: number;
    };

/**
 * A short settle-in for each screen: conversation slides in from the
 * right, Settings rises over what it covers, home just fades. Skipped
 * entirely when Reduce Motion is on.
 */
function ScreenTransition({ kind, children }: { kind: "fade" | "push" | "rise"; children: ReactNode }) {
  const progress = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    let cancelled = false;
    void AccessibilityInfo.isReduceMotionEnabled().catch(() => true).then((enabled) => {
      if (cancelled) return;
      if (enabled) {
        progress.setValue(1);
        return;
      }
      Animated.timing(progress, {
        toValue: 1,
        duration: kind === "fade" ? 160 : 220,
        useNativeDriver: true
      }).start();
    });
    return () => {
      cancelled = true;
    };
  }, [kind, progress]);
  const translate =
    kind === "push"
      ? { transform: [{ translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [28, 0] }) }] }
      : kind === "rise"
        ? { transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [36, 0] }) }] }
        : null;
  return <Animated.View style={[styles.root, { opacity: progress }, translate]}>{children}</Animated.View>;
}

function Shell() {
  const { palette, scheme } = useTheme();
  const insets = useSafeAreaInsets();
  const api = useRuntimeApi();
  const { session } = useRuntime();
  const [route, setRoute] = useState<Route>({ name: "home" });
  const [tab, setTab] = useState<TabId>("main");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [connectorsOpen, setConnectorsOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [working, setWorking] = useState<WorkingState | null>(null);
  const [connection, setConnection] = useState<ConnectionState>("checking");
  const nonceRef = useRef(0);
  const now = useNow(working !== null);

  const nextNonce = useCallback(() => {
    nonceRef.current += 1;
    return nonceRef.current;
  }, []);

  const goHome = useCallback(() => {
    setTab("main");
    setRoute({ name: "home" });
  }, []);
  const openSettings = useCallback(() => {
    setDrawerOpen(false);
    setProfileOpen(false);
    setSettingsOpen(true);
  }, []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const openDrawer = useCallback(() => setDrawerOpen(true), []);
  const openProfile = useCallback(() => setProfileOpen(true), []);

  const selectTab = useCallback(
    (next: TabId) => {
      setDrawerOpen(false);
      setProfileOpen(false);
      setConnectorsOpen(false);
      if (next === "main") {
        // Main chat from another tab lands on home; from inside a
        // conversation it is already selected and stays put.
        if (tab !== "main") goHome();
        else setTab("main");
        return;
      }
      setTab(next);
      setRoute({ name: "home" });
    },
    [goHome, tab]
  );

  const openChat = useCallback(
    (sessionId: string, kind: SessionKind = "side", title?: string) => {
      setDrawerOpen(false);
      setProfileOpen(false);
      setConnectorsOpen(false);
      setTab("main");
      setRoute({ name: "conversation", sessionId, kind, title, nonce: nextNonce() });
    },
    [nextNonce]
  );

  /** New side chat: registered on the server when reachable, local
      (and registered on first send) when not. Never the main chat. */
  const newChat = useCallback(() => {
    setDrawerOpen(false);
    setProfileOpen(false);
    setConnectorsOpen(false);
    setTab("main");
    const nonce = nextNonce();
    setRoute({ name: "conversation", kind: "side", nonce });
    if (api) {
      void api
        .createSession({ channel: "api", kind: "side" })
        .then(async (created) => {
          if (!created) return;
          if (session?.email) void setChatMeta(session.email, created.id, { kind: "side" });
          setRoute((current) =>
            current.name === "conversation" && current.nonce === nonce && !current.sessionId
              ? { ...current, sessionId: created.id }
              : current
          );
        })
        .catch(() => undefined);
    }
  }, [api, nextNonce, session?.email]);

  const startConversation = useCallback(
    (draft: string) => {
      setTab("main");
      setRoute({ name: "conversation", draft, kind: "side", nonce: nextNonce() });
    },
    [nextNonce]
  );

  // The conversation reports activity; the shell clocks the stretch so
  // "Thinking" becoming "Replying" keeps one honest elapsed time.
  const onWorkingChange = useCallback((activity: string | null) => {
    setWorking((current) => {
      if (activity === null) return null;
      if (current && current.activity === activity) return current;
      return { activity, startedAt: current?.startedAt ?? Date.now() };
    });
  }, []);

  // Measured connection state: /healthz answering is "Connected";
  // no runtime configured is "on-device", never a fake green dot.
  useEffect(() => {
    if (!api) {
      setConnection("on-device");
      return;
    }
    let cancelled = false;
    const check = () => {
      void api
        .health()
        .then(() => {
          if (!cancelled) setConnection("connected");
        })
        .catch(() => {
          if (!cancelled) setConnection("offline");
        });
    };
    check();
    const timer = setInterval(check, 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // Re-check when a status surface opens, so "Connected" is never stale.
  }, [api, drawerOpen, profileOpen]);

  // The tab pill hides while the keyboard is open.
  useEffect(() => {
    const showEvent = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const hideEvent = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
    const show = Keyboard.addListener(showEvent, () => setKeyboardOpen(true));
    const hide = Keyboard.addListener(hideEvent, () => setKeyboardOpen(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  // Android's back gesture closes the topmost overlay first, then
  // returns to Main chat, the way a stack would.
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (settingsOpen) closeSettings();
      else if (connectorsOpen) setConnectorsOpen(false);
      else if (profileOpen) setProfileOpen(false);
      else if (drawerOpen) setDrawerOpen(false);
      else if (route.name === "conversation" || tab !== "main") goHome();
      else return false;
      return true;
    });
    return () => subscription.remove();
  }, [closeSettings, connectorsOpen, drawerOpen, goHome, profileOpen, route.name, settingsOpen, tab]);

  const workingStatus = working
    ? "Working · " + working.activity + " · " + elapsedLabel(working.startedAt, now)
    : null;
  // Bottom dock: composer directly above the tab pill (4px here +
  // 4px tab wrap padding = 8px gap, like Muse); safe area when the
  // keyboard owns the bottom edge and the tab pill hides.
  const bottomPad = keyboardOpen ? Math.max(insets.bottom, spacing.md) : spacing.xs;
  const tabProps = { onOpenDrawer: openDrawer, onOpenProfile: openProfile };

  return (
    <AssistantIdentityProvider load={() => (api ? api.accountSettings() : null)}>
    <View style={[styles.root, { backgroundColor: palette.surface }]}>
      <StatusBar barStyle={scheme === "dark" ? "light-content" : "dark-content"} />
      <View style={styles.root}>
        {route.name === "home" ? (
          <ScreenTransition key="home" kind="fade">
            <HomeScreen
              onOpenSettings={openSettings}
              onOpenSession={openChat}
              onStartConversation={startConversation}
              onOpenDrawer={openDrawer}
              onOpenProfile={openProfile}
              onNewChat={newChat}
              onRunIdea={startConversation}
              bottomPad={bottomPad}
            />
          </ScreenTransition>
        ) : (
          <ScreenTransition key={"conversation-" + route.nonce} kind="push">
            <ConversationScreen
              sessionId={route.sessionId}
              draft={route.draft}
              kind={route.kind}
              title={route.title}
              onOpenSettings={openSettings}
              onOpenDrawer={openDrawer}
              onOpenProfile={openProfile}
              onNewChat={newChat}
              bottomPad={bottomPad}
              workingStatus={workingStatus}
              onWorkingChange={onWorkingChange}
            />
          </ScreenTransition>
        )}
        {/* Tab surfaces overlay Main chat instead of replacing it, so a
            streaming reply and a half-typed message survive tab trips. */}
        {tab !== "main" ? (
          <View style={[styles.overlay, { backgroundColor: palette.surface }]}>
            <ScreenTransition key={tab} kind="fade">
              {tab === "library" ? (
                <LibraryScreen {...tabProps} />
              ) : tab === "goals" ? (
                <GoalsScreen {...tabProps} />
              ) : (
                <MemoryScreen {...tabProps} />
              )}
            </ScreenTransition>
          </View>
        ) : null}
      </View>
      {!keyboardOpen && !settingsOpen && !connectorsOpen ? (
        <TabBar active={tab} onSelect={selectTab} working={working !== null} />
      ) : null}
      <Drawer
        open={drawerOpen}
        activeTab={tab}
        activeChatId={route.name === "conversation" ? route.sessionId : undefined}
        working={working}
        connection={connection}
        onClose={() => setDrawerOpen(false)}
        onSelectTab={selectTab}
        onOpenChat={openChat}
        onNewChat={newChat}
        onOpenSettings={openSettings}
        onOpenConnectors={() => {
          setDrawerOpen(false);
          setConnectorsOpen(true);
        }}
      />
      <ProfileSheet
        open={profileOpen}
        working={working}
        connection={connection}
        onClose={() => setProfileOpen(false)}
        onOpenTab={selectTab}
        onOpenChat={openChat}
        onOpenSettings={openSettings}
      />
      {connectorsOpen ? (
        <View
          accessibilityViewIsModal
          importantForAccessibility="yes"
          style={[styles.overlay, { backgroundColor: palette.surface }]}
        >
          <ScreenTransition kind="rise">
            <ConnectorsScreen
              onBack={() => setConnectorsOpen(false)}
              onOpenSettings={openSettings}
            />
          </ScreenTransition>
        </View>
      ) : null}
      {settingsOpen ? (
        <View accessibilityViewIsModal importantForAccessibility="yes" style={[styles.overlay, { backgroundColor: palette.surface }]}>
          <ScreenTransition kind="rise">
            <SettingsScreen onBack={closeSettings} />
          </ScreenTransition>
        </View>
      ) : null}
    </View>
    </AssistantIdentityProvider>
  );
}

/**
 * No stored session -> the sign-in screen. A session (written by AuthScreen,
 * dropped on sign-out or on a 401 outside sign-in) -> the shell.
 */
function Gate() {
  const { palette, scheme } = useTheme();
  const { loading, session } = useRuntime();

  if (loading) {
    return (
      <View style={[styles.boundary, { backgroundColor: palette.surface }]}>
        <StatusBar barStyle={scheme === "dark" ? "light-content" : "dark-content"} />
        <ActivityIndicator color={palette.onSurfaceMuted} />
        <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>Loading…</Text>
      </View>
    );
  }

  if (!session) return <AuthScreen />;

  return <Shell />;
}

function BoundaryFallback({ onRetry }: { onRetry: () => void }) {
  // Outside ThemeProvider's guarantees if the crash was in theming itself:
  // follow the system scheme directly.
  const scheme = useColorScheme() === "light" ? "light" : "dark";
  const palette = palettes[scheme];
  return (
    <View style={[styles.boundary, { backgroundColor: palette.surface }]}>
      <Text style={[styles.boundaryTitle, { color: palette.onSurface }]}>Something went wrong.</Text>
      <Text style={[styles.boundaryBody, { color: palette.onSurfaceMuted }]}>
        Your conversations are saved on this phone. Tap retry to continue.
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Retry"
        onPress={onRetry}
        style={withPressed([styles.boundaryButton, { backgroundColor: palette.accent }])}
      >
        <Text style={[typography.label, { color: palette.accentContrast }]}>Retry</Text>
      </Pressable>
    </View>
  );
}

/** Last-resort boundary: a render crash shows a retry, not a blank app. */
class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return <BoundaryFallback onRetry={() => this.setState({ failed: false })} />;
  }
}

export default function App() {
  return (
    <SafeAreaProvider>
      <ErrorBoundary>
        <RuntimeProvider>
          <ThemeProvider>
            <Gate />
          </ThemeProvider>
        </RuntimeProvider>
      </ErrorBoundary>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  overlay: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
  boundary: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    gap: 12
  },
  boundaryTitle: { fontSize: 20, fontWeight: "600" },
  boundaryBody: { textAlign: "center" },
  boundaryButton: {
    minHeight: 48,
    minWidth: 120,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xl
  }
});
