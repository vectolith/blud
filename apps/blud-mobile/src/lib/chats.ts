/**
 * The merged chat list (on-device transcripts + server sessions), the
 * same merge Home shows, for the drawer and the profile sheet.
 * Local-first: the phone's chats always list; the server list merges
 * in when reachable, and the last cached server list stands in offline.
 *
 * Each entry carries its kind: exactly one pinned main chat (the
 * server's kind:"main" session when known) and side chats for
 * everything else, plus archived/title from the server or the
 * phone-side metadata mirror.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { mergeHomeSessions, type BludClient, type HomeSession } from "@blud/sdk";

import type { RuntimeApi, ServerSession, SessionKind } from "./api";
import { readCachedSessions, writeCachedSessions } from "./cache";
import { loadChatMeta, type ChatMeta } from "./chatMeta";
import { isOffline } from "./errors";
import { loadLocalIndex } from "./localSessions";

export interface ChatEntry extends HomeSession {
  kind: SessionKind;
  archived: boolean;
  tags: string[];
  pinned: boolean;
}

export interface ChatList {
  chats: ChatEntry[];
  offline: boolean;
}

function decorate(
  merged: HomeSession[],
  server: ServerSession[],
  meta: Record<string, ChatMeta>
): ChatEntry[] {
  const serverById = new Map(server.map((session) => [session.id, session]));
  const entries = merged.map((chat): ChatEntry => {
    const remote = chat.serverId ? serverById.get(chat.serverId) : serverById.get(chat.id);
    const local = meta[chat.id] ?? (chat.serverId ? meta[chat.serverId] : undefined);
    const kind: SessionKind =
      remote?.kind === "main" || local?.kind === "main" ? "main" : "side";
    return {
      ...chat,
      title: local?.title ?? remote?.title ?? chat.title,
      kind,
      archived: kind === "main" ? false : (remote?.archived ?? local?.archived ?? false),
      tags: remote?.tags ?? [],
      pinned: remote?.pinned ?? false
    };
  });
  // One pinned main chat: if stale metadata marks several, the newest
  // keeps the pin and the rest read as the side chats they are.
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "main" ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
  let mainClaimed = false;
  for (const entry of entries) {
    if (entry.kind !== "main") continue;
    if (mainClaimed) entry.kind = "side";
    else mainClaimed = true;
  }
  return entries;
}

export async function loadChats(
  client: BludClient | null,
  email: string,
  api?: RuntimeApi | null
): Promise<ChatList> {
  const [local, meta] = await Promise.all([
    email ? loadLocalIndex(email) : Promise.resolve([]),
    loadChatMeta(email)
  ]);
  if (!client && !api) {
    return { chats: decorate(mergeHomeSessions([], local), [], meta), offline: true };
  }
  try {
    // The raw list carries kind/title/archived; the SDK list is the
    // fallback for runtimes without those fields.
    const server: ServerSession[] = api
      ? await api.listSessions()
      : (await (client as BludClient).listSessions()).map((session) => ({
          ...session,
          kind: "side" as const,
          archived: false,
          tags: [],
          pinned: false
        }));
    if (email) {
      void writeCachedSessions(
        email,
        server.map(({ id, channel, updatedAt, messages, preview }) => ({
          id,
          channel,
          updatedAt,
          messages,
          ...(preview ? { preview } : {})
        }))
      );
    }
    return { chats: decorate(mergeHomeSessions(server, local), server, meta), offline: false };
  } catch (caught) {
    const cached = isOffline(caught) && email ? await readCachedSessions(email) : null;
    const server: ServerSession[] = (cached ?? []).map((session) => ({
      ...session,
      kind: "side" as const,
      archived: false,
      tags: [],
      pinned: false
    }));
    return {
      chats: decorate(mergeHomeSessions(server, local), server, meta),
      offline: true
    };
  }
}

/** Date buckets for the drawer's side-chat list, newest first. */
export function groupChatsByDate(
  chats: ChatEntry[],
  now = new Date()
): { label: string; chats: ChatEntry[] }[] {
  const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const today = startOfDay(now);
  const day = 24 * 60 * 60 * 1000;
  const buckets: { label: string; chats: ChatEntry[] }[] = [
    { label: "Today", chats: [] },
    { label: "Yesterday", chats: [] },
    { label: "Previous 7 days", chats: [] },
    { label: "Previous 30 days", chats: [] },
    { label: "Older", chats: [] }
  ];
  const sorted = [...chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const chat of sorted) {
    const at = Date.parse(chat.updatedAt);
    const bucket =
      Number.isNaN(at) || at < today - 29 * day
        ? buckets[4]
        : at >= today
          ? buckets[0]
          : at >= today - day
            ? buckets[1]
            : at >= today - 6 * day
              ? buckets[2]
              : buckets[3];
    bucket?.chats.push(chat);
  }
  return buckets.filter((bucket) => bucket.chats.length > 0);
}
