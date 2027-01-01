import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "@blud/core/config.js";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { registerWebTools, type FetchFn } from "@blud/core/tools/web.js";
import type { FetchOptions, FetchResult } from "@blud/computer/http.js";

interface RecordedCall {
  url: string;
  options: FetchOptions;
}

/** Fake fetchLimited: routes by URL substring, records every call. */
function fakeFetch(
  routes: [string, string | { status?: number; text: string }][],
  calls: RecordedCall[] = []
): FetchFn {
  return async (url: string, options: FetchOptions): Promise<FetchResult> => {
    calls.push({ url, options });
    for (const [needle, canned] of routes) {
      if (url.includes(needle)) {
        const text = typeof canned === "string" ? canned : canned.text;
        const status = typeof canned === "string" ? 200 : (canned.status ?? 200);
        return { url, status, contentType: "text/html", text, truncated: false, bytes: text.length };
      }
    }
    return { url, status: 404, contentType: null, text: "not found", truncated: false, bytes: 9 };
  };
}

function setup(fetchFn: FetchFn, workspaceDir = "/tmp"): { tools: ToolRegistry; ctx: ToolContext } {
  const tools = new ToolRegistry();
  registerWebTools(tools, fetchFn);
  const ctx = {
    workspaceDir,
    store: undefined,
    config: loadConfig({})
  } as unknown as ToolContext;
  return { tools, ctx };
}

const DDG_HTML = `<html><body>
<div class="result results_links">
  <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fcats%3Fq%3D1&amp;rut=abc">All About &amp; Cats</a></h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fcats">Cats are <b>great</b> &lt;animals&gt;.</a>
</div>
<div class="result">
  <h2><a class="result__a" href="https://direct.example.org/page">Direct Result</a></h2>
  <div class="result__snippet">Second snippet &#8212; here.</div>
</div>
<div class="result">
  <h2><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fthird.example.net%2F">Third</a></h2>
  <a class="result__snippet">Third snippet.</a>
</div>
</body></html>`;

test("registers all tools with groups and keywords for lazy loading", () => {
  const { tools } = setup(fakeFetch([]));
  assert.deepEqual(tools.names(), [
    "book_search", "calculate", "calendar_read", "country_info", "crypto_price",
    "currency_convert", "datetime", "dictionary", "finance_calc", "health_calc",
    "news", "places_search", "recipe_search", "stock_quote", "translate",
    "unit_convert", "weather", "web_read", "web_search"
  ]);
  const groups: Record<string, string> = {
    web_search: "web", web_read: "web", weather: "weather", places_search: "places",
    news: "news", translate: "language", currency_convert: "finance",
    calculate: "math", datetime: "time", calendar_read: "calendar"
  };
  for (const [name, group] of Object.entries(groups)) {
    const tool = tools.get(name);
    assert.equal(tool?.group, group, name);
    assert.ok((tool?.keywords?.length ?? 0) >= 3, name + " keywords");
  }
  assert.equal(tools.search("weather forecast")[0]?.name, "weather");
});

test("web_search parses DDG results, decodes uddg redirects, honours limit", async () => {
  const calls: RecordedCall[] = [];
  const { tools, ctx } = setup(fakeFetch([["html.duckduckgo.com", DDG_HTML]], calls));
  const out = (await tools.call("web_search", { query: "cats & dogs", limit: 2 }, ctx)) as {
    results: { title: string; url: string; snippet: string }[];
  };
  assert.equal(out.results.length, 2);
  assert.deepEqual(out.results[0], {
    title: "All About & Cats",
    url: "https://example.com/cats?q=1",
    snippet: "Cats are great <animals>."
  });
  assert.equal(out.results[1]?.url, "https://direct.example.org/page");
  assert.match(calls[0]?.url ?? "", /q=cats%20%26%20dogs/);
  // Operator fetch limits are passed through to fetchLimited.
  assert.equal(calls[0]?.options.timeoutMs, ctx.config.fetch.timeoutMs);
  assert.equal(calls[0]?.options.maxBytes, ctx.config.fetch.maxBytes);
});

