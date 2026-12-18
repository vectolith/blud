/**
 * Live status shared by the header pill, the drawer, and the profile
 * sheet: what blud is doing right now, and whether the runtime answers.
 *
 * The conversation screen reports its own work (thinking / replying /
 * downloading); the shell owns the connection check. Nothing here is
 * invented — a status only shows while the thing it names is happening.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useEffect, useState } from "react";

export interface WorkingState {
  /** Short human activity: "Thinking", "Replying", "Downloading…". */
  activity: string;
  /** When this stretch of work started (epoch ms), for the elapsed clock. */
  startedAt: number;
}

export type ConnectionState = "checking" | "connected" | "offline" | "on-device";

/** "12s", "1m 04s" — the elapsed clock beside a working status. */
export function elapsedLabel(startedAt: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  return minutes + "m " + String(seconds % 60).padStart(2, "0") + "s";
}

/** Re-render once a second while `active`, for elapsed clocks. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}
