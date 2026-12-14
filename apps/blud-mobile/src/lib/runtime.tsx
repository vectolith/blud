/**
 * The runtime connection: where it points, and the client built from it.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { BludClient } from "@blud/sdk";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from "react";

import { createClient, type RuntimeConfig } from "./client";

const BASE_URL_KEY = "blud.runtime.baseUrl";
const API_KEY_KEY = "blud.runtime.apiKey";

export const emptyRuntime: RuntimeConfig = { baseUrl: "", apiKey: "" };

export interface RuntimeValue {
  config: RuntimeConfig;
  client: BludClient | null;
  loading: boolean;
  save: (next: RuntimeConfig) => Promise<void>;
}

const RuntimeContext = createContext<RuntimeValue | null>(null);

function normalise(next: RuntimeConfig): RuntimeConfig {
  return {
    baseUrl: next.baseUrl.trim().replace(/\/+$/, ""),
    apiKey: next.apiKey.trim()
  };
}

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<RuntimeConfig>(emptyRuntime);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    Promise.all([AsyncStorage.getItem(BASE_URL_KEY), AsyncStorage.getItem(API_KEY_KEY)])
      .then(([baseUrl, apiKey]) => {
        if (cancelled) return;
        setConfig({ baseUrl: baseUrl ?? "", apiKey: apiKey ?? "" });
      })
      .catch(() => {
        // An unreadable store leaves the app on "not configured" instead of guessing.
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const save = useCallback(async (next: RuntimeConfig) => {
    const cleaned = normalise(next);
    setConfig(cleaned);
    await Promise.all([
      AsyncStorage.setItem(BASE_URL_KEY, cleaned.baseUrl),
      AsyncStorage.setItem(API_KEY_KEY, cleaned.apiKey)
    ]);
  }, []);

  const client = useMemo(
    () => (config.baseUrl.length > 0 && config.apiKey.length > 0 ? createClient(config) : null),
    [config]
  );

  const value = useMemo<RuntimeValue>(
    () => ({ config, client, loading, save }),
    [config, client, loading, save]
  );

  return <RuntimeContext.Provider value={value}>{children}</RuntimeContext.Provider>;
}

export function useRuntime(): RuntimeValue {
  const value = useContext(RuntimeContext);
  if (!value) throw new Error("useRuntime must be called inside RuntimeProvider");
  return value;
}