test("web_search fails honestly when DuckDuckGo blocks or returns nothing", async () => {
  const blocked = setup(fakeFetch([["duckduckgo", { status: 403, text: "bots use DuckDuckGo too" }]]));
  await assert.rejects(blocked.tools.call("web_search", { query: "x" }, blocked.ctx), /blocked/);
  const empty = setup(fakeFetch([["duckduckgo", "<html><body>no results</body></html>"]]));
  await assert.rejects(empty.tools.call("web_search", { query: "x" }, empty.ctx), /no results/);
});

const ARTICLE_HTML = `<html><head><title>The &quot;Big&quot; Story</title>
<style>.x{color:red}</style><script>track()</script></head>
<body>
<header><nav>Home About Login</nav></header>
<article><h1>Headline</h1><p>First paragraph &amp; more.</p>
<p>Second&nbsp;paragraph with &#8212; dash.</p><script>alert(1)</script></article>
<footer>Copyright nav links</footer>
</body></html>`;

test("web_read strips chrome/scripts, extracts title and readable text", async () => {
  const { tools, ctx } = setup(fakeFetch([["example.com/story", ARTICLE_HTML]]));
  const out = (await tools.call("web_read", { url: "https://example.com/story" }, ctx)) as {
    url: string; title: string; text: string; truncated: boolean;
  };
  assert.equal(out.title, 'The "Big" Story');
  assert.match(out.text, /First paragraph & more\./);
  assert.match(out.text, /Second paragraph with — dash\./);
  assert.doesNotMatch(out.text, /Home About|Copyright|alert|track/);
  assert.equal(out.truncated, false);
  await assert.rejects(tools.call("web_read", { url: "file:///etc/passwd" }, ctx), /only http/);
});

test("web_read caps text at ~24000 chars and flags truncation", async () => {
  const big = "<html><head><title>T</title></head><body><p>" + "word ".repeat(6000) + "</p></body></html>";
  const { tools, ctx } = setup(fakeFetch([["big.example", big]]));
  const out = (await tools.call("web_read", { url: "https://big.example/" }, ctx)) as {
    text: string; truncated: boolean;
  };
  assert.equal(out.text.length, 24000);
  assert.equal(out.truncated, true);
});

const GEO_JSON = JSON.stringify({
  results: [{ name: "Lagos", admin1: "Lagos", country: "Nigeria", latitude: 6.45, longitude: 3.4 }]
});
const FORECAST_JSON = JSON.stringify({
  timezone: "Africa/Lagos",
  current: {
    time: "2026-12-17T14:00", temperature_2m: 31.2, apparent_temperature: 35.1,
    relative_humidity_2m: 74, is_day: 1, weather_code: 2, wind_speed_10m: 12.5
  },
  daily: {
    time: ["2026-12-17", "2026-12-18", "2026-12-19"],
    weather_code: [2, 61, 0],
    temperature_2m_max: [32, 30, 33],
    temperature_2m_min: [25, 24, 25],
    precipitation_probability_max: [10, 80, 0]
  }
});

test("weather geocodes a place then maps current + 3-day forecast", async () => {
  const calls: RecordedCall[] = [];
  const { tools, ctx } = setup(fakeFetch([
    ["geocoding-api.open-meteo.com", GEO_JSON],
    ["api.open-meteo.com", FORECAST_JSON]
  ], calls));
  const out = (await tools.call("weather", { place: "Lagos" }, ctx)) as {
    place: string; timezone: string;
    current: { condition: string; temperatureC: number; isDay: boolean };
    daily: { date: string; condition: string; tempMaxC: number }[];
  };
  assert.equal(out.place, "Lagos, Lagos, Nigeria");
  assert.equal(out.timezone, "Africa/Lagos");
  assert.equal(out.current.condition, "partly cloudy");
  assert.equal(out.current.temperatureC, 31.2);
  assert.equal(out.current.isDay, true);
  assert.equal(out.daily.length, 3);
  assert.equal(out.daily[1]?.condition, "slight rain");
  assert.match(calls[1]?.url ?? "", /latitude=6\.45&longitude=3\.4/);
});

