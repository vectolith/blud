/**
 * Local cache of what the runtime already sent (server sessions list).
 *
 * Keys are account-scoped (`blud.cache.*.<email>…`) so one account never
 * sees another's cached list, and sign-out deletes them. On-device
 * transcripts themselves live in localSessions.ts, not here.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { Session, SessionSummary } from "@blud/sdk";
import AsyncStorage from "@react-native-async-storage/async-storage";

const SESSION_PREFIX = "blud.cache.session.";
const SESSIONS_PREFIX = "blud.cache.sessions.";
function scope(email: string): string { return email.trim().toLowerCase(); }

/** A cached session is kept whole so a screen can render it like a live one. */
export async function readCachedSession(email: string, id: string): Promise<Session | null> {
  try {
    const raw = await AsyncStorage.getItem(SESSION_PREFIX + scope(email) + "." + id);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Session;
    if (!parsed || parsed.id !== id || !Array.isArray(parsed.messages)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function writeCachedSession(email: string, session: Session): Promise<void> {
  try {
    await AsyncStorage.setItem(SESSION_PREFIX + scope(email) + "." + session.id, JSON.stringify(session));
  } catch {
    // A full or unreadable store only costs the offline copy, never the reply.
  }
}

/** The home screen's recent list, last time the runtime answered it. */
export async function readCachedSessions(email: string): Promise<SessionSummary[] | null> {
  try {
    const raw = await AsyncStorage.getItem(SESSIONS_PREFIX + scope(email));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SessionSummary[];
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeCachedSessions(email: string, sessions: SessionSummary[]): Promise<void> {
  try {
    await AsyncStorage.setItem(SESSIONS_PREFIX + scope(email), JSON.stringify(sessions));
  } catch {
    // Same as above: the cache is a convenience, not a record.
  }
}

export async function removeCachedSession(email: string, id: string): Promise<void> {
  try {
    await AsyncStorage.removeItem(SESSION_PREFIX + scope(email) + "." + id);
    const list = await readCachedSessions(email);
    if (list) await writeCachedSessions(email, list.filter((entry) => entry.id !== id));
  } catch {
    // Best effort.
  }
}

/**
 * Sign-out drops this account's cache (and any pre-scoping legacy
 * keys). With no email it drops every account's cache; with one, only
 * that account's — a stale cleanup must not wipe a newer sign-in.
 */
export async function clearCache(email?: string): Promise<void> {
  try {
    const keys = await AsyncStorage.getAllKeys();
    const cached = keys.filter((key) => {
      if (key === "blud.cache.sessions") return true;
      if (!email) return key.startsWith(SESSION_PREFIX) || key.startsWith(SESSIONS_PREFIX);
      return (
        key.startsWith(SESSION_PREFIX + scope(email) + ".") ||
        key === SESSIONS_PREFIX + scope(email)
      );
    });
    if (cached.length > 0) await Promise.all(cached.map((key) => AsyncStorage.removeItem(key)));
  } catch {
    // Nothing to clear is fine.
  }
}
