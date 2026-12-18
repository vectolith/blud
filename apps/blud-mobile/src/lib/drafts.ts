/**
 * Unsent composer drafts, kept per account and conversation so leaving a
 * screen (or the app being killed) never eats what someone was typing.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

function key(email: string, scope: string): string {
  return "blud.draft." + email.toLowerCase() + "." + scope;
}

export async function readDraft(email: string, scope: string): Promise<string> {
  if (!email) return "";
  try {
    return (await AsyncStorage.getItem(key(email, scope))) ?? "";
  } catch {
    return "";
  }
}

export function writeDraft(email: string, scope: string, text: string): void {
  if (!email) return;
  const operation = text
    ? AsyncStorage.setItem(key(email, scope), text)
    : AsyncStorage.removeItem(key(email, scope));
  void operation.catch(() => undefined);
}