test("weather accepts raw coordinates and rejects unknown places", async () => {
  const calls: RecordedCall[] = [];
  const { tools, ctx } = setup(fakeFetch([
    ["geocoding-api", JSON.stringify({ results: [] })],
    ["api.open-meteo.com", FORECAST_JSON]
  ], calls));
  const out = (await tools.call("weather", { latitude: 52.52, longitude: 13.4 }, ctx)) as { latitude: number };
  assert.equal(out.latitude, 52.52);
  assert.equal(calls.filter((c) => c.url.includes("geocoding")).length, 0);
  await assert.rejects(tools.call("weather", { place: "Nowhereville" }, ctx), /place not found/);
  await assert.rejects(tools.call("weather", {}, ctx), /place or latitude/);
});

test("places_search maps Nominatim results and sends an identifying User-Agent", async () => {
  const calls: RecordedCall[] = [];
  const nominatim = JSON.stringify([{
    name: "Eiffel Tower",
    display_name: "Eiffel Tower, Avenue Gustave Eiffel, Paris, France",
    lat: "48.8582599", lon: "2.2945006", type: "attraction", class: "tourism",
    osm_type: "way", osm_id: 5013364
  }]);
  const { tools, ctx } = setup(fakeFetch([["nominatim.openstreetmap.org", nominatim]], calls));
  const out = (await tools.call("places_search", { query: "Eiffel Tower" }, ctx)) as {
    places: { name: string; address: string; latitude: number; longitude: number; type: string; url: string }[];
  };
  assert.deepEqual(out.places[0], {
    name: "Eiffel Tower",
    address: "Eiffel Tower, Avenue Gustave Eiffel, Paris, France",
    latitude: 48.8582599,
    longitude: 2.2945006,
    type: "attraction",
    url: "https://www.openstreetmap.org/way/5013364"
  });
  assert.match(calls[0]?.url ?? "", /format=jsonv2&limit=10&q=Eiffel%20Tower/);
  assert.match(calls[0]?.options.headers?.["user-agent"] ?? "", /blud/);
});

const RSS_XML = `<?xml version="1.0"?><rss><channel>
<item><title><![CDATA[Big Story &amp; More - BBC News]]></title>
<link>https://news.google.com/rss/articles/abc</link>
<pubDate>Thu, 17 Dec 2026 12:00:00 GMT</pubDate>
<source url="https://www.bbc.com">BBC News</source></item>
<item><title>Second Headline - Reuters</title><link>https://news.google.com/rss/articles/def</link>
<pubDate>Thu, 17 Dec 2026 11:00:00 GMT</pubDate><source url="https://reuters.com">Reuters</source></item>
</channel></rss>`;

test("news parses Google News RSS with and without a query", async () => {
  const calls: RecordedCall[] = [];
  const { tools, ctx } = setup(fakeFetch([["news.google.com", RSS_XML]], calls));
  const out = (await tools.call("news", { query: "nigeria tech", limit: 1 }, ctx)) as {
    articles: { title: string; link: string; publishedAt: string; source: string }[];
  };
  assert.equal(out.articles.length, 1);
  assert.equal(out.articles[0]?.title, "Big Story & More - BBC News");
  assert.equal(out.articles[0]?.source, "BBC News");
  assert.equal(out.articles[0]?.publishedAt, "Thu, 17 Dec 2026 12:00:00 GMT");
  assert.match(calls[0]?.url ?? "", /rss\/search\?q=nigeria%20tech/);

  await tools.call("news", {}, ctx);
  assert.match(calls[1]?.url ?? "", /news\.google\.com\/rss\?/);
});

test("translate uses MyMemory with autodetect default and validates codes", async () => {
  const calls: RecordedCall[] = [];
  const mymemory = JSON.stringify({
    responseData: { translatedText: "Hola mundo", match: 1 },
    responseStatus: "200"
  });
  const { tools, ctx } = setup(fakeFetch([["api.mymemory.translated.net", mymemory]], calls));
  const out = (await tools.call("translate", { text: "Hello world", to: "es" }, ctx)) as {
    translation: string; from: string; to: string;
  };
  assert.equal(out.translation, "Hola mundo");
  assert.equal(out.from, "autodetect");
  assert.match(calls[0]?.url ?? "", /langpair=autodetect%7Ces/);
  await assert.rejects(tools.call("translate", { text: "hi", to: "spanish!" }, ctx), /language code/);
});

