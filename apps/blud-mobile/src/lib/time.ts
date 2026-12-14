/**
 * Short relative times for the recent-activity list.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
export function relativeTime(iso: string, now = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;

  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 45) return "just now";

  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + "m ago";

  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + "h ago";

  const days = Math.round(hours / 24);
  if (days < 7) return days + "d ago";

  return new Date(then).toISOString().slice(0, 10);
}
