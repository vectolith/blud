/**
 * Account data export as a file, not a giant share-sheet message.
 *
 * The JSON is written to the app cache with expo-file-system, then handed
 * to React Native's Share. Share's `url` is iOS-only (see the Share types:
 * "url (iOS) - A URL to share"), and there is no expo-sharing dependency,
 * so on Android a small export falls back to sharing the JSON as text and
 * a large one cannot leave the phone through the share sheet at all — the
 * file stays in the app cache and the caller says so. Adding expo-sharing
 * is the fix when a new native dependency is acceptable.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { Directory, File, Paths } from "expo-file-system";
import { Platform, Share } from "react-native";

/** Above this, Android's text share is unreliable (truncation/limits). */
const TEXT_FALLBACK_MAX_BYTES = 512 * 1024;

export type ExportShareResult =
  | { kind: "file"; fileName: string }
  | { kind: "text"; fileName: string }
  | { kind: "saved-only"; fileName: string };

function cleanupOldExports(keepName: string): void {
  try {
    for (const entry of new Directory(Paths.cache).list()) {
      if (entry instanceof File && entry.name.startsWith("blud-export-") && entry.name !== keepName) {
        try { entry.delete(); } catch { /* best effort */ }
      }
    }
  } catch {
    // Cache listing unavailable: the new export still proceeds.
  }
}

export async function shareExportJson(payload: string): Promise<ExportShareResult> {
  const stamp = new Date().toISOString().slice(0, 10);
  const fileName = "blud-export-" + stamp + ".json";
  cleanupOldExports(fileName);
  const file = new File(Paths.cache, fileName);
  file.create({ overwrite: true });
  await file.write(payload);
  try {
    if (Platform.OS === "ios") {
      await Share.share({ title: "blud data export", url: file.uri });
      return { kind: "file", fileName };
    }
    if (payload.length <= TEXT_FALLBACK_MAX_BYTES) {
      await Share.share({ title: "blud data export", message: payload });
      return { kind: "text", fileName };
    }
    // Too large to share as text: the file stays in the app cache and
    // the caller tells the user where it is. It is cleaned up by the
    // next export (cleanupOldExports), not left forever.
    return { kind: "saved-only", fileName };
  } finally {
    // The export contains the whole account: once it has been handed
    // to the share sheet, don't leave a copy sitting in the cache.
    if (Platform.OS === "ios" || payload.length <= TEXT_FALLBACK_MAX_BYTES) {
      try { if (file.exists) file.delete(); } catch { /* best effort */ }
    }
  }
}
