import { fetchLimited, type FetchResult } from "@blud/computer/http.js";
import { readTextFile } from "@blud/computer/fs.js";
import { numberArg, stringArg, ToolError, type ToolContext, type ToolRegistry } from "../tools.js";

/**
 * Web / information tools backed by free, no-key public services.
 *
 * Every HTTP request goes through fetchLimited (SSRF-guarded, DNS-pinned)
 * with the operator's fetch timeout/byte cap and the turn's abort signal.
 * `fetchFn` is injectable so tests can serve canned responses; production
 * callers use the default. Zero third-party dependencies: HTML/RSS/ICS
 * parsing is deliberately small regex/text processing, not a DOM.
 */
export type FetchFn = typeof fetchLimited;

const USER_AGENT = "blud/1.0.0 (personal agent; https://github.com/vectolith/blud)";

function clampLimit(args: Record<string, unknown>, fallback: number, max: number): number {
  const raw = Math.floor(numberArg(args, "limit", fallback));
  return Math.min(Math.max(raw, 1), max);
}

async function get(
  fetchFn: FetchFn,
  ctx: ToolContext,
  url: string,
  headers?: Record<string, string>
): Promise<FetchResult> {
  return fetchFn(url, {
    timeoutMs: ctx.config.fetch.timeoutMs,
    maxBytes: ctx.config.fetch.maxBytes,
    headers: { "user-agent": USER_AGENT, ...(headers ?? {}) },
    signal: ctx.signal
  });
}

async function getOk(
  fetchFn: FetchFn,
  ctx: ToolContext,
  url: string,
  what: string,
  headers?: Record<string, string>
): Promise<FetchResult> {
  const result = await get(fetchFn, ctx, url, headers);
  if (result.status < 200 || result.status >= 300) {
    throw new ToolError(what + " failed with HTTP " + result.status);
  }
  return result;
}

