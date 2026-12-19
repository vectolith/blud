/**
 * Phone-side chat metadata the SDK's local index does not carry:
 * a user-chosen title, archived flag, and main/side kind for
 * on-device conversations. Server sessions carry these fields
 * themselves (see RuntimeApi.listSessions); this store covers
 * local-only chats and mirrors server renames so the drawer is
 * right offline. Account-scoped, like every other local store.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

import type { SessionKind } from "./api";

export interface ChatMeta {
  title?: string;
  archived?: boolean;
  kind?: SessionKind;
}

const PREFIX = "blud.chatmeta.";

function key(email: string): string {
  return PREFIX + email.trim().toLowerCase();
}

export async function loadChatMeta(email: string): Promise<Record<string, ChatMeta>> {
  if (!email) return {};
  try {
    const raw = await AsyncStorage.getItem(key(email));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, ChatMeta> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const record = value as Record<string, unknown>;
      out[id] = {
        ...(typeof record.title === "string" && record.title.trim()
          ? { title: record.title }
          : {}),
        ...(record.archived === true ? { archived: true } : {}),
        ...(record.kind === "main" || record.kind === "side" ? { kind: record.kind } : {})
      };
    }
    return out;
  } catch {
    return {};
  }
}

export async function setChatMeta(
  email: string,
  id: string,
  patch: ChatMeta
): Promise<Record<string, ChatMeta>> {
  const current = await loadChatMeta(email);
  const next = { ...current, [id]: { ...current[id], ...patch } };
  if (email) {
    await AsyncStorage.setItem(key(email), JSON.stringify(next)).catch(() => undefined);
  }
  return next;
}

export async function clearChatMeta(email: string): Promise<void> {
  if (!email) return;
  await AsyncStorage.removeItem(key(email)).catch(() => undefined);
}
