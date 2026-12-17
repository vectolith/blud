/**
 * Local cache of what the runtime already sent.
 *
 * The app is a thin client: every reply is streamed from the runtime. This cache
 * only lets the app open and scroll past conversations when the phone has no
 * connection, the way a chat app shows its history offline. Nothing here is
 * trusted as fresh: a conversation opened while online is re-read from the
 * runtime and the cache is overwritten with what it answers.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { Session, SessionSummary } from "@blud/sdk";
import AsyncStorage from "@react-native-async-storage/async-storage";

const SESSION_PREFIX = "blud.cache.session.";
const SESSIONS_KEY = "blud.cache.sessions";

/** A cached session is kept whole so a screen can render it like a live one. */
export async function readCachedSession(id: string): Promise<Session | null> {
  try {
    const raw = await AsyncStorage.getItem(SESSION_PREFIX + id);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Session;
    if (!parsed || parsed.id !== id || !Array.isArray(parsed.messages)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function writeCachedSession(session: Session): Promise<void> {
  try {
    await AsyncStorage.setItem(SESSION_PREFIX + session.id, JSON.stringify(session));
  } catch {
    // A full or unreadable store only costs the offline copy, never the reply.
  }
}

/** The home screen's recent list, last time the runtime answered it. */
export async function readCachedSessions(): Promise<SessionSummary[] | null> {
  try {
    const raw = await AsyncStorage.getItem(SESSIONS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SessionSummary[];
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeCachedSessions(sessions: SessionSummary[]): Promise<void> {
  try {
    await AsyncStorage.setItem(SESSIONS_KEY, JSON.stringify(sessions));
  } catch {
    // Same as above: the cache is a convenience, not a record.
  }
}

/** Sign-out drops every cached transcript: the next user starts clean. */
export async function clearCache(): Promise<void> {
  try {
    const keys = await AsyncStorage.getAllKeys();
    const cached = keys.filter((key) => key.startsWith(SESSION_PREFIX) || key === SESSIONS_KEY);
    if (cached.length > 0) await Promise.all(cached.map((key) => AsyncStorage.removeItem(key)));
  } catch {
    // Nothing to clear is fine.
  }
}