async function getJson(
  fetchFn: FetchFn,
  ctx: ToolContext,
  url: string,
  what: string,
  headers?: Record<string, string>
): Promise<unknown> {
  const result = await getOk(fetchFn, ctx, url, what, headers);
  try {
    return JSON.parse(result.text) as unknown;
  } catch {
    throw new ToolError(what + " returned invalid JSON");
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/* ------------------------------------------------------------------ */
/* HTML / XML text helpers                                             */
/* ------------------------------------------------------------------ */

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»",
  deg: "°", middot: "·", bull: "•", eacute: "é", egrave: "è", agrave: "à",
  ccedil: "ç", ntilde: "ñ", ouml: "ö", uuml: "ü", auml: "ä", szlig: "ß"
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#(?:[xX][0-9a-fA-F]+|[0-9]+)|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? safeCodePoint(code, whole) : whole;
    }
    if (body.startsWith("#")) {
      const code = parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? safeCodePoint(code, whole) : whole;
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

function safeCodePoint(code: number, fallback: string): string {
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fallback;
}

/** Tags -> text: block boundaries become newlines, entities decoded.
 * Linear state machine (no nested-quantifier regex over hostile HTML):
 * comments and script/style bodies are dropped, quoted attribute
 * values may contain ">", input is capped. */
export function htmlToText(html: string): string {
  const input = html.length > 2_000_000 ? html.slice(0, 2_000_000) : html;
  let out = "";
  let i = 0;
  const BLOCK = new Set(["p","div","section","article","main","li","ul","ol","tr","h1","h2","h3","h4","h5","h6","blockquote","pre","table","br"]);
  while (i < input.length) {
    const lt = input.indexOf("<", i);
    if (lt === -1) { out += input.slice(i); break; }
    out += input.slice(i, lt);
    if (input.startsWith("<!--", lt)) {
      const endComment = input.indexOf("-->", lt + 4);
      i = endComment === -1 ? input.length : endComment + 3;
      out += " ";
      continue;
    }
    // Scan tag honoring quoted attribute values.
    let j = lt + 1;
    let quote = "";
    while (j < input.length) {
      const ch = input[j] as string;
      if (quote) { if (ch === quote) quote = ""; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
      j += 1;
    }
    if (j >= input.length) break; // unterminated tag: drop tail
    const tagInner = input.slice(lt + 1, j).trim();
    const closing = tagInner.startsWith("/");
    const name = (closing ? tagInner.slice(1) : tagInner).split(/[\s/>]/)[0]?.toLowerCase() ?? "";
    i = j + 1;
    if (!closing && (name === "script" || name === "style" || name === "noscript" || name === "template")) {
      const closeAt = input.toLowerCase().indexOf("</" + name, i);
      if (closeAt === -1) { i = input.length; }
      else {
        const gt = input.indexOf(">", closeAt);
        i = gt === -1 ? input.length : gt + 1;
      }
      out += " ";
      continue;
    }
    if (name === "li" && !closing) out += "\n- ";
    else if (BLOCK.has(name)) out += "\n\n";
    else out += " ";
  }
  const text = decodeEntities(out);
  return text
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripBlocks(html: string, tags: string[]): string {
  // Linear scan removal of named blocks (script/style/etc).
  let out = html.length > 2_000_000 ? html.slice(0, 2_000_000) : html;
  for (const tag of tags) {
    const lower = out.toLowerCase();
    let result = "";
    let i = 0;
    for (;;) {
      const open = lower.indexOf("<" + tag, i);
      if (open === -1) { result += out.slice(i); break; }
      const after = lower[open + tag.length + 1];
      if (after !== undefined && !/[\s/>]/.test(after)) {
        result += out.slice(i, open + tag.length + 1);
        i = open + tag.length + 1;
        continue;
      }
      result += out.slice(i, open) + " ";
      const close = lower.indexOf("</" + tag, open);
      if (close === -1) { i = out.length; break; }
      const gt = out.indexOf(">", close);
      i = gt === -1 ? out.length : gt + 1;
    }
    out = result;
  }
  return out;
}

function attr(tag: string, name: string): string | undefined {
  const match = new RegExp("\\b" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i").exec(tag);
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value === undefined ? undefined : decodeEntities(value);
}

/* ------------------------------------------------------------------ */
/* web_search — DuckDuckGo HTML                                        */
/* ------------------------------------------------------------------ */

function unwrapDdgHref(href: string): string | undefined {
  try {
    const url = new URL(href.startsWith("//") ? "https:" + href : href, "https://html.duckduckgo.com");
    const uddg = url.searchParams.get("uddg");
    const target = uddg ?? url.toString();
    // Only http(s) results ever surface: a javascript:/data: href in
    // search markup must not become a citable "result".
    let parsed: URL;
    try { parsed = new URL(target); } catch { return undefined; }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.hostname === "duckduckgo.com" || parsed.hostname.endsWith(".duckduckgo.com")) {
      return undefined; // ads / internal links
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function parseDdg(html: string, limit: number): { title: string; url: string; snippet: string }[] {
  const titles: { title: string; url: string }[] = [];
  for (const match of html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gi)) {
    const anchor = match[0];
    const openTag = /^<a\b[^>]*>/i.exec(anchor)?.[0] ?? "";
    if (!/\bresult__a\b/.test(attr(openTag, "class") ?? "")) continue;
    const href = attr(openTag, "href");
    const url = href ? unwrapDdgHref(href) : undefined;
    if (!url) continue;
    titles.push({ title: htmlToText(anchor), url });
  }
  const snippets: string[] = [];
  for (const match of html.matchAll(/<(?:a|div|td)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/gi)) {
    snippets.push(htmlToText(match[1] as string));
  }
  return titles.slice(0, limit).map((entry, i) => ({ ...entry, snippet: snippets[i] ?? "" }));
}

/* ------------------------------------------------------------------ */
/* weather — Open-Meteo                                                */
/* ------------------------------------------------------------------ */

const WEATHER_CODES: Record<number, string> = {
  0: "clear sky", 1: "mainly clear", 2: "partly cloudy", 3: "overcast",
  45: "fog", 48: "depositing rime fog",
  51: "light drizzle", 53: "moderate drizzle", 55: "dense drizzle",
  56: "light freezing drizzle", 57: "dense freezing drizzle",
  61: "slight rain", 63: "moderate rain", 65: "heavy rain",
  66: "light freezing rain", 67: "heavy freezing rain",
  71: "slight snow", 73: "moderate snow", 75: "heavy snow", 77: "snow grains",
  80: "slight rain showers", 81: "moderate rain showers", 82: "violent rain showers",
  85: "slight snow showers", 86: "heavy snow showers",
  95: "thunderstorm", 96: "thunderstorm with slight hail", 99: "thunderstorm with heavy hail"
};

function weatherText(code: unknown): string {
  const n = num(code);
  return n === undefined ? "unknown" : (WEATHER_CODES[n] ?? "weather code " + n);
}

/* ------------------------------------------------------------------ */
/* calculate — safe recursive-descent arithmetic, no eval              */
/* ------------------------------------------------------------------ */

type Token =
  | { kind: "number"; value: number }
  | { kind: "ident"; value: string }
  | { kind: "op"; value: string };

const CALC_FUNCTIONS: Record<string, { min: number; max: number; fn: (...xs: number[]) => number }> = {
  sqrt: { min: 1, max: 1, fn: Math.sqrt },
  abs: { min: 1, max: 1, fn: Math.abs },
  round: { min: 1, max: 1, fn: Math.round },
  floor: { min: 1, max: 1, fn: Math.floor },
  ceil: { min: 1, max: 1, fn: Math.ceil },
  min: { min: 1, max: Infinity, fn: (...xs) => Math.min(...xs) },
  max: { min: 1, max: Infinity, fn: (...xs) => Math.max(...xs) }
};

const CALC_CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E };

function tokenize(expression: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expression.length) {
    const ch = expression[i] as string;
    if (/\s/.test(ch)) { i += 1; continue; }
    const rest = expression.slice(i);
    const number = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
    if (number) {
      tokens.push({ kind: "number", value: Number(number[0]) });
      i += number[0].length;
      continue;
    }
    const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (ident) {
      tokens.push({ kind: "ident", value: ident[0].toLowerCase() });
      i += ident[0].length;
      continue;
    }
    if ("+-*/%^(),".includes(ch)) {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    throw new ToolError("calculate: unexpected character " + JSON.stringify(ch));
  }
  return tokens;
}

export function evaluateExpression(expression: string): number {
  if (expression.length > 500) throw new ToolError("calculate: expression too long (max 500 chars)");
  const tokens = tokenize(expression);
  if (tokens.length === 0) throw new ToolError("calculate: empty expression");
  let pos = 0;

  const peek = (): Token | undefined => tokens[pos];
  const isOp = (value: string): boolean => {
    const t = peek();
    return t?.kind === "op" && t.value === value;
  };
  const fail: (message: string) => never = (message) => {
    throw new ToolError("calculate: " + message);
  };

  function parseExpr(): number {
    let value = parseTerm();
    while (isOp("+") || isOp("-")) {
      const op = (tokens[pos++] as Token).value as string;
      const rhs = parseTerm();
      value = op === "+" ? value + rhs : value - rhs;
    }
    return value;
  }

  function parseTerm(): number {
    let value = parseFactor();
    for (;;) {
      if (isOp("*") || isOp("/") || isOp("%")) {
        const op = (tokens[pos++] as Token).value as string;
        const rhs = parseFactor();
        value = op === "*" ? value * rhs : op === "/" ? value / rhs : value % rhs;
      } else if (isOp("(") || peek()?.kind === "ident") {
        value = value * parseFactor(); // implicit multiplication: 2pi, 2(3+1)
      } else {
        return value;
      }
    }
  }

  function parseFactor(): number {
    const base = parseUnary();
    if (isOp("^")) {
      pos += 1;
      return base ** parseFactor(); // right-associative
    }
    return base;
  }

  let depth = 0;
  function parseUnary(): number {
    if (isOp("-") || isOp("+")) {
      const op = (tokens[pos++] as Token).value as string;
      depth += 1;
      if (depth > 100) fail("expression nested too deeply");
      const value = parseUnary();
      depth -= 1;
      return op === "-" ? -value : value;
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    const token = peek();
    if (!token) fail("unexpected end of expression");
    if (token.kind === "number") { pos += 1; return token.value; }
    if (token.kind === "op" && token.value === "(") {
      pos += 1;
      depth += 1;
      if (depth > 100) fail("expression nested too deeply");
      const value = parseExpr();
      depth -= 1;
      if (!isOp(")")) fail("missing closing parenthesis");
      pos += 1;
      return value;
    }
    if (token.kind === "ident") {
      pos += 1;
      const name = token.value;
      if (Object.hasOwn(CALC_CONSTANTS, name) && !isOp("(")) return CALC_CONSTANTS[name] as number;
      const spec = Object.hasOwn(CALC_FUNCTIONS, name) ? CALC_FUNCTIONS[name] : undefined;
      if (!spec) fail("unknown identifier: " + name);
      if (!isOp("(")) fail(name + " must be called like " + name + "(...)");
      pos += 1;
      const args: number[] = [];
      if (!isOp(")")) {
        args.push(parseExpr());
        while (isOp(",")) { pos += 1; args.push(parseExpr()); }
      }
      if (!isOp(")")) fail("missing closing parenthesis after " + name + "(...");
      pos += 1;
      if (args.length < spec.min || args.length > spec.max) {
        fail(name + " takes " + (spec.max === Infinity ? "at least " + spec.min : String(spec.min)) + " argument(s)");
      }
      return spec.fn(...args);
    }
    return fail("unexpected token: " + String(token.value));
  }

  const result = parseExpr();
  if (pos !== tokens.length) fail("unexpected trailing input");
  if (!Number.isFinite(result)) fail("result is not a finite number");
  return result;
}

/* ------------------------------------------------------------------ */
/* calendar_read — minimal ICS                                         */
/* ------------------------------------------------------------------ */

/** UTC instant for a wall-clock time in an IANA zone (Intl offset trick). */
function zonedWallTimeToUtc(
  parts: { y: number; mo: number; d: number; h: number; mi: number; s: number },
  timeZone: string
): Date {
  const asUtc = Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s);
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  });
  // Two passes settle DST-transition edges.
  let utc = asUtc;
  for (let pass = 0; pass < 2; pass += 1) {
    const seen: Record<string, number> = {};
    for (const part of dtf.formatToParts(new Date(utc))) {
      if (part.type !== "literal") seen[part.type] = Number(part.value);
    }
    const seenAsUtc = Date.UTC(
      seen.year as number, (seen.month as number) - 1, seen.day as number,
      (seen.hour as number) % 24, seen.minute as number, seen.second as number
    );
    utc = asUtc - (seenAsUtc - utc);
  }
  return new Date(utc);
}

function parseIcsDate(value: string, params: Record<string, string>): { date: Date; allDay: boolean } | undefined {
  const v = value.trim();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (dateOnly) {
    const y = Number(dateOnly[1]), mo = Number(dateOnly[2]), d = Number(dateOnly[3]);
    const check = new Date(Date.UTC(y, mo - 1, d));
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
      return undefined;
    }
    return { date: check, allDay: true };
  }
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/.exec(v);
  if (!dt) {
    const fallback = new Date(v);
    return Number.isNaN(fallback.getTime()) ? undefined : { date: fallback, allDay: false };
  }
  const parts = {
    y: Number(dt[1]), mo: Number(dt[2]), d: Number(dt[3]),
    h: Number(dt[4]), mi: Number(dt[5]), s: Number(dt[6] ?? 0)
  };
  // Reject rollover dates (20261340T99...) instead of silently
  // normalizing them into a different event time.
  const check = new Date(Date.UTC(parts.y, parts.mo - 1, parts.d));
  if (
    check.getUTCFullYear() !== parts.y || check.getUTCMonth() !== parts.mo - 1 ||
    check.getUTCDate() !== parts.d || parts.h > 23 || parts.mi > 59 || parts.s > 60
  ) return undefined;
  if (dt[7] === "Z" || !params.TZID) {
    // Floating times (no Z, no TZID) are read as UTC; noted to the caller.
    return { date: new Date(Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s)), allDay: false };
  }
  try {
    return { date: zonedWallTimeToUtc(parts, params.TZID), allDay: false };
  } catch {
    return { date: new Date(Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s)), allDay: false };
  }
}

