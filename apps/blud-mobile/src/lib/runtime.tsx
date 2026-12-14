/**
 * The runtime connection: where it points, and the client built from it.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { BludClient } from "@blud/sdk";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from "react";

import { baseUrlProblem, createClient, type RuntimeConfig } from "./client";

/** Where the runtime is, and whether plain http is allowed: settings, not secrets. */
const BASE_URL_KEY = "blud.runtime.baseUrl";
const ALLOW_HTTP_KEY = "blud.runtime.allowInsecureHttp";

/**
 * The API key is a secret, so SecureStore holds it: the iOS Keychain and the
 * Android Keystore, never AsyncStorage. The same name is read once from
 * AsyncStorage, which held it in plaintext before this app used SecureStore, so
 * an existing install keeps its key and the plaintext copy is deleted.
 */
const API_KEY_NAME = "blud.runtime.apiKey";

export const emptyRuntime: RuntimeConfig = { baseUrl: "", apiKey: "" };

export interface RuntimeValue {
  config: RuntimeConfig;
  client: BludClient | null;
  loading: boolean;
  /** Whether a plain http runtime is allowed; iOS needs this on to use one. */
  allowInsecureHttp: boolean;
  save: (next: RuntimeConfig, allowInsecureHttp: boolean) => Promise<void>;
}

const RuntimeContext = createContext<RuntimeValue | null>(null);

function normalise(next: RuntimeConfig): RuntimeConfig {
  return {
    baseUrl: next.baseUrl.trim().replace(/\/+$/, ""),
    apiKey: next.apiKey.trim()
  };
}

async function readStored(): Promise<{ config: RuntimeConfig; allowInsecureHttp: boolean }> {
  const [baseUrl, allowHttp, secureKey, plainKey] = await Promise.all([
    AsyncStorage.getItem(BASE_URL_KEY),
    AsyncStorage.getItem(ALLOW_HTTP_KEY),
    SecureStore.getItemAsync(API_KEY_NAME).catch(() => null),
    AsyncStorage.getItem(API_KEY_NAME)
  ]);

  let apiKey = secureKey ?? "";
  if (apiKey.length === 0 && plainKey !== null && plainKey.length > 0) {
    // Migration: the value the pre-SecureStore build left in plaintext moves to
    // the Keychain. If that write fails the app stays unconfigured rather than
    // fall back to the unencrypted copy, and the next launch tries again.
    try {
      await SecureStore.setItemAsync(API_KEY_NAME, plainKey);
      apiKey = plainKey;
    } catch {
      apiKey = "";
    }
  }
  if (plainKey !== null && apiKey.length > 0) {
    // The secret is in the Keychain now, so the plaintext copy goes.
    await AsyncStorage.removeItem(API_KEY_NAME).catch(() => undefined);
  }

  return { config: { baseUrl: baseUrl ?? "", apiKey }, allowInsecureHttp: allowHttp === "true" };
}

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<RuntimeConfig>(emptyRuntime);
  const [allowInsecureHttp, setAllowInsecureHttp] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    readStored()
      .then((stored) => {
        if (cancelled) return;
        setConfig(stored.config);
        setAllowInsecureHttp(stored.allowInsecureHttp);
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

  const save = useCallback(async (next: RuntimeConfig, nextAllowInsecureHttp: boolean) => {
    const cleaned = normalise(next);
    setConfig(cleaned);
    setAllowInsecureHttp(nextAllowInsecureHttp);
    await Promise.all([
      AsyncStorage.setItem(BASE_URL_KEY, cleaned.baseUrl),
      AsyncStorage.setItem(ALLOW_HTTP_KEY, nextAllowInsecureHttp ? "true" : "false"),
      cleaned.apiKey.length > 0
        ? SecureStore.setItemAsync(API_KEY_NAME, cleaned.apiKey)
        : SecureStore.deleteItemAsync(API_KEY_NAME),
      // Whatever the Keychain does, no plaintext copy may survive a save.
      AsyncStorage.removeItem(API_KEY_NAME)
    ]);
  }, []);

  const client = useMemo(() => {
    if (config.baseUrl.length === 0 || config.apiKey.length === 0) return null;
    // A URL this platform will not carry is refused here rather than thrown at
    // the first request, so the screens show "not configured" and Settings says
    // why instead of the app crashing on send.
    if (baseUrlProblem(config.baseUrl, allowInsecureHttp) !== null) return null;
    return createClient(config, { allowInsecureHttp });
  }, [config, allowInsecureHttp]);

  const value = useMemo<RuntimeValue>(
    () => ({ config, client, loading, allowInsecureHttp, save }),
    [config, client, loading, allowInsecureHttp, save]
  );

  return <RuntimeContext.Provider value={value}>{children}</RuntimeContext.Provider>;
}

export function useRuntime(): RuntimeValue {
  const value = useContext(RuntimeContext);
  if (!value) throw new Error("useRuntime must be called inside RuntimeProvider");
  return value;
}
