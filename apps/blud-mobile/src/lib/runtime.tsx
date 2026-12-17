/**
 * The runtime connection: where it points, the client built from it, and the
 * signed-in session that authorises it.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { BludClient } from "@blud/sdk";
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

import appConfig from "../../app.json";
import { clearCache } from "./cache";
import { clearLocalData } from "./localSessions";
import { baseUrlProblem, createClient, type RuntimeConfig } from "./client";
import { clearSession, readSession, writeSession, type StoredSession } from "./session";

/** Where the runtime is, and whether plain http is allowed: settings, not secrets. */
const BASE_URL_KEY = "blud.runtime.baseUrl";
const ALLOW_HTTP_KEY = "blud.runtime.allowInsecureHttp";

/** Builds before sign-in stored a runtime API key here; it is deleted on read. */
const LEGACY_API_KEY_NAME = "blud.runtime.apiKey";

/**
 * Expo inlines EXPO_PUBLIC_* variables at build time and the app's tsconfig
 * carries no Node types, so process is declared just for this one read.
 */
declare const process: { env: Record<string, string | undefined> } | undefined;

/**
 * The runtime URL baked into a build, if any: EXPO_PUBLIC_BLUD_BASE_URL wins,
 * then app.json extra.bludBaseUrl. When one exists the user never types a URL;
 * a self-hoster who builds with neither keeps the manual Settings field.
 */
function buildDefaultBaseUrl(): string {
  const fromEnv = typeof process !== "undefined" ? process.env.EXPO_PUBLIC_BLUD_BASE_URL : undefined;
  const extra = (appConfig.expo as { extra?: { bludBaseUrl?: unknown } }).extra;
  const fromAppJson = typeof extra?.bludBaseUrl === "string" ? extra.bludBaseUrl : undefined;
  // An empty EXPO_PUBLIC_BLUD_BASE_URL (easy to create in EAS/CI env)
  // must not shadow the app.json default.
  const chosen = (fromEnv ?? "").trim().length > 0 ? fromEnv : fromAppJson;
  return (chosen ?? "").trim().replace(/\/+$/, "");
}

/** The baked-in runtime URL for this build, or "" when there is none. */
export const defaultBaseUrl = buildDefaultBaseUrl();

export interface RuntimeValue {
  config: RuntimeConfig;
  client: BludClient | null;
  loading: boolean;
  /** Whether a plain http runtime is allowed; iOS needs this on to use one. */
  allowInsecureHttp: boolean;
  save: (next: RuntimeConfig, allowInsecureHttp: boolean) => Promise<void>;
  /** The signed-in session, or null before sign-in. */
  session: StoredSession | null;
  signIn: (session: StoredSession) => Promise<void>;
  signOut: () => Promise<void>;
}

const RuntimeContext = createContext<RuntimeValue | null>(null);

function normalise(next: RuntimeConfig): RuntimeConfig {
  return { baseUrl: next.baseUrl.trim().replace(/\/+$/, "") };
}

async function readStored(): Promise<{ config: RuntimeConfig; allowInsecureHttp: boolean }> {
  const [baseUrl, allowHttp] = await Promise.all([
    AsyncStorage.getItem(BASE_URL_KEY),
    AsyncStorage.getItem(ALLOW_HTTP_KEY)
  ]);
  // Users never supply a key, so any key an older build saved is dropped.
  await AsyncStorage.removeItem(LEGACY_API_KEY_NAME).catch(() => undefined);
  const stored = (baseUrl ?? "").trim();
  // A URL the user set in Settings (self-hosting) wins over the build
  // default; clearing the field falls back to the default.
  const chosen = stored.length > 0 ? stored : defaultBaseUrl;
  return { config: { baseUrl: chosen }, allowInsecureHttp: allowHttp === "true" };
}

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<RuntimeConfig>({ baseUrl: defaultBaseUrl });
  const [allowInsecureHttp, setAllowInsecureHttp] = useState(false);
  const [session, setSession] = useState<StoredSession | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    Promise.all([readStored(), readSession().catch(() => null)])
      .then(([stored, storedSession]) => {
        if (cancelled) return;
        setConfig(stored.config);
        setAllowInsecureHttp(stored.allowInsecureHttp);
        setSession(storedSession);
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
      AsyncStorage.removeItem(LEGACY_API_KEY_NAME).catch(() => undefined)
    ]);
  }, []);

  const signIn = useCallback(async (next: StoredSession) => {
    await writeSession(next);
    setSession(next);
  }, []);

  /**
   * Manual sign-out: revoke the token server-side (best effort), then
   * delete the SecureStore session, the runtime cache, and this
   * account's on-device transcripts + index. The next account on this
   * device inherits nothing.
   */
  const signOut = useCallback(async () => {
    const current = session;
    setSession(null);
    if (current && config.baseUrl.length > 0 && baseUrlProblem(config.baseUrl, allowInsecureHttp) === null) {
      try {
        const client = createClient(config, { allowInsecureHttp, apiKey: current.token });
        await client.logout();
      } catch {
        // Offline or already revoked: local cleanup still happens.
      }
    }
    await clearSession();
    await clearCache();
    if (current) await clearLocalData(current.email);
  }, [session, config, allowInsecureHttp]);

  /**
   * A 401 means the token is dead, not that the user asked to leave:
   * drop the session but keep the account-scoped on-device transcripts
   * for when the same account signs back in.
   */
  const sessionExpired = useCallback(async () => {
    setSession(null);
    await clearSession();
    await clearCache();
  }, []);

  const client = useMemo(() => {
    if (!session) return null;
    if (config.baseUrl.length === 0) return null;
    // A URL this platform will not carry is refused here rather than thrown at
    // the first request, so the screens show "not configured" and Settings says
    // why instead of the app crashing on send.
    if (baseUrlProblem(config.baseUrl, allowInsecureHttp) !== null) return null;
    return createClient(config, {
      allowInsecureHttp,
      apiKey: session.token,
      onUnauthorized: () => {
        void sessionExpired();
      }
    });
  }, [config, allowInsecureHttp, session, sessionExpired]);

  const value = useMemo<RuntimeValue>(
    () => ({ config, client, loading, allowInsecureHttp, save, session, signIn, signOut }),
    [config, client, loading, allowInsecureHttp, save, session, signIn, signOut]
  );

  return <RuntimeContext.Provider value={value}>{children}</RuntimeContext.Provider>;
}

export function useRuntime(): RuntimeValue {
  const value = useContext(RuntimeContext);
  if (!value) throw new Error("useRuntime must be called inside RuntimeProvider");
  return value;
}