function unescapeIcsText(value: string): string {
  return value
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .trim();
}

interface IcsEvent {
  summary: string;
  start: string;
  end?: string;
  allDay?: boolean;
  location?: string;
  description?: string;
  recurring?: string;
}

function parseIcs(text: string, after: Date, limit: number): { events: IcsEvent[]; notes: string[] } {
  // Unfold continuation lines (CRLF followed by space/tab).
  const lines = text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  const notes: string[] = [];
  const found: { event: IcsEvent; startMs: number; endMs: number }[] = [];
  let current: Map<string, { value: string; params: Record<string, string> }> | undefined;
  let recurringCount = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "BEGIN:VEVENT") { current = new Map(); continue; }
    if (trimmed === "END:VEVENT") {
      if (current) {
        const startField = current.get("DTSTART");
        const start = startField ? parseIcsDate(startField.value, startField.params) : undefined;
        if (start) {
          const endField = current.get("DTEND");
          const end = endField ? parseIcsDate(endField.value, endField.params) : undefined;
          const recurring = current.has("RRULE");
          if (recurring) recurringCount += 1;
          const event: IcsEvent = {
            summary: unescapeIcsText(current.get("SUMMARY")?.value ?? "(no title)").slice(0, 500),
            start: start.date.toISOString(),
            ...(end ? { end: end.date.toISOString() } : {}),
            ...(start.allDay ? { allDay: true } : {}),
            ...(current.get("LOCATION") ? { location: unescapeIcsText(current.get("LOCATION")?.value as string).slice(0, 500) } : {}),
            ...(current.get("DESCRIPTION")
              ? { description: unescapeIcsText(current.get("DESCRIPTION")?.value as string).slice(0, 500) }
              : {}),
            ...(recurring ? { recurring: "RRULE present; recurrence not expanded, first occurrence only" } : {})
          };
          found.push({ event, startMs: start.date.getTime(), endMs: end?.date.getTime() ?? start.date.getTime() });
        }
      }
      current = undefined;
      continue;
    }
    if (!current) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const [namePart, ...paramParts] = (line.slice(0, colon) as string).split(";");
    const params: Record<string, string> = {};
    for (const param of paramParts) {
      const eq = param.indexOf("=");
      if (eq !== -1) params[param.slice(0, eq).toUpperCase()] = param.slice(eq + 1).replace(/^"|"$/g, "");
    }
    current.set((namePart as string).toUpperCase(), { value: line.slice(colon + 1), params });
  }

  if (recurringCount > 0) {
    notes.push(recurringCount + " recurring event(s): RRULE is not expanded, only the first occurrence is listed.");
  }
  const upcoming = found
    .filter(({ endMs }) => endMs >= after.getTime())
    .sort((a, b) => a.startMs - b.startMs)
    .slice(0, limit)
    .map(({ event }) => event);
  return { events: upcoming, notes };
}

/* ------------------------------------------------------------------ */
/* currency_convert — Frankfurter + CoinGecko for crypto               */
/* ------------------------------------------------------------------ */

const CRYPTO_IDS: Record<string, string> = {
  BTC: "bitcoin", ETH: "ethereum", SOL: "solana", XRP: "ripple",
  DOGE: "dogecoin", ADA: "cardano", LTC: "litecoin", DOT: "polkadot",
  LINK: "chainlink", AVAX: "avalanche-2", MATIC: "matic-network", USDT: "tether", USDC: "usd-coin"
};

async function cryptoUsdPrice(fetchFn: FetchFn, ctx: ToolContext, code: string): Promise<number> {
  const id = CRYPTO_IDS[code] as string;
  const data = asRecord(await getJson(
    fetchFn, ctx,
    "https://api.coingecko.com/api/v3/simple/price?ids=" + id + "&vs_currencies=usd",
    "currency_convert (CoinGecko)"
  ));
  const price = num(asRecord(data[id]).usd);
  if (price === undefined || price <= 0) {
    throw new ToolError("currency_convert: no CoinGecko price for " + code);
  }
  return price;
}

async function fiatPerUsd(fetchFn: FetchFn, ctx: ToolContext, code: string): Promise<number> {
  if (code === "USD") return 1;
  const data = asRecord(await getJson(
    fetchFn, ctx,
    "https://api.frankfurter.app/latest?amount=1&from=USD&to=" + code,
    "currency_convert (Frankfurter)"
  ));
  const rate = num(asRecord(data.rates)[code]);
  if (rate === undefined || rate <= 0) throw new ToolError("currency_convert: unknown currency code " + code);
  return rate;
}

/* ------------------------------------------------------------------ */
/* Registration                                                        */
/* ------------------------------------------------------------------ */

