/**
 * Blud mobile shell.
 *
 * Two screens over one state value, plus Settings as an overlay: opening
 * Settings never unmounts the screen beneath it, so a half-typed message,
 * the scroll position, and a streaming reply all survive the round trip.
 * No navigation library: the app is two screens deep, has no deep links
 * and no history requirement yet, so a typed route value is smaller and
 * plainer than the dependency would be.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  BackHandler,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  View,
  useColorScheme
} from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { withPressed } from "./src/components/pressable";
import { RuntimeProvider, useRuntime } from "./src/lib/runtime";
import { AuthScreen } from "./src/screens/AuthScreen";
import { ConversationScreen } from "./src/screens/ConversationScreen";
import { HomeScreen } from "./src/screens/HomeScreen";
import { SettingsScreen } from "./src/screens/SettingsScreen";
import { ThemeProvider, useTheme } from "./src/theme/theme";
import { palettes, radii, spacing, typography } from "./src/theme/tokens";

export type Route =
  | { name: "home" }
  | { name: "conversation"; sessionId?: string; draft?: string };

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
  const [route, setRoute] = useState<Route>({ name: "home" });
  const [settingsOpen, setSettingsOpen] = useState(false);

  const goHome = useCallback(() => setRoute({ name: "home" }), []);
  const openSettings = useCallback(() => setSettingsOpen(true), []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  // Android's back gesture closes Settings first, then pops the screen,
  // the way a stack would.
  useEffect(() => {
    if (!settingsOpen && route.name === "home") return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (settingsOpen) closeSettings();
      else goHome();
      return true;
    });
    return () => subscription.remove();
  }, [closeSettings, goHome, route.name, settingsOpen]);

  return (
    <View style={[styles.root, { backgroundColor: palette.surface }]}>
      <StatusBar barStyle={scheme === "dark" ? "light-content" : "dark-content"} />
      {route.name === "home" ? (
        <ScreenTransition key="home" kind="fade">
          <HomeScreen
          onOpenSettings={openSettings}
          onOpenSession={(sessionId) => setRoute({ name: "conversation", sessionId })}
            onStartConversation={(draft) => setRoute({ name: "conversation", draft })}
          />
        </ScreenTransition>
      ) : (
        <ScreenTransition key="conversation" kind="push">
          <ConversationScreen
          sessionId={route.sessionId}
          draft={route.draft}
          onBack={goHome}
            onOpenSettings={openSettings}
          />
        </ScreenTransition>
      )}
      {settingsOpen ? (
        <View accessibilityViewIsModal importantForAccessibility="yes" style={[styles.overlay, { backgroundColor: palette.surface }]}>
          <ScreenTransition kind="rise">
            <SettingsScreen onBack={closeSettings} />
          </ScreenTransition>
        </View>
      ) : null}
    </View>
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
