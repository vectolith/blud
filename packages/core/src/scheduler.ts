export interface CronEntry {
  id: string;
  expression: string;
  onFire: () => Promise<void>;
  lastFiredKey?: string;
  running?: boolean;
}

const MONTH_NAMES: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11,
  dec: 12, december: 12
};

const DOW_NAMES: Record<string, number> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2,
  wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5, sat: 6, saturday: 6
};

interface FieldSpec {
  label: string;
  min: number;
  max: number;
  names?: Record<string, number>;
  /** Day-of-week accepts 7 as Sunday; values are folded 7 -> 0 after expansion. */
  foldSeven?: boolean;
}

const FIELDS: FieldSpec[] = [
  { label: "minute", min: 0, max: 59 },
  { label: "hour", min: 0, max: 23 },
  { label: "day-of-month", min: 1, max: 31 },
  { label: "month", min: 1, max: 12, names: MONTH_NAMES },
  { label: "day-of-week", min: 0, max: 7, names: DOW_NAMES, foldSeven: true }
];

function parseValue(token: string, spec: FieldSpec, whole: string): number {
  const named = spec.names?.[token.toLowerCase()];
  if (named !== undefined) return named;
  if (!/^\d+$/.test(token)) {
    throw new Error(
      "invalid cron " + spec.label + " value " + JSON.stringify(token) + " in " + JSON.stringify(whole)
    );
  }
  const value = Number(token);
  if (value < spec.min || value > spec.max) {
    throw new Error(
      "cron " + spec.label + " value " + value + " out of range " + spec.min + "-" + spec.max +
        " in " + JSON.stringify(whole)
    );
  }
  return value;
}

function parseField(field: string, spec: FieldSpec): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const token = part.trim();
    if (token === "") throw new Error("empty cron " + spec.label + " field part in " + JSON.stringify(field));

    const slash = token.split("/");
    if (slash.length > 2) throw new Error("invalid cron " + spec.label + " step: " + token);
    const [rangePart, stepPart] = slash as [string, string | undefined];
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) <= 0) {
        throw new Error("invalid cron " + spec.label + " step: " + token);
      }
      step = Number(stepPart);
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = spec.min;
      end = spec.max;
    } else {
      const bounds = rangePart.split("-");
      if (bounds.length > 2 || bounds.some((bound) => bound === "")) {
        throw new Error("invalid cron " + spec.label + " range: " + token);
      }
      start = parseValue(bounds[0] as string, spec, field);
      if (bounds.length > 1) {
        end = parseValue(bounds[1] as string, spec, field);
      } else if (stepPart !== undefined) {
        // "N/step" means N-max/step (Vixie cron semantics).
        end = spec.max;
      } else {
        end = start;
      }
      if (end < start) {
        throw new Error("cron " + spec.label + " range is empty (start after end): " + token);
      }
    }

    for (let value = start; value <= end; value += step) {
      values.add(spec.foldSeven && value === 7 ? 0 : value);
    }
  }
  if (values.size === 0) throw new Error("cron " + spec.label + " field matches nothing: " + field);
  return values;
}

export interface ParsedCron {
  expression: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

/**
 * Parse and fully validate a 5-field cron expression. Every field is
 * checked — ranges, steps, names (JAN-DEC, SUN-SAT) — so a bad
 * expression fails where it is created, never silently at fire time.
 * Day-of-week 7 means Sunday and works inside ranges and steps:
 * "5-7" is Fri/Sat/Sun, "0-7" is every day, star-slash-7 is Sunday.
 */
export function parseCron(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      "cron expression needs 5 fields (minute hour day-of-month month day-of-week): " +
        JSON.stringify(expression)
    );
  }
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = FIELDS.map((spec, i) =>
    parseField(fields[i] as string, spec)
  ) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  return {
    expression,
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    // A field covering its whole range ("*", "*/1", "1-31") does not
    // restrict, so it cannot flip the dom/dow rule into OR mode.
    domRestricted: daysOfMonth.size < 31,
    dowRestricted: daysOfWeek.size < 7
  };
}

export function validateCronExpression(expression: string): void {
  parseCron(expression);
}