export function registerWebTools(registry: ToolRegistry, fetchFn: FetchFn = fetchLimited): void {
  registry.register({
    name: "web_search",
    description:
      "Search the web via DuckDuckGo and return result titles, URLs and snippets. Use web_read to open a result.",
    group: "web",
    keywords: ["search", "web", "internet", "google", "look up", "find online", "duckduckgo"],
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        limit: { type: "number", description: "Max results (default 10, max 25)." }
      },
      required: ["query"]
    },
    async run(args, ctx) {
      const query = stringArg(args, "query").trim();
      if (!query) throw new ToolError("web_search: query must not be empty");
      if (query.length > 500) throw new ToolError("web_search: query too long (max 500 chars)");
      const limit = clampLimit(args, 10, 25);
      const result = await get(
        fetchFn, ctx,
        "https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query),
        { accept: "text/html" }
      );
      const blocked = /anomaly|captcha|bots use duckduckgo|unusual traffic/i.test(result.text);
      if (result.status !== 200 || blocked) {
        throw new ToolError(
          "web_search: DuckDuckGo blocked or refused the request (HTTP " + result.status + "); try again later"
        );
      }
      const results = parseDdg(result.text, limit);
      if (results.length === 0) {
        throw new ToolError("web_search: no results parsed for " + JSON.stringify(query) + " (page may have changed or be empty)");
      }
      return { query, results };
    }
  });

  registry.register({
    name: "web_read",
    description:
      "Fetch a web page and return its title and readable text (navigation/scripts stripped, capped at ~24000 chars).",
    group: "web",
    keywords: ["read", "url", "webpage", "article", "fetch page", "open link", "website"],
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "http(s) URL to read." } },
      required: ["url"]
    },
    async run(args, ctx) {
      const url = stringArg(args, "url").trim();
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new ToolError("web_read: invalid url: " + url);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new ToolError("web_read: only http and https urls are allowed");
      }
      if (parsed.username || parsed.password) {
        throw new ToolError("web_read: urls with embedded credentials are not allowed");
      }
      const result = await getOk(fetchFn, ctx, url, "web_read", { accept: "text/html, text/plain" });
      const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(result.text);
      const title = titleMatch ? htmlToText(titleMatch[1] as string) : "";
      let body = stripBlocks(result.text, [
        "script", "style", "nav", "header", "footer", "aside", "form", "noscript", "svg", "iframe", "button"
      ]);
      // Prefer the article/main region when the page marks one up.
      const main = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(body) ??
        /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(body);
      if (main && htmlToText(main[1] as string).length >= 200) body = main[1] as string;
      const full = htmlToText(body);
      const cap = 24000;
      return {
        url: result.url,
        title,
        text: full.slice(0, cap),
        truncated: result.truncated || full.length > cap
      };
    }
  });

  registry.register({
    name: "weather",
    description:
      "Current weather and 3-day forecast (Open-Meteo, no key) for a place name or latitude/longitude. Temperatures in °C.",
    group: "weather",
    keywords: ["weather", "forecast", "temperature", "rain", "snow", "hot", "cold", "climate"],
    parameters: {
      type: "object",
      properties: {
        place: { type: "string", description: "City/place name, e.g. 'Lagos' or 'Berlin, Germany'." },
        latitude: { type: "number" },
        longitude: { type: "number" }
      },
      required: []
    },
    async run(args, ctx) {
      let latitude = num(args.latitude);
      let longitude = num(args.longitude);
      let place: string | undefined;
      if (latitude === undefined || longitude === undefined) {
        const name = typeof args.place === "string" ? args.place.trim() : "";
        if (!name) throw new ToolError("weather: give either place or latitude+longitude");
        const geo = asRecord(await getJson(
          fetchFn, ctx,
          "https://geocoding-api.open-meteo.com/v1/search?name=" + encodeURIComponent(name) + "&count=1&language=en&format=json",
          "weather (geocoding)"
        ));
        const first = asRecord(asArray(geo.results)[0]);
        latitude = num(first.latitude);
        longitude = num(first.longitude);
        if (latitude === undefined || longitude === undefined) {
          throw new ToolError("weather: place not found: " + name);
        }
        place = [str(first.name), str(first.admin1), str(first.country)].filter(Boolean).join(", ");
      }
      if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
        throw new ToolError("weather: latitude must be -90..90 and longitude -180..180");
      }
      const forecast = asRecord(await getJson(
        fetchFn, ctx,
        "https://api.open-meteo.com/v1/forecast?latitude=" + latitude + "&longitude=" + longitude +
          "&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,wind_speed_10m" +
          "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max" +
          "&forecast_days=3&timezone=auto",
        "weather (forecast)"
      ));
      const current = asRecord(forecast.current);
      const daily = asRecord(forecast.daily);
      const dates = asArray(daily.time);
      const codes = asArray(daily.weather_code);
      const maxes = asArray(daily.temperature_2m_max);
      const mins = asArray(daily.temperature_2m_min);
      const precip = asArray(daily.precipitation_probability_max);
      return {
        ...(place ? { place } : {}),
        latitude,
        longitude,
        timezone: str(forecast.timezone),
        current: {
          time: str(current.time),
          condition: weatherText(current.weather_code),
          temperatureC: num(current.temperature_2m),
          feelsLikeC: num(current.apparent_temperature),
          humidityPercent: num(current.relative_humidity_2m),
          windSpeedKmh: num(current.wind_speed_10m),
          isDay: current.is_day === 1
        },
        daily: dates.map((date, i) => ({
          date: str(date),
          condition: weatherText(codes[i]),
          tempMaxC: num(maxes[i]),
          tempMinC: num(mins[i]),
          precipitationProbabilityMaxPercent: num(precip[i])
        }))
      };
    }
  });

  registry.register({
    name: "places_search",
    description:
      "Search OpenStreetMap (Nominatim) for places/addresses; returns name, address, coordinates and OSM link. " +
      "Nominatim usage policy: light, user-triggered queries only (max ~1/sec, no bulk or autocomplete use); data © OpenStreetMap contributors.",
    group: "places",
    keywords: ["places", "address", "location", "map", "nearby", "restaurant", "shop", "coordinates", "geocode"],
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Place or address to find." },
        limit: { type: "number", description: "Max results (default 10, max 25)." }
      },
      required: ["query"]
    },
    async run(args, ctx) {
      const query = stringArg(args, "query").trim();
      if (!query) throw new ToolError("places_search: query must not be empty");
      if (query.length > 500) throw new ToolError("places_search: query too long (max 500 chars)");
      const limit = clampLimit(args, 10, 25);
      // Nominatim requires an identifying User-Agent (set in get()) and
      // forbids heavy/bulk use; this is one request per tool call.
      const data = await getJson(
        fetchFn, ctx,
        "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=" + limit + "&q=" + encodeURIComponent(query),
        "places_search",
        { accept: "application/json" }
      );
      const places = asArray(data).map((item) => {
        const entry = asRecord(item);
        const address = str(entry.display_name) ?? "";
        const osmType = str(entry.osm_type);
        const osmId = num(entry.osm_id);
        const lat = Number(entry.lat);
        const lon = Number(entry.lon);
        return {
          name: str(entry.name) ?? address.split(",")[0]?.trim() ?? "",
          address,
          latitude: Number.isFinite(lat) && lat >= -90 && lat <= 90 ? lat : undefined,
          longitude: Number.isFinite(lon) && lon >= -180 && lon <= 180 ? lon : undefined,
          type: str(entry.type) ?? str(entry.class),
          url: osmType && ["node", "way", "relation"].includes(osmType) && osmId !== undefined
            ? "https://www.openstreetmap.org/" + osmType + "/" + osmId
            : undefined
        };
      });
      return { query, places, attribution: "© OpenStreetMap contributors" };
    }
  });

  registry.register({
    name: "news",
    description: "Latest headlines from Google News RSS, optionally filtered by a search query.",
    group: "news",
    keywords: ["news", "headlines", "breaking", "current events", "articles"],
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional topic to search headlines for." },
        limit: { type: "number", description: "Max articles (default 10, max 20)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const limit = clampLimit(args, 10, 20);
      const url = query
        ? "https://news.google.com/rss/search?q=" + encodeURIComponent(query) + "&hl=en-US&gl=US&ceid=US:en"
        : "https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en";
      const result = await getOk(fetchFn, ctx, url, "news", { accept: "application/rss+xml, application/xml, text/xml" });
      const field = (item: string, tag: string): string | undefined => {
        const match = new RegExp("<" + tag + "\\b[^>]*>([\\s\\S]*?)<\\/" + tag + ">", "i").exec(item);
        if (!match) return undefined;
        const raw = (match[1] as string).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
        const text = htmlToText(raw);
        return text.length > 0 ? text : undefined;
      };
      const articles = [...result.text.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)]
        .slice(0, limit)
        .map((match) => {
          const item = match[1] as string;
          return {
            title: field(item, "title"),
            link: field(item, "link"),
            publishedAt: field(item, "pubDate"),
            source: field(item, "source")
          };
        })
        .map((article) => ({
          ...article,
          link: article.link && /^https?:\/\//i.test(article.link) ? article.link : undefined
        }))
        .filter((article) => article.title || article.link);
      if (articles.length === 0) throw new ToolError("news: no articles parsed from the feed");
      return { ...(query ? { query } : {}), articles };
    }
  });

  registry.register({
    name: "translate",
    description:
      "Translate text between languages (MyMemory, free). Give target language code (e.g. 'es', 'fr', 'yo'); source defaults to autodetect.",
    group: "language",
    keywords: ["translate", "translation", "language", "spanish", "french", "german", "yoruba", "hausa", "igbo"],
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to translate (max 500 chars)." },
        to: { type: "string", description: "Target language code, e.g. 'es'." },
        from: { type: "string", description: "Source language code; default 'autodetect'." }
      },
      required: ["text", "to"]
    },
    async run(args, ctx) {
      const text = stringArg(args, "text");
      const to = stringArg(args, "to").trim().toLowerCase();
      const from = (typeof args.from === "string" && args.from.trim() ? args.from.trim() : "autodetect").toLowerCase();
      if (!text.trim()) throw new ToolError("translate: text must not be empty");
      if (text.length > 500) throw new ToolError("translate: text too long for the free MyMemory API (max 500 chars)");
      for (const [label, code] of [["to", to], ["from", from]] as const) {
        if (!/^(autodetect|[a-z]{2,3}(-[a-z]{2,4})?)$/.test(code) || (label === "to" && code === "autodetect")) {
          throw new ToolError("translate: " + label + " must be a language code like 'es' or 'pt-BR'");
        }
      }
      const data = asRecord(await getJson(
        fetchFn, ctx,
        "https://api.mymemory.translated.net/get?q=" + encodeURIComponent(text) +
          "&langpair=" + encodeURIComponent(from + "|" + to),
        "translate"
      ));
      const responseData = asRecord(data.responseData);
      const translation = str(responseData.translatedText);
      const status = data.responseStatus;
      if (!translation || (status !== undefined && String(status) !== "200")) {
        throw new ToolError(
          "translate: MyMemory could not translate (" + (str(data.responseDetails) ?? "status " + String(status)) + ")"
        );
      }
      return {
        text,
        translation,
        from,
        to,
        match: num(responseData.match)
      };
    }
  });

  registry.register({
    name: "currency_convert",
    description:
      "Convert an amount between currencies (Frankfurter/ECB rates). Major crypto (BTC, ETH, SOL, ...) via CoinGecko. Codes like USD, EUR, NGN, BTC.",
    group: "finance",
    keywords: ["currency", "convert", "exchange rate", "usd", "eur", "ngn", "naira", "dollar", "bitcoin", "crypto", "money"],
    parameters: {
      type: "object",
      properties: {
        amount: { type: "number", description: "Amount to convert (default 1)." },
        from: { type: "string", description: "Source currency code, e.g. 'USD'." },
        to: { type: "string", description: "Target currency code, e.g. 'NGN'." }
      },
      required: ["from", "to"]
    },
    async run(args, ctx) {
      const amount = numberArg(args, "amount", 1);
      if (!Number.isFinite(amount) || amount < 0 || amount > 1e15) {
        throw new ToolError("currency_convert: amount must be a non-negative number up to 1e15");
      }
      const from = stringArg(args, "from").trim().toUpperCase();
      const to = stringArg(args, "to").trim().toUpperCase();
      for (const code of [from, to]) {
        if (!/^[A-Z]{3,5}$/.test(code)) {
          throw new ToolError("currency_convert: invalid currency code: " + code);
        }
      }
      if (from === to) return { amount, from, to, converted: amount, rate: 1, source: "identity" };

      const fromCrypto = Object.hasOwn(CRYPTO_IDS, from);
      const toCrypto = Object.hasOwn(CRYPTO_IDS, to);
      if (fromCrypto || toCrypto) {
        // Route through USD: crypto price from CoinGecko, fiat leg (if any)
        // from Frankfurter.
        const fromUsd = fromCrypto ? await cryptoUsdPrice(fetchFn, ctx, from) : 1 / (await fiatPerUsd(fetchFn, ctx, from));
        const toUsd = toCrypto ? await cryptoUsdPrice(fetchFn, ctx, to) : 1 / (await fiatPerUsd(fetchFn, ctx, to));
        const rate = fromUsd / toUsd;
        return { amount, from, to, converted: amount * rate, rate, source: "CoinGecko" + (!fromCrypto || !toCrypto ? " + Frankfurter" : "") };
      }

      const data = asRecord(await getJson(
        fetchFn, ctx,
        "https://api.frankfurter.app/latest?amount=" + amount + "&from=" + from + "&to=" + to,
        "currency_convert"
      ));
      const converted = num(asRecord(data.rates)[to]);
      if (converted === undefined || !Number.isFinite(converted)) {
        throw new ToolError("currency_convert: no rate for " + from + " -> " + to + " (check the currency codes)");
      }
      return {
        amount,
        from,
        to,
        converted,
        rate: amount === 0 ? undefined : converted / amount,
        date: str(data.date),
        source: "Frankfurter (ECB reference rates)"
      };
    }
  });

  registry.register({
    name: "calculate",
    description:
      "Evaluate an arithmetic expression safely: + - * / % ^, parentheses, sqrt/abs/round/floor/ceil/min/max, constants pi and e. E.g. 'sqrt(144) + 2^10'.",
    group: "math",
    keywords: ["calculate", "math", "arithmetic", "compute", "sum", "multiply", "divide", "percentage", "sqrt"],
    parameters: {
      type: "object",
      properties: { expression: { type: "string" } },
      required: ["expression"]
    },
    async run(args) {
      const expression = stringArg(args, "expression");
      return { expression, result: evaluateExpression(expression) };
    }
  });

  registry.register({
    name: "datetime",
    description:
      "Current date/time in an IANA timezone (e.g. 'Africa/Lagos', 'America/New_York'), or convert a timestamp (unix seconds/ms or ISO string) into that timezone.",
    group: "time",
    keywords: ["time", "date", "now", "timezone", "clock", "today", "timestamp", "convert time"],
    parameters: {
      type: "object",
      properties: {
        timezone: { type: "string", description: "IANA timezone; defaults to the configured timezone or UTC." },
        timestamp: {
          description: "Optional instant to convert: unix seconds, unix milliseconds, or an ISO date-time string."
        }
      },
      required: []
    },
    async run(args, ctx) {
      const timezone =
        (typeof args.timezone === "string" && args.timezone.trim() ? args.timezone.trim() : undefined) ??
        ctx.config.timeZone ??
        "UTC";
      let when: Date;
      const ts = args.timestamp;
      if (ts === undefined || ts === null) {
        when = new Date();
      } else if (typeof ts === "number" && Number.isFinite(ts)) {
        // Heuristic: below 1e12 is seconds (until year 33658 in ms terms
        // that would be 2001), at/above is milliseconds.
        when = new Date(Math.abs(ts) < 1e12 ? ts * 1000 : ts);
      } else if (typeof ts === "string" && ts.trim()) {
        const numeric = Number(ts);
        when = Number.isFinite(numeric) && /^[+-]?\d+(\.\d+)?$/.test(ts.trim())
          ? new Date(Math.abs(numeric) < 1e12 ? numeric * 1000 : numeric)
          : new Date(ts);
      } else {
        throw new ToolError("datetime: timestamp must be a number or ISO string");
      }
      if (Number.isNaN(when.getTime())) throw new ToolError("datetime: invalid timestamp");
      let formatted: string;
      let offset: string | undefined;
      try {
        formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: timezone, dateStyle: "full", timeStyle: "long"
        }).format(when);
        offset = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longOffset" })
          .formatToParts(when)
          .find((part) => part.type === "timeZoneName")?.value;
      } catch {
        throw new ToolError("datetime: unknown IANA timezone: " + timezone);
      }
      return {
        timezone,
        iso: when.toISOString(),
        formatted,
        offset,
        unixSeconds: Math.floor(when.getTime() / 1000)
      };
    }
  });

  registry.register({
    name: "calendar_read",
    description:
      "Read an iCalendar (.ics) feed from a URL or a workspace file path and list upcoming events (summary, start, end, location). Recurring events are listed once with a note; RRULE is not expanded.",
    group: "calendar",
    keywords: ["calendar", "events", "schedule", "ics", "ical", "appointments", "meetings", "agenda"],
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "http(s) URL of an .ics feed." },
        path: { type: "string", description: "Workspace-relative path to an .ics file (instead of url)." },
        limit: { type: "number", description: "Max events (default 10, max 50)." },
        after: { type: "string", description: "Only events ending at/after this ISO instant (default: now)." }
      },
      required: []
    },
    async run(args, ctx) {
      const url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : undefined;
      const path = typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;
      if ((url === undefined) === (path === undefined)) {
        throw new ToolError("calendar_read: give exactly one of url or path");
      }
      const limit = clampLimit(args, 10, 50);
      let after = new Date();
      if (typeof args.after === "string" && args.after.trim()) {
        after = new Date(args.after);
        if (Number.isNaN(after.getTime())) throw new ToolError("calendar_read: invalid after timestamp");
      }
      let text: string;
      let source: string;
      if (url) {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new ToolError("calendar_read: invalid url: " + url);
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new ToolError("calendar_read: only http and https urls are allowed");
        }
        const result = await getOk(fetchFn, ctx, url, "calendar_read", { accept: "text/calendar, text/plain" });
        text = result.text;
        source = result.url;
      } else {
        const file = await readTextFile(ctx.workspaceDir, path as string, ctx.config.fetch.maxBytes, {
          maskAccounts: !ctx.accountId
        });
        text = file.content;
        source = path as string;
      }
      if (!/BEGIN:VCALENDAR|BEGIN:VEVENT/.test(text)) {
        throw new ToolError("calendar_read: source does not look like an iCalendar (.ics) file");
      }
      const { events, notes } = parseIcs(text, after, limit);
      return { source, events, ...(notes.length ? { notes } : {}) };
    }
  });

  /* ---- finance / reference / everyday tools (free, no key) ---- */

  registry.register({
    name: "stock_quote",
    description: "Latest stock/ETF/index quote via Stooq (free, delayed). Symbol like AAPL, MSFT, SPY; non-US suffixes allowed (e.g. 7203.JP).",
    group: "web",
    keywords: ["stock", "share price", "ticker", "nasdaq", "nyse", "etf", "index", "market"],
    parameters: { type: "object", properties: {
      symbol: { type: "string", description: "Ticker symbol, e.g. AAPL." }
    }, required: ["symbol"] },
    async run(args, ctx) {
      const raw = stringArg(args, "symbol").trim().toUpperCase();
      if (!/^[A-Z0-9.^=-]{1,16}$/.test(raw)) throw new ToolError("stock_quote: invalid symbol");
      const symbol = raw.includes(".") || raw.startsWith("^") ? raw.toLowerCase() : raw.toLowerCase() + ".us";
      const result = await getOk(fetchFn, ctx,
        "https://stooq.com/q/l/?s=" + encodeURIComponent(symbol) + "&f=sd2t2ohlcv&h&e=csv",
        "stock_quote (Stooq)", { accept: "text/csv" });
      const lines = result.text.trim().split(/\r?\n/);
      const cells = (lines[1] ?? "").split(",");
      const close = Number(cells[6]);
      if (lines.length < 2 || !Number.isFinite(close)) {
        throw new ToolError("stock_quote: no quote for " + raw + " (unknown symbol?)");
      }
      return {
        symbol: raw, date: cells[1], time: cells[2],
        open: Number(cells[3]), high: Number(cells[4]), low: Number(cells[5]),
        close, volume: Number(cells[7]) || null,
        note: "Delayed quote via Stooq; not financial advice."
      };
    }
  });

  registry.register({
    name: "crypto_price",
    description: "Crypto price in USD with 24h change via CoinGecko (free). Accepts BTC, ETH, SOL and other common tickers or a CoinGecko id.",
    group: "web",
    keywords: ["crypto", "bitcoin", "ethereum", "btc", "eth", "coin price", "token price"],
    parameters: { type: "object", properties: {
      coin: { type: "string", description: "Ticker (BTC) or CoinGecko id (bitcoin)." }
    }, required: ["coin"] },
    async run(args, ctx) {
      const raw = stringArg(args, "coin").trim();
      const id = CRYPTO_IDS[raw.toUpperCase()] ?? raw.toLowerCase();
      if (!/^[a-z0-9-]{2,40}$/.test(id)) throw new ToolError("crypto_price: invalid coin");
      const data = asRecord(await getJson(fetchFn, ctx,
        "https://api.coingecko.com/api/v3/simple/price?ids=" + id +
        "&vs_currencies=usd&include_24hr_change=true&include_market_cap=true",
        "crypto_price (CoinGecko)"));
      const row = asRecord(data[id]);
      const price = num(row.usd);
      if (price === undefined) throw new ToolError("crypto_price: no price for " + raw);
      return {
        coin: id, usd: price,
        change24hPercent: num(row.usd_24h_change) ?? null,
        marketCapUsd: num(row.usd_market_cap) ?? null
      };
    }
  });

  registry.register({
    name: "dictionary",
    description: "English dictionary definition, phonetics and example via dictionaryapi.dev (free).",
    group: "web",
    keywords: ["dictionary", "define", "definition", "meaning of", "pronounce"],
    parameters: { type: "object", properties: {
      word: { type: "string", description: "Word to define." }
    }, required: ["word"] },
    async run(args, ctx) {
      const word = stringArg(args, "word").trim().toLowerCase();
      if (!/^[a-z][a-z' -]{0,40}$/.test(word)) throw new ToolError("dictionary: invalid word");
      const data = await getJson(fetchFn, ctx,
        "https://api.dictionaryapi.dev/api/v2/entries/en/" + encodeURIComponent(word),
        "dictionary");
      const entry = asRecord(asArray(data)[0]);
      const meanings = asArray(entry.meanings).slice(0, 4).map((m) => {
        const meaning = asRecord(m);
        const def = asRecord(asArray(meaning.definitions)[0]);
        return {
          partOfSpeech: str(meaning.partOfSpeech) ?? "",
          definition: str(def.definition) ?? "",
          example: str(def.example) ?? null
        };
      }).filter((m) => m.definition);
      if (!meanings.length) throw new ToolError("dictionary: no definition for " + word);
      return { word, phonetic: str(entry.phonetic) ?? null, meanings };
    }
  });

  registry.register({
    name: "country_info",
    description: "Country facts (capital, population, languages, currencies, region, timezones) via REST Countries (free).",
    group: "web",
    keywords: ["country", "capital of", "population of", "currency of", "languages spoken"],
    parameters: { type: "object", properties: {
      country: { type: "string", description: "Country name or code, e.g. Nigeria or NG." }
    }, required: ["country"] },
    async run(args, ctx) {
      const name = stringArg(args, "country").trim();
      if (!name || name.length > 60) throw new ToolError("country_info: invalid country");
      const path = /^[a-z]{2,3}$/i.test(name)
        ? "alpha/" + encodeURIComponent(name)
        : "name/" + encodeURIComponent(name);
      const data = await getJson(fetchFn, ctx,
        "https://restcountries.com/v3.1/" + path +
        "?fields=name,capital,population,region,subregion,languages,currencies,timezones,cca2,flag",
        "country_info (REST Countries)");
      const row = asRecord(asArray(data)[0]);
      if (!row.name) throw new ToolError("country_info: unknown country " + name);
      return {
        name: str(asRecord(row.name).common) ?? name,
        code: str(row.cca2) ?? null, flag: str(row.flag) ?? null,
        capital: asArray(row.capital), population: num(row.population) ?? null,
        region: str(row.region) ?? null, subregion: str(row.subregion) ?? null,
        languages: Object.values(asRecord(row.languages)),
        currencies: Object.keys(asRecord(row.currencies)),
        timezones: asArray(row.timezones)
      };
    }
  });

  registry.register({
    name: "book_search",
    description: "Search books (title, author, year, ISBN, ratings) via Open Library (free).",
    group: "web",
    keywords: ["book", "isbn", "author", "novel", "open library"],
    parameters: { type: "object", properties: {
      query: { type: "string", description: "Title, author or ISBN." },
      limit: { type: "number", description: "Max results (default 5, max 10)." }
    }, required: ["query"] },
    async run(args, ctx) {
      const query = stringArg(args, "query").trim();
      if (!query || query.length > 200) throw new ToolError("book_search: invalid query");
      const limit = clampLimit(args, 5, 10);
      const data = asRecord(await getJson(fetchFn, ctx,
        "https://openlibrary.org/search.json?q=" + encodeURIComponent(query) +
        "&limit=" + limit + "&fields=title,author_name,first_publish_year,isbn,ratings_average,edition_count",
        "book_search (Open Library)"));
      const books = asArray(data.docs).map((d) => {
        const doc = asRecord(d);
        return {
          title: str(doc.title) ?? "", authors: asArray(doc.author_name),
          firstPublished: num(doc.first_publish_year) ?? null,
          isbn: asArray(doc.isbn)[0] ?? null,
          rating: num(doc.ratings_average) ?? null,
          editions: num(doc.edition_count) ?? null
        };
      }).filter((b) => b.title);
      if (!books.length) throw new ToolError("book_search: no books for " + JSON.stringify(query));
      return { query, books };
    }
  });

  registry.register({
    name: "unit_convert",
    description: "Convert units locally: length (mm cm m km in ft yd mi), mass (g kg t oz lb), temperature (c f k), data (b kb mb gb tb), speed (kmh mph ms knots), volume (ml l gal cup).",
    group: "web",
    keywords: ["convert", "units", "kilometers to miles", "celsius", "fahrenheit", "pounds", "gigabytes"],
    parameters: { type: "object", properties: {
      value: { type: "number", description: "Amount to convert." },
      from: { type: "string", description: "Source unit, e.g. km." },
      to: { type: "string", description: "Target unit, e.g. mi." }
    }, required: ["value", "from", "to"] },
    async run(args) {
      const value = numberArg(args, "value", Number.NaN);
      const from = stringArg(args, "from").trim().toLowerCase();
      const to = stringArg(args, "to").trim().toLowerCase();
      if (!Number.isFinite(value)) throw new ToolError("unit_convert: value must be a number");
      const tables: Record<string, number>[] = [
        { mm: 0.001, cm: 0.01, m: 1, km: 1000, in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344 },
        { g: 0.001, kg: 1, t: 1000, oz: 0.0283495, lb: 0.453592 },
        { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12 },
        { kmh: 1, mph: 1.609344, ms: 3.6, knots: 1.852 },
        { ml: 0.001, l: 1, gal: 3.78541, cup: 0.236588 }
      ];
      const temp = (v: number, unit: string, dir: "in" | "out") => {
        if (dir === "in") return unit === "c" ? v : unit === "f" ? (v - 32) * 5 / 9 : v - 273.15;
        return unit === "c" ? v : unit === "f" ? v * 9 / 5 + 32 : v + 273.15;
      };
      if (["c", "f", "k"].includes(from) && ["c", "f", "k"].includes(to)) {
        return { value, from, to, result: Math.round(temp(temp(value, from, "in"), to, "out") * 1e6) / 1e6 };
      }
      for (const table of tables) {
        if (from in table && to in table) {
          const result = value * (table[from] as number) / (table[to] as number);
          return { value, from, to, result: Math.round(result * 1e6) / 1e6 };
        }
      }
      throw new ToolError("unit_convert: unsupported or mismatched units " + from + " -> " + to);
    }
  });

  registry.register({
    name: "health_calc",
    description: "BMI, BMR (Mifflin-St Jeor) and daily calorie needs (TDEE) from weight/height/age/sex/activity. General information, not medical advice.",
    group: "web",
    keywords: ["bmi", "bmr", "tdee", "calories per day", "body mass", "weight loss calories"],
    parameters: { type: "object", properties: {
      weightKg: { type: "number", description: "Weight in kilograms." },
      heightCm: { type: "number", description: "Height in centimetres." },
      age: { type: "number", description: "Age in years (for BMR/TDEE)." },
      sex: { type: "string", description: "male or female (for BMR/TDEE)." },
      activity: { type: "string", description: "sedentary, light, moderate, active or athlete." }
    }, required: ["weightKg", "heightCm"] },
    async run(args) {
      const weightKg = numberArg(args, "weightKg", Number.NaN);
      const heightCm = numberArg(args, "heightCm", Number.NaN);
      if (!(weightKg > 0 && weightKg < 1000) || !(heightCm > 30 && heightCm < 300)) {
        throw new ToolError("health_calc: weightKg/heightCm out of range");
      }
      const bmi = weightKg / ((heightCm / 100) ** 2);
      const category = bmi < 18.5 ? "underweight" : bmi < 25 ? "healthy" : bmi < 30 ? "overweight" : "obese";
      const out: Record<string, unknown> = {
        bmi: Math.round(bmi * 10) / 10, category,
        note: "General information only, not medical advice."
      };
      const age = numberArg(args, "age", Number.NaN);
      const sex = typeof args.sex === "string" ? args.sex.toLowerCase() : "";
      if (Number.isFinite(age) && age > 0 && age < 130 && (sex === "male" || sex === "female")) {
        const bmr = 10 * weightKg + 6.25 * heightCm - 5 * age + (sex === "male" ? 5 : -161);
        const factors: Record<string, number> = {
          sedentary: 1.2, light: 1.375, moderate: 1.55, active: 1.725, athlete: 1.9
        };
        const activity = typeof args.activity === "string" ? args.activity.toLowerCase() : "sedentary";
        const factor = factors[activity] ?? 1.2;
        out.bmrKcal = Math.round(bmr);
        out.tdeeKcal = Math.round(bmr * factor);
        out.activity = activity in factors ? activity : "sedentary";
      }
      return out;
    }
  });

  registry.register({
    name: "finance_calc",
    description: "Loan payment, compound growth or savings goal maths. kind: loan (principal, annualRatePercent, years), compound (principal, annualRatePercent, years, monthlyContribution), savings (target, annualRatePercent, years).",
    group: "web",
    keywords: ["loan", "mortgage", "interest", "compound", "savings", "investment growth", "monthly payment"],
    parameters: { type: "object", properties: {
      kind: { type: "string", description: "loan, compound or savings." },
      principal: { type: "number", description: "Starting amount / loan amount." },
      target: { type: "number", description: "Savings target amount." },
      annualRatePercent: { type: "number", description: "Annual interest rate in percent." },
      years: { type: "number", description: "Term in years." },
      monthlyContribution: { type: "number", description: "Monthly addition (compound)." }
    }, required: ["kind", "annualRatePercent", "years"] },
    async run(args) {
      const kind = stringArg(args, "kind").trim().toLowerCase();
      const rate = numberArg(args, "annualRatePercent", Number.NaN) / 100;
      const years = numberArg(args, "years", Number.NaN);
      if (!Number.isFinite(rate) || rate < -0.5 || rate > 5 || !(years > 0 && years <= 100)) {
        throw new ToolError("finance_calc: rate/years out of range");
      }
      const months = Math.round(years * 12);
      const monthlyRate = rate / 12;
      const round2 = (n: number) => Math.round(n * 100) / 100;
      if (kind === "loan") {
        const principal = numberArg(args, "principal", Number.NaN);
        if (!(principal > 0)) throw new ToolError("finance_calc: principal must be positive");
        const payment = monthlyRate === 0 ? principal / months
          : principal * monthlyRate / (1 - (1 + monthlyRate) ** -months);
        return { kind, principal, monthlyPayment: round2(payment),
          totalPaid: round2(payment * months), totalInterest: round2(payment * months - principal) };
      }
      if (kind === "compound") {
        const principal = numberArg(args, "principal", 0);
        const monthly = numberArg(args, "monthlyContribution", 0);
        if (principal < 0 || monthly < 0 || (principal === 0 && monthly === 0)) {
          throw new ToolError("finance_calc: give principal and/or monthlyContribution");
        }
        const growth = (1 + monthlyRate) ** months;
        const future = principal * growth +
          (monthlyRate === 0 ? monthly * months : monthly * ((growth - 1) / monthlyRate));
        const contributed = principal + monthly * months;
        return { kind, contributed: round2(contributed), futureValue: round2(future),
          growth: round2(future - contributed) };
      }
      if (kind === "savings") {
        const target = numberArg(args, "target", Number.NaN);
        if (!(target > 0)) throw new ToolError("finance_calc: target must be positive");
        const growth = (1 + monthlyRate) ** months;
        const monthly = monthlyRate === 0 ? target / months
          : target * monthlyRate / (growth - 1);
        return { kind, target, monthlySaving: round2(monthly), totalSaved: round2(monthly * months) };
      }
      throw new ToolError("finance_calc: kind must be loan, compound or savings");
    }
  });

  registry.register({
    name: "recipe_search",
    description: "Find recipes with ingredients and instructions via TheMealDB (free).",
    group: "web",
    keywords: ["recipe", "cook", "meal", "ingredients", "dinner idea"],
    parameters: { type: "object", properties: {
      query: { type: "string", description: "Dish or ingredient, e.g. jollof or chicken." },
      limit: { type: "number", description: "Max recipes (default 3, max 5)." }
    }, required: ["query"] },
    async run(args, ctx) {
      const query = stringArg(args, "query").trim();
      if (!query || query.length > 80) throw new ToolError("recipe_search: invalid query");
      const limit = clampLimit(args, 3, 5);
      const data = asRecord(await getJson(fetchFn, ctx,
        "https://www.themealdb.com/api/json/v1/1/search.php?s=" + encodeURIComponent(query),
        "recipe_search (TheMealDB)"));
      const meals = asArray(data.meals).slice(0, limit).map((m) => {
        const meal = asRecord(m);
        const ingredients: string[] = [];
        for (let i = 1; i <= 20; i++) {
          const ing = str(meal["strIngredient" + i]);
          if (!ing) continue;
          const measure = str(meal["strMeasure" + i]);
          ingredients.push((measure ? measure + " " : "") + ing);
        }
        return {
          name: str(meal.strMeal) ?? "", category: str(meal.strCategory) ?? null,
          area: str(meal.strArea) ?? null, ingredients,
          instructions: (str(meal.strInstructions) ?? "").slice(0, 4000),
          source: str(meal.strSource) ?? null
        };
      }).filter((m) => m.name);
      if (!meals.length) throw new ToolError("recipe_search: no recipes for " + JSON.stringify(query));
      return { query, meals };
    }
  });
}
