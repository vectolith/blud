/**
 * Local-first conversation storage for the phone app.
 *
 * Transcripts live only on this device, keyed by account email so a
 * different account signing in never sees them; manual sign-out deletes
 * them outright (see runtime.tsx). The index (`blud.local.index.<email>`)
 * holds titles/timestamps for Home; transcripts are
 * `blud.local.turns.<email>.<id>`.
 *
 * Legacy transcripts from before the index existed were keyed
 * `blud.local.turns.<serverSessionId>` with no account scope. On first
 * load they are discovered, claimed for the signed-in account, and copied
 * to the scoped key — the legacy key is left in place until deletion or
 * sign-out, so migration cannot lose data.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import {
  discoverLegacyEntries,
  entryFromTurns,
  type LocalSessionEntry,
  type LocalTurn
} from "@blud/sdk";
import AsyncStorage from "@react-native-async-storage/async-storage";

export type { LocalSessionEntry, LocalTurn };
export type StoredTurn = LocalTurn;

const INDEX_PREFIX = "blud.local.index.";
const TURNS_PREFIX = "blud.local.turns.";

function scope(email: string): string {
  return email.trim().toLowerCase();
}
function indexKey(email: string): string {
  return INDEX_PREFIX + scope(email);
}
function turnsKey(email: string, id: string): string {
  return TURNS_PREFIX + scope(email) + "." + id;
}
function legacyTurnsKey(id: string): string {
  return TURNS_PREFIX + id;
}

function parseTurns(raw: string | null): LocalTurn[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (turn): turn is LocalTurn =>
        Boolean(turn) &&
        typeof turn === "object" &&
        typeof (turn as LocalTurn).id === "string" &&
        ((turn as LocalTurn).role === "user" || (turn as LocalTurn).role === "assistant") &&
        typeof (turn as LocalTurn).text === "string"
    );
  } catch {
    return [];
  }
}

async function readIndex(email: string): Promise<LocalSessionEntry[]> {
  try {
    const raw = await AsyncStorage.getItem(indexKey(email));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as LocalSessionEntry[]) : [];
  } catch {
    return [];
  }
}

async function writeIndex(email: string, entries: LocalSessionEntry[]): Promise<void> {
  await AsyncStorage.setItem(indexKey(email), JSON.stringify(entries)).catch(() => undefined);
}

/**
 * The local index, with legacy unscoped transcripts discovered and
 * claimed for this account on first sight.
 */
export async function loadLocalIndex(email: string): Promise<LocalSessionEntry[]> {
  const existing = await readIndex(email);
  try {
    const keys = await AsyncStorage.getAllKeys();
    const mine = TURNS_PREFIX + scope(email) + ".";
    const legacyKeys = keys.filter(
      (key) => key.startsWith(TURNS_PREFIX) && !key.startsWith(mine) && !key.slice(TURNS_PREFIX.length).includes("@")
    );
    if (legacyKeys.length === 0) return existing;
    const legacy = new Map<string, LocalTurn[]>();
    for (const key of legacyKeys) {
      const id = key.slice(TURNS_PREFIX.length);
      legacy.set(id, parseTurns(await AsyncStorage.getItem(key)));
    }
    const found = discoverLegacyEntries(existing, legacy, new Date().toISOString());
    if (found.length === 0) return existing;
    // Copy claimed transcripts to the scoped key; legacy keys stay until
    // the conversation is deleted or the user signs out.
    for (const entry of found) {
      const turns = legacy.get(entry.id) ?? [];
      await AsyncStorage.setItem(turnsKey(email, entry.id), JSON.stringify(turns)).catch(() => undefined);
    }
    const merged = [...existing, ...found];
    await writeIndex(email, merged);
    return merged;
  } catch {
    return existing;
  }
}

export async function loadLocalTurns(email: string, id: string): Promise<LocalTurn[]> {
  const scoped = parseTurns(await AsyncStorage.getItem(turnsKey(email, id)).catch(() => null));
  if (scoped.length > 0) return scoped;
  return parseTurns(await AsyncStorage.getItem(legacyTurnsKey(id)).catch(() => null));
}

/** Save a transcript and upsert its index entry (title, timestamps, count). */
export async function saveLocalTurns(email: string, id: string, turns: LocalTurn[]): Promise<void> {
  await AsyncStorage.setItem(turnsKey(email, id), JSON.stringify(turns)).catch(() => undefined);
  const entries = await readIndex(email);
  const existing = entries.find((entry) => entry.id === id);
  const next = entryFromTurns(id, turns, new Date().toISOString(), existing);
  await writeIndex(email, [next, ...entries.filter((entry) => entry.id !== id)]);
}

/** Record the server session registered for this local conversation. */
export async function setLocalServerId(email: string, id: string, serverId: string): Promise<void> {
  const entries = await readIndex(email);
  const existing = entries.find((entry) => entry.id === id);
  if (!existing) {
    await writeIndex(email, [
      {
        id,
        serverId,
        title: "Chat",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messages: 0
      },
      ...entries
    ]);
    return;
  }
  await writeIndex(
    email,
    entries.map((entry) => (entry.id === id ? { ...entry, serverId } : entry))
  );
}

export async function deleteLocalSession(email: string, id: string): Promise<void> {
  await Promise.all([
    AsyncStorage.removeItem(turnsKey(email, id)).catch(() => undefined),
    AsyncStorage.removeItem(legacyTurnsKey(id)).catch(() => undefined)
  ]);
  const entries = await readIndex(email);
  await writeIndex(
    email,
    entries.filter((entry) => entry.id !== id)
  );
}

/**
 * Sign-out / account deletion: every local transcript and index for this
 * account, plus any unclaimed legacy transcripts, is deleted. The next
 * account on this device inherits nothing.
 */
export async function clearLocalData(email: string): Promise<void> {
  try {
    const keys = await AsyncStorage.getAllKeys();
    const mine = TURNS_PREFIX + scope(email) + ".";
    const drop = keys.filter(
      (key) =>
        key === indexKey(email) ||
        key.startsWith(mine) ||
        (key.startsWith(TURNS_PREFIX) && !key.slice(TURNS_PREFIX.length).includes("@"))
    );
    await Promise.all(drop.map((key) => AsyncStorage.removeItem(key).catch(() => undefined)));
  } catch {
    // Nothing to clear is fine.
  }
}

/** All local transcripts, for the account data export the app assembles. */
export async function exportLocalSessions(
  email: string
): Promise<{ entry: LocalSessionEntry; turns: LocalTurn[] }[]> {
  const entries = await loadLocalIndex(email);
  const out: { entry: LocalSessionEntry; turns: LocalTurn[] }[] = [];
  for (const entry of entries) {
    out.push({ entry, turns: await loadLocalTurns(email, entry.id) });
  }
  return out;
}