test("currency_convert: Frankfurter fiat, identity shortcut, CoinGecko crypto", async () => {
  const calls: RecordedCall[] = [];
  const { tools, ctx } = setup(fakeFetch([
    ["api.frankfurter.app/latest?amount=100&from=USD&to=NGN",
      JSON.stringify({ amount: 100, base: "USD", date: "2026-12-17", rates: { NGN: 155000 } })],
    ["api.coingecko.com", JSON.stringify({ bitcoin: { usd: 100000 } })],
    ["api.frankfurter.app", JSON.stringify({ rates: { NGN: 1550 } })]
  ], calls));
  const fiat = (await tools.call("currency_convert", { amount: 100, from: "usd", to: "NGN" }, ctx)) as {
    converted: number; rate: number; date: string;
  };
  assert.equal(fiat.converted, 155000);
  assert.equal(fiat.rate, 1550);
  assert.equal(fiat.date, "2026-12-17");

  const identity = (await tools.call("currency_convert", { amount: 5, from: "EUR", to: "EUR" }, ctx)) as {
    converted: number;
  };
  assert.equal(identity.converted, 5);

  const crypto = (await tools.call("currency_convert", { amount: 0.5, from: "BTC", to: "NGN" }, ctx)) as {
    converted: number; source: string;
  };
  assert.equal(crypto.converted, 0.5 * 100000 * 1550);
  assert.match(crypto.source, /CoinGecko/);
  await assert.rejects(
    tools.call("currency_convert", { amount: -1, from: "USD", to: "EUR" }, ctx), /non-negative/
  );
});

test("calculate evaluates arithmetic, functions, constants, precedence", async () => {
  const { tools, ctx } = setup(fakeFetch([]));
  const calc = async (expression: string): Promise<number> =>
    ((await tools.call("calculate", { expression }, ctx)) as { result: number }).result;
  assert.equal(await calc("2 + 3 * 4"), 14);
  assert.equal(await calc("(2 + 3) * 4"), 20);
  assert.equal(await calc("2^3^2"), 512); // right-associative
  assert.equal(await calc("-5 + 10 % 3"), -4);
  assert.equal(await calc("sqrt(144) + abs(-2)"), 14);
  assert.equal(await calc("min(3, 1, 2) + max(3, 1, 2)"), 4);
  assert.equal(await calc("floor(1.9) + ceil(1.1) + round(2.5)"), 1 + 2 + 3);
  assert.ok(Math.abs((await calc("2pi")) - 2 * Math.PI) < 1e-12);
  assert.ok(Math.abs((await calc("e^0")) - 1) < 1e-12);
  assert.equal(await calc("1e3 / 4"), 250);
  assert.equal(await calc("2(3+1)"), 8);
});

test("calculate rejects injection and non-arithmetic input (no eval)", async () => {
  const { tools, ctx } = setup(fakeFetch([]));
  for (const bad of [
    "process.exit(1)", "1; 2", "constructor", "__proto__", "globalThis",
    "2 ** 3", "sqrt", "foo(1)", "1 +", "((2)", "2..3", "1/0", "sqrt(-1)",
    "'a'", "x = 5", "min()", "abs(1, 2)"
  ]) {
    await assert.rejects(tools.call("calculate", { expression: bad }, ctx), /calculate:/, bad);
  }
});

