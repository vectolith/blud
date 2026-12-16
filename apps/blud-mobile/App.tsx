/**
 * Blud mobile shell.
 *
 * Three screens over one state value. No navigation library: the app is three
 * screens deep, has no deep links and no history requirement yet, so a typed
 * route value is smaller and plainer than the dependency would be.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useCallback, useEffect, useState } from "react";
import { BackHandler, StatusBar, StyleSheet, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { RuntimeProvider, useRuntime } from "./src/lib/runtime";
import { AuthScreen } from "./src/screens/AuthScreen";
import { ConversationScreen } from "./src/screens/ConversationScreen";
import { HomeScreen } from "./src/screens/HomeScreen";
import { SettingsScreen } from "./src/screens/SettingsScreen";
import { ThemeProvider, useTheme } from "./src/theme/theme";

export type Route =
  | { name: "home" }
  | { name: "conversation"; sessionId?: string; draft?: string }
  | { name: "settings" };

function Shell() {
  const { palette, scheme } = useTheme();
  const [route, setRoute] = useState<Route>({ name: "home" });

  const goHome = useCallback(() => setRoute({ name: "home" }), []);

  // Android's back gesture pops the screen, the way a stack would.
  useEffect(() => {
    if (route.name === "home") return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      goHome();
      return true;
    });
    return () => subscription.remove();
  }, [route.name, goHome]);

  return (
    <View style={[styles.root, { backgroundColor: palette.surface }]}>
      <StatusBar barStyle={scheme === "dark" ? "light-content" : "dark-content"} />
      {route.name === "home" ? (
        <HomeScreen
          onOpenSettings={() => setRoute({ name: "settings" })}
          onOpenSession={(sessionId) => setRoute({ name: "conversation", sessionId })}
          onStartConversation={(draft) => setRoute({ name: "conversation", draft })}
        />
      ) : null}
      {route.name === "conversation" ? (
        <ConversationScreen
          sessionId={route.sessionId}
          draft={route.draft}
          onBack={goHome}
          onOpenSettings={() => setRoute({ name: "settings" })}
        />
      ) : null}
      {route.name === "settings" ? <SettingsScreen onBack={goHome} /> : null}
    </View>
  );
}

/**
 * No stored session -> the sign-in screen. A session (written by AuthScreen,
 * dropped on sign-out or on a 401 outside sign-in) -> the shell.
 */
function Gate() {
  const { loading, session } = useRuntime();
  const [runtimeRoute, setRuntimeRoute] = useState(false);

  if (loading) return <View style={styles.root} />;

  if (!session) {
    if (runtimeRoute) return <SettingsScreen onBack={() => setRuntimeRoute(false)} />;
    return <AuthScreen onOpenRuntimeSettings={() => setRuntimeRoute(true)} />;
  }

  return <Shell />;
}

export default function App() {
  return (
    <SafeAreaProvider>
      <RuntimeProvider>
        <ThemeProvider>
          <Gate />
        </ThemeProvider>
      </RuntimeProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 }
});