interface WallClock {
  minute: number;
  hour: number;
  dayOfMonth: number;
  month: number;
  dayOfWeek: number;
  year: number;
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
/**
 * Intl formatters are heavyweight (ICU data per zone) and the zone
 * string can be caller-influenced, so the cache is a small LRU:
 * at most 32 zones, oldest evicted. blud runs one configured zone
 * in practice; this only bounds abuse/mistakes.
 */
const FORMATTER_CACHE_MAX = 32;
const formatters = new Map<string, Intl.DateTimeFormat>();

function wallClock(date: Date, timeZone?: string): WallClock {
  if (!timeZone) {
    return {
      minute: date.getMinutes(),
      hour: date.getHours(),
      dayOfMonth: date.getDate(),
      month: date.getMonth() + 1,
      dayOfWeek: date.getDay(),
      year: date.getFullYear()
    };
  }
  let formatter = formatters.get(timeZone);
  if (formatter) {
    // LRU refresh: re-insert so eviction drops the stalest zone.
    formatters.delete(timeZone);
    formatters.set(timeZone, formatter);
    while (formatters.size > FORMATTER_CACHE_MAX) {
      formatters.delete(formatters.keys().next().value as string);
    }
  } else {
    // Throws RangeError on an unknown zone; callers validate at boot.
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23"
    });
    formatters.set(timeZone, formatter);
    while (formatters.size > FORMATTER_CACHE_MAX) {
      formatters.delete(formatters.keys().next().value as string);
    }
  }
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) parts[part.type] = part.value;
  return {
    minute: Number(parts.minute),
    hour: Number(parts.hour) % 24,
    dayOfMonth: Number(parts.day),
    month: Number(parts.month),
    dayOfWeek: WEEKDAY_INDEX[parts.weekday as string] ?? 0,
    year: Number(parts.year)
  };
}

function parsedMatches(parsed: ParsedCron, date: Date, timeZone?: string): boolean {
  const now = wallClock(date, timeZone);
  if (!parsed.minutes.has(now.minute)) return false;
  if (!parsed.hours.has(now.hour)) return false;
  if (!parsed.months.has(now.month)) return false;

  const domHit = parsed.daysOfMonth.has(now.dayOfMonth);
  const dowHit = parsed.daysOfWeek.has(now.dayOfWeek);
  // Standard cron rule: when both day fields restrict, either may match.
  if (parsed.domRestricted && parsed.dowRestricted) return domHit || dowHit;
  if (parsed.domRestricted) return domHit;
  if (parsed.dowRestricted) return dowHit;
  return true;
}

/**
 * Does the expression match this instant? Evaluated in `timeZone`
 * (IANA name) when given, else the server's local timezone. DST:
 * wall-clock matching means a spring-forward skipped time never fires
 * that day, and a fall-back repeated time fires once (the scheduler
 * dedupes by wall-clock minute).
 */
export function cronMatches(expression: string, date: Date, timeZone?: string): boolean {
  return parsedMatches(parseCron(expression), date, timeZone);
}

export function minuteKey(date: Date, timeZone?: string): string {
  const now = wallClock(date, timeZone);
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    now.year + "-" + pad(now.month) + "-" + pad(now.dayOfMonth) +
    "T" + pad(now.hour) + ":" + pad(now.minute)
  );
}

interface Entry extends CronEntry {
  parsed: ParsedCron;
  generation: number;
  cancelled?: boolean;
}

export interface ScheduleOptions {
  /**
   * When the job last ran (persisted lastRunAt). Seeded as the
   * last-fired minute so a restart inside the same matching minute
   * does not fire the job twice.
   */
  lastRunAt?: string | Date;
  /**
   * For newly created jobs: do not fire in the minute of creation;
   * the first fire is the next matching minute.
   */
  skipCurrentMinute?: boolean;
  /** Clock override for tests. */
  now?: Date;
}

/**
 * Fires cron entries at most once per matching wall-clock minute.
 *
 * Missed-run policy: bounded catch-up. If ticks were delayed past a
 * matching minute (free host slept, event loop stalled), the job
 * fires ONCE for the missed window — never once per missed minute —
 * provided the miss is within catchUpMs (default 60 minutes; 0
 * disables). Older misses are skipped, and a run still in flight
 * suppresses catch-up for its own job. A restart inside a matching
 * minute fires once, unless lastRunAt says it already ran then.
 */
export class Scheduler {
  private readonly entries = new Map<string, Entry>();
  private generationCounter = 0;
  private readonly tickMs: number;
  private readonly onError: (id: string, error: unknown) => void;
  private readonly timeZone?: string;
  private readonly catchUpMs: number;
  private lastTickMs: number | undefined;
  private timer?: NodeJS.Timeout;