test("datetime formats now/timestamps in an IANA timezone", async () => {
  const { tools, ctx } = setup(fakeFetch([]));
  const out = (await tools.call(
    "datetime", { timezone: "America/New_York", timestamp: "2026-12-17T14:16:07Z" }, ctx
  )) as { timezone: string; iso: string; formatted: string; offset: string; unixSeconds: number };
  assert.equal(out.timezone, "America/New_York");
  assert.equal(out.iso, "2026-12-17T14:16:07.000Z");
  assert.match(out.formatted, /December 17, 2026/);
  assert.match(out.formatted, /9:16:07 AM EST/);
  assert.equal(out.offset, "GMT-05:00");
  assert.equal(out.unixSeconds, Math.floor(Date.parse("2026-12-17T14:16:07Z") / 1000));

  // Unix seconds and milliseconds agree; default zone falls back to UTC.
  const secs = (await tools.call("datetime", { timestamp: out.unixSeconds }, ctx)) as { iso: string; timezone: string };
  const ms = (await tools.call("datetime", { timestamp: out.unixSeconds * 1000 }, ctx)) as { iso: string };
  assert.equal(secs.iso, out.iso);
  assert.equal(ms.iso, out.iso);
  assert.equal(secs.timezone, "UTC");

  const lagos = (await tools.call("datetime", { timezone: "Africa/Lagos" }, ctx)) as { formatted: string };
  assert.match(lagos.formatted, /GMT\+1|WAT/);
  await assert.rejects(tools.call("datetime", { timezone: "Mars/Olympus" }, ctx), /unknown IANA timezone/);
});

function icsDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

test("calendar_read parses a workspace .ics: folding, sorting, past filtered, RRULE noted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-web-cal-"));
  try {
    const soon = new Date(Date.now() + 2 * 3600_000);
    const later = new Date(Date.now() + 26 * 3600_000);
    const past = new Date(Date.now() - 26 * 3600_000);
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "SUMMARY:Later meeting",
      "DTSTART:" + icsDate(later),
      "DTEND:" + icsDate(new Date(later.getTime() + 3600_000)),
      "LOCATION:Office\\, Room 2",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "SUMMARY:Old event",
      "DTSTART:" + icsDate(past),
      "DTEND:" + icsDate(new Date(past.getTime() + 3600_000)),
      "END:VEVENT",
      "BEGIN:VEVENT",
      "SUMMARY:Weekly standup with a very long folded summ",
      " ary line",
      "DTSTART:" + icsDate(soon),
      "RRULE:FREQ=WEEKLY",
      "END:VEVENT",
      "END:VCALENDAR"
    ].join("\r\n");
    await writeFile(join(dir, "cal.ics"), ics);
    const { tools, ctx } = setup(fakeFetch([]), dir);
    const out = (await tools.call("calendar_read", { path: "cal.ics" }, ctx)) as {
      source: string;
      events: { summary: string; start: string; location?: string; recurring?: string }[];
      notes?: string[];
    };
    assert.equal(out.source, "cal.ics");
    assert.equal(out.events.length, 2);
    assert.equal(out.events[0]?.summary, "Weekly standup with a very long folded summary line");
    assert.match(out.events[0]?.recurring ?? "", /RRULE/);
    assert.equal(out.events[1]?.summary, "Later meeting");
    assert.equal(out.events[1]?.location, "Office, Room 2");
    assert.match(out.notes?.[0] ?? "", /recurring/);
    // Workspace confinement: escaping paths are refused by readTextFile.
    await assert.rejects(tools.call("calendar_read", { path: "../outside.ics" }, ctx));
    await assert.rejects(tools.call("calendar_read", {}, ctx), /exactly one of url or path/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("calendar_read fetches an .ics URL and honours TZID + all-day dates", async () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "SUMMARY:NY call",
    "DTSTART;TZID=America/New_York:20261220T090000",
    "DTEND;TZID=America/New_York:20261220T100000",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "SUMMARY:Holiday",
    "DTSTART;VALUE=DATE:20261225",
    "END:VEVENT",
    "END:VCALENDAR"
  ].join("\n");
  const { tools, ctx } = setup(fakeFetch([["example.com/cal.ics", ics]]));
  const out = (await tools.call(
    "calendar_read", { url: "https://example.com/cal.ics", after: "2026-12-17T00:00:00Z" }, ctx
  )) as { events: { summary: string; start: string; allDay?: boolean }[] };
  assert.equal(out.events.length, 2);
  assert.equal(out.events[0]?.summary, "NY call");
  assert.equal(out.events[0]?.start, "2026-12-20T14:00:00.000Z"); // 09:00 EST
  assert.equal(out.events[1]?.start, "2026-12-25T00:00:00.000Z");
  assert.equal(out.events[1]?.allDay, true);
});

