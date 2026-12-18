/**
 * The merged chat list (on-device transcripts + server sessions), the
 * same merge Home shows, for the drawer and the profile sheet.
 * Local-first: the phone's chats always list; the server list merges
 * in when reachable, and the last cached server list stands in offline.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { mergeHomeSessions, type BludClient, type HomeSession } from "@blud/sdk";

import { readCachedSessions, writeCachedSessions } from "./cache";
import { isOffline } from "./errors";
import { loadLocalIndex } from "./localSessions";

export interface ChatList {
  chats: HomeSession[];
  offline: boolean;
}

export async function loadChats(client: BludClient | null, email: string): Promise<ChatList> {
  const local = email ? await loadLocalIndex(email) : [];
  if (!client) return { chats: mergeHomeSessions([], local), offline: true };
  try {
    const server = await client.listSessions();
    if (email) void writeCachedSessions(email, server);
    return { chats: mergeHomeSessions(server, local), offline: false };
  } catch (caught) {
    if (isOffline(caught)) {
      const cached = email ? await readCachedSessions(email) : null;
      return { chats: mergeHomeSessions(cached ?? [], local), offline: true };
    }
    return { chats: mergeHomeSessions([], local), offline: true };
  }
}

/** Date buckets for the drawer's CHATS list, newest first. */
export function groupChatsByDate(
  chats: HomeSession[],
  now = new Date()
): { label: string; chats: HomeSession[] }[] {
  const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const today = startOfDay(now);
  const day = 24 * 60 * 60 * 1000;
  const buckets: { label: string; chats: HomeSession[] }[] = [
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