  constructor(
    options: {
      tickMs?: number;
      onError?: (id: string, error: unknown) => void;
      timeZone?: string;
      /** Missed-minute catch-up window; default 60min, 0 disables. */
      catchUpMs?: number;
    } = {}
  ) {
    this.tickMs = options.tickMs ?? 15000;
    this.catchUpMs = options.catchUpMs ?? 60 * 60 * 1000;
    this.onError = options.onError ?? (() => undefined);
    if (options.timeZone !== undefined) {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: options.timeZone });
      } catch {
        throw new Error("invalid scheduler timezone: " + JSON.stringify(options.timeZone));
      }
      this.timeZone = options.timeZone;
    }
  }

  schedule(id: string, expression: string, onFire: () => Promise<void>, options: ScheduleOptions = {}): void {
    // Validate eagerly and completely so a bad expression fails at
    // creation, not at 3am, and never persists as a job that cannot fire.
    const parsed = parseCron(expression);
    // Replacement must not overlap a still-running previous entry:
    // carry its running flag + last-fired key into the new entry.
    const previous = this.entries.get(id);
    if (previous) previous.cancelled = true;
    const entry: Entry = {
      id, expression, onFire, parsed,
      generation: ++this.generationCounter,
      ...(previous?.running ? { running: true } : {}),
      ...(previous?.lastFiredKey ? { lastFiredKey: previous.lastFiredKey } : {})
    };
    if (options.lastRunAt !== undefined) {
      const last = options.lastRunAt instanceof Date ? options.lastRunAt : new Date(options.lastRunAt);
      if (!Number.isNaN(last.getTime())) entry.lastFiredKey = minuteKey(last, this.timeZone);
    } else if (options.skipCurrentMinute) {
      entry.lastFiredKey = minuteKey(options.now ?? new Date(), this.timeZone);
    }
    this.entries.set(id, entry);
  }

  unschedule(id: string): boolean {
    const entry = this.entries.get(id);
    if (entry) entry.cancelled = true;
    return this.entries.delete(id);
  }

  /** True while a run for id is in flight (claim lease held). */
  isRunning(id: string): boolean {
    return this.entries.get(id)?.running === true;
  }

  list(): { id: string; expression: string }[] {
    return [...this.entries.values()].map((entry) => ({ id: entry.id, expression: entry.expression }));
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  tick(now: Date = new Date()): void {
    const key = minuteKey(now, this.timeZone);
    // Minutes that elapsed since the previous tick without a tick
    // landing in them (sleep/stall), bounded by the catch-up window.
    const missed: Date[] = [];
    if (this.lastTickMs !== undefined && this.catchUpMs > 0) {
      const from = Math.max(this.lastTickMs + 60_000, now.getTime() - this.catchUpMs);
      const firstMinute = Math.ceil(from / 60_000) * 60_000;
      for (let at = firstMinute; at < now.getTime() - 30_000; at += 60_000) {
        missed.push(new Date(at));
      }
    }
    this.lastTickMs = now.getTime();
    // Stagger simultaneous fires (boot catch-up / top-of-hour bursts)
    // by a few ms each so they don't all hit the model gate at once.
    let stagger = 0;
    for (const entry of [...this.entries.values()]) {
      if (entry.cancelled || entry.running) continue;
      if (entry.lastFiredKey === key) continue;
      const dueNow = parsedMatches(entry.parsed, now, this.timeZone);
      const dueMissed =
        !dueNow &&
        missed.some(
          (at) =>
            minuteKey(at, this.timeZone) !== entry.lastFiredKey &&
            parsedMatches(entry.parsed, at, this.timeZone)
        );
      if (!dueNow && !dueMissed) continue;
      // Claim BEFORE running: the lease (lastFiredKey + running) is
      // taken synchronously, so a concurrent tick/restart-seed in the
      // same minute cannot double-fire.
      entry.lastFiredKey = key;
      entry.running = true;
      const generation = entry.generation;
      const delay = stagger;
      stagger += 25;
      const run = (): void => {
        if (entry.cancelled || this.entries.get(entry.id) !== entry || entry.generation !== generation) {
          entry.running = false;
          return;
        }
        void entry
          .onFire()
          .catch((error) => this.onError(entry.id, error))
          .finally(() => {
            entry.running = false;
            // If replaced while running, the replacement inherited
            // running=true; release it now the old run finished.
            const current = this.entries.get(entry.id);
            if (current && current !== entry) current.running = false;
          });
      };
      if (delay > 0) {
        const timer = setTimeout(run, delay);
        timer.unref?.();
      } else {
        run();
      }
    }
  }
}