test("stock_quote, crypto_price, dictionary, country, book and recipe parse free APIs", async () => {
  const { tools, ctx } = setup(fakeFetch([
    ["stooq.com", "Symbol,Date,Time,Open,High,Low,Close,Volume\nAAPL.US,2027-01-01,22:00,250,255,248,253.5,1000"],
    ["coingecko.com", JSON.stringify({ bitcoin: { usd: 97000, usd_24h_change: 2.5, usd_market_cap: 1900000000000 } })],
    ["dictionaryapi.dev", JSON.stringify([{ phonetic: "/səˈrɛn/", meanings: [{ partOfSpeech: "adjective", definitions: [{ definition: "Calm.", example: "A serene lake." }] }] }])],
    ["restcountries.com", JSON.stringify([{ name: { common: "Nigeria" }, cca2: "NG", flag: "NG", capital: ["Abuja"], population: 220000000, region: "Africa", languages: { eng: "English" }, currencies: { NGN: {} }, timezones: ["UTC+01:00"] }])],
    ["openlibrary.org", JSON.stringify({ docs: [{ title: "Things Fall Apart", author_name: ["Chinua Achebe"], first_publish_year: 1958, isbn: ["9780385474542"], ratings_average: 4.1, edition_count: 100 }] })],
    ["themealdb.com", JSON.stringify({ meals: [{ strMeal: "Jollof Rice", strCategory: "Side", strArea: "Nigerian", strInstructions: "Cook rice.", strIngredient1: "Rice", strMeasure1: "2 cups" }] })]
  ]));
  const run = (name: string, args: Record<string, unknown>) =>
    tools.get(name)?.run(args, ctx) as Promise<Record<string, unknown>>;
  assert.equal((await run("stock_quote", { symbol: "AAPL" })).close, 253.5);
  assert.equal((await run("crypto_price", { coin: "BTC" })).usd, 97000);
  assert.equal(((await run("dictionary", { word: "serene" })).meanings as unknown[]).length, 1);
  assert.equal((await run("country_info", { country: "Nigeria" })).name, "Nigeria");
  assert.equal(((await run("book_search", { query: "Things Fall Apart" })).books as unknown[]).length, 1);
  const recipe = await run("recipe_search", { query: "jollof" });
  assert.deepEqual((recipe.meals as { ingredients: string[] }[])[0]?.ingredients, ["2 cups Rice"]);
});

test("unit_convert, health_calc and finance_calc maths", async () => {
  const { tools, ctx } = setup(fakeFetch([]));
  const run = (name: string, args: Record<string, unknown>) =>
    tools.get(name)?.run(args, ctx) as Promise<Record<string, unknown>>;
  assert.equal((await run("unit_convert", { value: 100, from: "km", to: "mi" })).result, 62.137119);
  assert.equal((await run("unit_convert", { value: 32, from: "f", to: "c" })).result, 0);
  await assert.rejects(run("unit_convert", { value: 1, from: "km", to: "kg" }));
  const health = await run("health_calc", { weightKg: 70, heightCm: 175, age: 30, sex: "male", activity: "moderate" });
  assert.equal(health.bmi, 22.9);
  assert.equal(health.category, "healthy");
  assert.ok((health.tdeeKcal as number) > (health.bmrKcal as number));
  const loan = await run("finance_calc", { kind: "loan", principal: 10000, annualRatePercent: 0, years: 1 });
  assert.equal(loan.monthlyPayment, 833.33);
  const compound = await run("finance_calc", { kind: "compound", principal: 1000, annualRatePercent: 12, years: 1, monthlyContribution: 100 });
  assert.ok((compound.futureValue as number) > (compound.contributed as number));
  const savings = await run("finance_calc", { kind: "savings", target: 1200, annualRatePercent: 0, years: 1 });
  assert.equal(savings.monthlySaving, 100);
});
