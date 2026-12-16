/**
 * The signed-in session: the runtime's session token and the account email.
 *
 * Kept in the platform keystore (iOS Keychain, Android Keystore) through
 * expo-secure-store, never in plain app storage. The runtime's own API key is
 * never held by the app: the session token is the only bearer it carries.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import * as SecureStore from "expo-secure-store";

export interface StoredSession {
  token: string;
  email: string;
}

const SESSION_KEY = "blud.session";

export async function readSession(): Promise<StoredSession | null> {
  const raw = await SecureStore.getItemAsync(SESSION_KEY).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { token?: unknown; email?: unknown };
    if (typeof parsed.token === "string" && parsed.token.length > 0 && typeof parsed.email === "string") {
      return { token: parsed.token, email: parsed.email };
    }
  } catch {
    // Not JSON: not a session. It is cleared below.
  }
  await SecureStore.deleteItemAsync(SESSION_KEY).catch(() => undefined);
  return null;
}

export async function writeSession(session: StoredSession): Promise<void> {
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
}

export async function clearSession(): Promise<void> {
  await SecureStore.deleteItemAsync(SESSION_KEY).catch(() => undefined);
}
