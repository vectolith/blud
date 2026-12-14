/**
 * Colour scheme resolution: system, or a stored manual override.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from "react";
import { StyleSheet, useColorScheme, View } from "react-native";

import { palettes, type ColorSchemeName, type Palette } from "./tokens";

export type ThemeMode = "system" | "light" | "dark";

const MODE_KEY = "blud.theme.mode";

export interface ThemeValue {
  mode: ThemeMode;
  scheme: ColorSchemeName;
  palette: Palette;
  setMode: (mode: ThemeMode) => void;
}

const ThemeContext = createContext<ThemeValue | null>(null);

function isThemeMode(value: string | null): value is ThemeMode {
  return value === "system" || value === "light" || value === "dark";
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const system = useColorScheme();
  const [mode, setModeState] = useState<ThemeMode>("system");
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    AsyncStorage.getItem(MODE_KEY)
      .then((stored) => {
        if (!cancelled && isThemeMode(stored)) setModeState(stored);
      })
      .catch(() => {
        // Unreadable storage falls back to following the system.
      })
      .finally(() => {
        if (!cancelled) setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    void AsyncStorage.setItem(MODE_KEY, next).catch(() => undefined);
  }, []);

  const scheme: ColorSchemeName = mode === "system" ? (system === "light" ? "light" : "dark") : mode;

  const value = useMemo<ThemeValue>(
    () => ({ mode, scheme, palette: palettes[scheme], setMode }),
    [mode, scheme, setMode]
  );

  // The native splash is #050F18 (app.json). Holding the same frame until the
  // stored mode has been read is what keeps the first painted UI from showing
  // the wrong theme on a cold start.
  if (!ready) return <View style={styles.hold} />;

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeValue {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme must be called inside ThemeProvider");
  return value;
}

const styles = StyleSheet.create({
  hold: { flex: 1, backgroundColor: palettes.dark.surface }
});
