/**
 * Deterministic direct tool routing.
 *
 * Ganiyu (2027-01-02): "I don't need tool call to use direct
 * browser" / "Just like all tools: direct deterministic routing
 * for all tools, no model tool-call dependency."
 *
 * Live failure: "Explore the site fully" (no URL in the message,
 * referring to the page already open) depended on a small free
 * model choosing browser_snapshot; it didn't, and the turn died
 * with the generic "That request couldn't be processed" card.
 *
 * So explicit tool intent is routed HERE, before the model loop:
 * the tool runs directly, its result lands in history, and the
 * model only synthesizes the reply (with a deterministic fallback
 * if synthesis fails). Approval gating is untouched — routed
 * calls go through the same invokeTool gate as model calls.
 *
 * Coverage: natural intents for every tool family, plus a generic
 * named-tool route (`use <tool_name> ...` / `<tool_name> {json}`)
 * that can reach ANY registered tool deterministically.
 */

export interface DirectToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface DirectRoute {
  calls: DirectToolCall[];
  /** Short human label for honest failure copy. */
  label: string;
}

const clean = (s: string): string =>
  s.trim().replace(/^["'“”‘’]+|["'“”‘’?.!]+$/g, "").trim();

function urlIn(text: string): string | null {
  const m = /https?:\/\/[^\s<>"')\]]+/i.exec(text);
  if (m) return m[0].replace(/[.,;]+$/, "");
  const d = /(?:^|[\s"'(])((?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:\/[^\s<>"')\]]*)?/i.exec(text);
  if (d) return "https://" + d[0].trim().replace(/^["'(]/, "").replace(/[.,;]+$/, "");
  return null;
}

/** Last URL mentioned in prior messages (the page/site in context). */
export function lastContextUrl(messages: { content?: string }[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const content = messages[i]?.content ?? "";
    const urls = [...content.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)];
    if (urls.length) return (urls[urls.length - 1]?.[0] ?? "").replace(/[.,;]+$/, "") || null;
  }
  return null;
}

const one = (name: string, args: Record<string, unknown>, label: string): DirectRoute => ({
  calls: [{ name, args }],
  label
});

/**
 * Route explicit tool intent deterministically. `knownTools` is
 * every registered tool name (for the generic named route);
 * `contextUrl` is the last URL in the conversation, so "explore
 * the site" / "summarize this page" act on the page in context.
 * Returns null for ordinary conversation — the model loop then
 * runs exactly as before.
 */
export function directToolRoute(
  rawText: string,
  knownTools: ReadonlySet<string> = new Set(),
  contextUrl: string | null = null
): DirectRoute | null {
  const text = rawText.trim();
  if (!text || text.length > 4000) return null;
  const t = text.replace(/\s+/g, " ");
  const lower = t.toLowerCase();
  // Compound asks ("search notion and post to slack") are multi-step:
  // direct routing is single-intent, so leave those to the model loop.
  if (/\band\s+(then\s+)?(post|send|create|add|delete|update|reply|email|message)\b/i.test(t)) return null;
  const url = urlIn(t);

  // ---- Generic named-tool route: ANY tool, deterministically ----
  // "use weather {\"place\":\"Lagos\"}", "run gmail_search for invoice",
  // "browser_snapshot". JSON args win; otherwise the remainder fills
  // the tool's most common string argument (resolved by caller schema
  // via args.__rest, expanded in agent before invoke).
  const named = /^(?:use|run|call|invoke)\s+(?:the\s+)?([a-z][a-z0-9_]*)\b\s*(?:tool\s*)?[:\-]?\s*([\s\S]*)$/i.exec(t)
    ?? /^([a-z][a-z0-9_]*)\s+(\{[\s\S]*\})$/.exec(t);
  if (named && knownTools.has((named[1] ?? "").toLowerCase())) {
    const name = (named[1] ?? "").toLowerCase();
    const rest = (named[2] ?? "").trim();
    if (rest.startsWith("{")) {
      try {
        const parsed = JSON.parse(rest) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return one(name, parsed as Record<string, unknown>, name.replace(/_/g, " "));
        }
      } catch { /* fall through to rest-arg */ }
    }
    return one(name, rest ? { __rest: clean(rest.replace(/^for\s+/i, "")) } : {}, name.replace(/_/g, " "));
  }

  // ---- Browser: direct, no model tool-call ----
  const exploreVerb = /\b(explore|look around|check out|inspect|examine|tour)\b/i.test(t);
  const pageRef = /\b(this|the|that)\s+(site|page|website|webpage|tab)\b/i.test(t)
    || /\b(explore|summarize|summarise|open|read|describe)\s+(it|this|that)\b/i.test(t);
  const summarizeVerb = /\b(summarize|summarise|describe|what('s| is) on|tell me about)\b/i.test(t);
  if (url && (exploreVerb || summarizeVerb || /\b(open|browse|visit|go to|load|read)\b/i.test(t))) {
    const calls: DirectToolCall[] = [{ name: "browser_open", args: { url } }];
    if (exploreVerb || summarizeVerb) calls.push({ name: "browser_snapshot", args: {} });
    return { calls, label: "open " + url + " in the browser" };
  }
  if ((exploreVerb || summarizeVerb || /\bopen\b/i.test(t)) && pageRef) {
    // The page in context: snapshot the live session first; the
    // caller falls back to opening contextUrl if no session exists.
    const calls: DirectToolCall[] = [{ name: "browser_snapshot", args: {} }];
    return { calls, label: "explore the current page in the browser" };
  }
  if (/^(explore|browse|look around)( fully| the site| this site| it)?[.!]?$/i.test(t)) {
    return { calls: [{ name: "browser_snapshot", args: {} }], label: "explore the current page in the browser" };
  }
  if (/\b(screenshot|screen shot)\b.*\b(browser|page|site)\b|\b(browser|page)\b.*\bscreenshot\b/i.test(t)) {
    return one("browser_screenshot", {}, "screenshot the browser page");
  }
  if (/\b(close|quit|exit)\b.*\b(browser|tab|page)\b/i.test(t)) {
    return one("browser_close", {}, "close the browser");
  }
  const click = /\bclick(?: on)?\s+(?:the\s+)?["'“]?([^"'”?.!]{1,80})/i.exec(t);
  if (click && /\b(browser|page|site|button|link)\b/i.test(t)) {
    return one("browser_click", { text: clean(click[1] ?? "") }, "click in the browser");
  }
  const type = /\btype\s+["'“]([^"'”]{1,500})["'”](?:\s+into\s+(?:the\s+)?(.{1,60}))?/i.exec(t);
  if (type && /\b(browser|page|site|field|box|input)\b/i.test(t)) {
    return one("browser_type", { text: type[1] ?? "", ...(type[2] ? { label: clean(type[2]) } : {}) }, "type in the browser");
  }
  if (url && /\b(read|fetch|get)\b/i.test(t)) {
    return one("web_read", { url }, "read " + url);
  }

  // ---- Web / data tools ----
  let m: RegExpExecArray | null;
  if ((m = /\b(?:search(?: the web| online| the internet)? for|look up|google)\s+(.+)/i.exec(t))) {
    return one("web_search", { query: clean(m[1] ?? "") }, "search the web");
  }
  if ((m = /\bweather(?: forecast)?\s+(?:in|for|at)\s+(.+)/i.exec(t))
    || (m = /\b(?:what('s| is) the weather|forecast)\b.*?\b(?:in|for|at)\s+(.+)/i.exec(t))) {
    return one("weather", { place: clean(m[m.length - 1] ?? "") }, "check the weather");
  }
  if (/\b(latest|breaking|today'?s)?\s*news\b/i.test(t)) {
    const about = /\bnews\s+(?:about|on|for)\s+(.+)/i.exec(t);
    return one("news", about ? { query: clean(about[1] ?? "") } : {}, "get the news");
  }
  if ((m = /^(?:calculate|compute|calc)\s*[:\-]?\s*(.+)/i.exec(t))
    || (m = /^what(?:'s| is)\s+([\d\s+\-*/().%^x×÷]+)\??$/i.exec(t))) {
    return one("calculate", { expression: clean(m[1] ?? "") }, "calculate that");
  }
  if (/\b(what('s| is) the (time|date)|current (time|date)|time now|date today)\b/i.test(t)) {
    return one("datetime", {}, "check the time");
  }
  if ((m = /\bconvert\s+([\d,.]+)\s*([a-z]{3})\s+(?:to|into|in)\s+([a-z]{3})\b/i.exec(t))
    || (m = /\b([\d,.]+)\s*([a-z]{3})\s+(?:to|in)\s+([a-z]{3})\b/i.exec(t))) {
    return one("currency_convert", {
      amount: Number((m[1] ?? "1").replace(/,/g, "")),
      from: (m[2] ?? "").toUpperCase(),
      to: (m[3] ?? "").toUpperCase()
    }, "convert that currency");
  }
  if ((m = /\btranslate\s+["'“]([^"'”]+)["'”]\s+(?:to|into)\s+([a-z ]+)/i.exec(t))
    || (m = /\btranslate\s+(.+?)\s+(?:to|into)\s+([a-z]+)$/i.exec(t))) {
    return one("translate", { text: clean(m[1] ?? ""), to: clean(m[2] ?? "") }, "translate that");
  }
  if ((m = /\b(?:stock|share) price\s+(?:of|for)?\s*\$?([a-z.]{1,10})\b/i.exec(t))
    || (m = /^\$([A-Z]{1,5})\s+(?:stock\s+)?price\??$/.exec(t))) {
    return one("stock_quote", { symbol: (m[1] ?? "").toUpperCase() }, "get that stock quote");
  }
  if ((m = /\b(?:price of|how much is)\s+(bitcoin|ethereum|btc|eth|solana|sol|dogecoin|doge|xrp|cardano|ada)\b/i.exec(t))
    || (m = /\b(bitcoin|ethereum|btc|eth|solana|dogecoin)\s+price\b/i.exec(t))) {
    return one("crypto_price", { coin: (m[1] ?? "").toLowerCase() }, "get that crypto price");
  }
  if ((m = /\b(?:define|definition of|meaning of|what does)\s+["']?([a-z-]+)["']?(?:\s+mean)?\b/i.exec(t))) {
    return one("dictionary", { word: (m[1] ?? "").toLowerCase() }, "look up that word");
  }
  if ((m = /\b(?:capital|population|currency|language)s?\s+of\s+([a-z ]+)\??$/i.exec(t))
    || (m = /\bcountry info\s+(?:for|about)?\s*(.+)/i.exec(t))) {
    return one("country_info", { country: clean(m[1] ?? "") }, "look up that country");
  }
  if ((m = /\b(?:find|search for)?\s*books?\s+(?:about|by|called|titled)\s+(.+)/i.exec(t))) {
    return one("book_search", { query: clean(m[1] ?? "") }, "search books");
  }
  if ((m = /\brecipe\s+for\s+(.+)/i.exec(t)) || (m = /\bhow (?:do i|to) (?:cook|make)\s+(.+)/i.exec(t))) {
    return one("recipe_search", { query: clean(m[1] ?? "") }, "find that recipe");
  }
  if ((m = /\bconvert\s+([\d,.]+)\s*([a-z]+)\s+(?:to|into)\s+([a-z]+)\b/i.exec(t))) {
    return one("unit_convert", { value: Number((m[1] ?? "1").replace(/,/g, "")), from: m[2] ?? "", to: m[3] ?? "" }, "convert that unit");
  }
  if ((m = /\b(?:restaurants?|cafes?|hotels?|places?|shops?|bars?)\s+(?:in|near|around)\s+(.+)/i.exec(t))
    || (m = /\bfind\s+(.+?)\s+near\s+(.+)/i.exec(t))) {
    return one("places_search", { query: clean(m.slice(1).join(" near ")) }, "search places");
  }
  if ((m = /\b(?:generate|create|draw|make)\s+(?:an?\s+)?image\s+(?:of\s+)?(.+)/i.exec(t))) {
    return one("image_generate", { prompt: clean(m[1] ?? "") }, "generate that image");
  }
  if ((m = /\bqr code\s+(?:for\s+)?(.+)/i.exec(t))) {
    return one("qr_code", { text: clean(m[1] ?? "") }, "make that QR code");
  }

  // ---- Connectors (read intents; writes stay explicit) ----
  if (/\b(list|show|display|get|fetch|what are)\b[^.?!]{0,40}\b(my|the|all)?\s*(github\s+)?(repos|repositories)\b/i.test(t)) {
    return one("github_list_repos", { limit: 20 }, "list your GitHub repositories");
  }
  if ((m = /\bsearch\s+(?:github\s+)?repos(?:itories)?\s+(?:for\s+)?(.+)/i.exec(t))) {
    return one("github_search_repos", { query: clean(m[1] ?? "") }, "search GitHub repositories");
  }
  if (/\bgithub\b.*\bnotifications?\b|\bmy github notifications\b/i.test(t)) {
    return one("github_notifications", {}, "check GitHub notifications");
  }
  if (/\b(who am i on github|github whoami|my github (account|profile|username))\b/i.test(t)) {
    return one("github_whoami", {}, "check your GitHub account");
  }
  if ((m = /\b(?:list|show)\s+(?:github\s+)?issues\s+(?:in|for|on)\s+([\w.-]+\/[\w.-]+)/i.exec(t))) {
    return one("github_list_issues", { repo: m[1] ?? "" }, "list GitHub issues");
  }
  if ((m = /\b(?:list|show)\s+(?:github\s+)?(?:pull requests|prs)\s+(?:in|for|on)\s+([\w.-]+\/[\w.-]+)/i.exec(t))) {
    return one("github_list_pull_requests", { repo: m[1] ?? "" }, "list GitHub pull requests");
  }
  if ((m = /\b(?:search|check|find)\s+(?:my\s+)?(?:gmail|email|inbox|mail)\s+(?:for\s+)?(.+)/i.exec(t))
    || (m = /\b(?:emails?|messages?)\s+(?:about|from|mentioning)\s+(.+)/i.exec(t))) {
    return one("gmail_search", { query: clean(m[1] ?? "") }, "search your email");
  }
  if (/\b(check|show|list|what('s| is) on)\b.*\b(calendar|schedule|events?)\b|\bmy (calendar|events|schedule)\b/i.test(t)) {
    return one("google_calendar_list_events", {}, "check your calendar");
  }
  if ((m = /\b(?:search|find)\s+(?:my\s+)?(?:google\s+)?drive\s+(?:for\s+)?(.+)/i.exec(t))) {
    return one("google_drive_search", { query: clean(m[1] ?? "") }, "search your Drive");
  }
  if ((m = /\b(?:search|find)\s+(?:my\s+)?notion\s+(?:for\s+)?(.+)/i.exec(t))) {
    return one("notion_search", { query: clean(m[1] ?? "") }, "search Notion");
  }
  if (/\b(list|show)\b.*\bslack channels\b|\bmy slack channels\b/i.test(t)) {
    return one("slack_list_channels", {}, "list Slack channels");
  }
  if ((m = /\bsearch\s+(?:hugging ?face\s+)?models?\s+(?:for\s+)?(.+)/i.exec(t))) {
    return one("hf_search_models", { query: clean(m[1] ?? "") }, "search Hugging Face models");
  }
  if ((m = /\bsearch\s+(?:hugging ?face\s+)?datasets?\s+(?:for\s+)?(.+)/i.exec(t))) {
    return one("hf_search_datasets", { query: clean(m[1] ?? "") }, "search Hugging Face datasets");
  }
  if ((m = /\bsearch\s+spotify\s+(?:for\s+)?(.+)/i.exec(t))) {
    return one("spotify_search", { query: clean(m[1] ?? "") }, "search Spotify");
  }
  if (/\bmy top (spotify )?tracks\b/i.test(t)) {
    return one("spotify_top_tracks", {}, "get your top tracks");
  }


  // ---- Connectors: generic platform+noun direct routing ----
  // "list my gitlab projects", "show linear issues", "search trello for x",
  // "my supabase projects", "youtube search cats" — resolved against the
  // actually-registered tool names, so every connector tool family is
  // reachable without a model tool-call. Writes still pass approval gate.
  {
    const platforms: Record<string,string> = {
      github:"github", gitlab:"gitlab", bitbucket:"bitbucket", notion:"notion",
      slack:"slack", linear:"linear", trello:"trello", airtable:"airtable",
      asana:"asana", calendly:"calendly", supabase:"supabase", jira:"jira",
      youtube:"youtube", gmail:"gmail", drive:"google_drive", calendar:"google_calendar",
      "hugging face":"hf", huggingface:"hf", spotify:"spotify", discord:"discord",
      telegram:"telegram", twitch:"twitch", vercel:"vercel", dropbox:"dropbox", box:"box"
    };
    const plat = Object.keys(platforms).find((k)=> new RegExp("\\b"+k.replace(" ","\\s+")+"\\b","i").test(t));
    if (plat) {
      const prefix = platforms[plat] as string;
      const searchM = new RegExp("\\bsearch\\s+(?:my\\s+)?"+plat.replace(" ","\\s+")+"\\s+(?:for\\s+)?(.+)","i").exec(t)
        ?? new RegExp("\\b"+plat.replace(" ","\\s+")+"\\s+search\\s+(?:for\\s+)?(.+)","i").exec(t);
      if (searchM) {
        const cand = [prefix+"_search", prefix+"_search_repos"].find((n)=>knownTools.has(n));
        if (cand) return one(cand, { query: clean(searchM[1] ?? "") }, "search " + plat);
      }
      if (/\b(list|show|what are|my)\b/i.test(t)) {
        const nouns = ["projects","issues","repos","repositories","boards","cards","lists","tasks","channels","events","event types","bases","records","teams","organizations","workspaces","pull requests","merge requests","pipelines","deployments","domains","videos","playlists","labels","calendars","files","users","members","streams","followers"];
        const noun = nouns.find((n)=> new RegExp("\\b"+n+"\\b","i").test(t));
        if (noun) {
          const slug = noun.replace(/ /g,"_");
          if (prefix === "github" && (noun === "repos" || noun === "repositories")) return null;
          const cand = [prefix+"_"+slug, prefix+"_list_"+slug, prefix+"_"+slug.replace(/s$/,"")]
            .find((n)=>knownTools.has(n));
          if (cand) return one(cand, {}, "list your " + plat + " " + noun);
        }
        const me = [prefix+"_me", prefix+"_user", prefix+"_whoami", prefix+"_profile", prefix+"_viewer", prefix+"_channel"]
          .find((n)=>knownTools.has(n));
        if (me && /\b(my|me|account|profile|who am i)\b/i.test(t) && !noun) {
          return one(me, {}, "check your " + plat + " account");
        }
      }
    }
  }

  // ---- Personal tools ----
  if (/\b(list|show|what are)\b.*\b(todos?|tasks?|to-do)\b|\bmy (todos?|tasks)\b/i.test(t)) {
    return one("todo_list", {}, "list your tasks");
  }
  if ((m = /\b(?:add|create)\s+(?:a\s+)?(?:todo|task)\s*[:\-]?\s*(.+)/i.exec(t))
    || (m = /\bremind me to\s+(.+)/i.exec(t))) {
    return one("todo_add", { title: clean(m[1] ?? "") }, "add that task");
  }
  if (/\b(list|show)\b.*\bgoals?\b|\bmy goals\b/i.test(t)) {
    return one("goal_list", {}, "list your goals");
  }
  if ((m = /\b(?:add|create|set)\s+(?:a\s+)?goal\s*[:\-]?\s*(.+)/i.exec(t))) {
    return one("goal_add", { title: clean(m[1] ?? "") }, "add that goal");
  }
  if (/\b(list|show)\b.*\bnotes?\b|\bmy notes\b/i.test(t)) {
    return one("note_list", {}, "list your notes");
  }
  if ((m = /\b(?:save|create|add)\s+(?:a\s+)?note\s*[:\-]\s*(.+)/i.exec(t))) {
    const body = clean(m[1] ?? "");
    return one("note_save", { title: body.slice(0, 80), body }, "save that note");
  }
  if (/\b(list|show)\b.*\b(people|contacts)\b|\bmy (people|contacts)\b/i.test(t)) {
    return one("people_list", {}, "list your people");
  }
  if ((m = /\b(?:search|find)\s+(?:my\s+)?(?:people|contacts)\s+(?:for\s+)?(.+)/i.exec(t))) {
    return one("people_search", { query: clean(m[1] ?? "") }, "search your people");
  }
  if (/\b(list|show)\b.*\bmemories\b|\bwhat do you remember\b/i.test(t)) {
    return one("memory_list", {}, "list your memories");
  }
  if ((m = /\bremember\s+(?:that\s+|:\s*)(.+)/i.exec(t))) {
    return one("memory_save", { text: clean(m[1] ?? "") }, "save that memory");
  }
  if ((m = /\b(?:search|find)\s+(?:my\s+)?(?:chats?|conversations?|sessions?)\s+(?:for\s+)?(.+)/i.exec(t))) {
    return one("session_search", { query: clean(m[1] ?? "") }, "search your chats");
  }
  if (/\b(list|show)\b.*\btracking\b|\bwhat am i tracking\b/i.test(t)) {
    return one("tracking_list", {}, "list what you're tracking");
  }

  // ---- Computer / code ----
  if (/\bgit status\b|\bstatus of (the|my) repo\b/i.test(t)) return one("git_status", {}, "check git status");
  if (/\bgit diff\b|\bshow (the )?diff\b/i.test(t)) return one("git_diff", {}, "show the diff");
  if (/\bgit log\b|\brecent commits\b/i.test(t)) return one("git_log", { limit: 20 }, "show recent commits");
  if ((m = /\b(?:list|show)\s+files?\s+(?:in\s+)?([\w./~-]+)?/i.exec(t))) {
    return one("fs_list", m[1] ? { path: m[1] } : {}, "list files");
  }
  if ((m = /\b(?:read|open|show)\s+(?:the\s+)?file\s+([\w./~-]+)/i.exec(t))) {
    return one("fs_read", { path: m[1] ?? "" }, "read that file");
  }
  if ((m = /\bsearch\s+(?:the\s+)?code\s+(?:for\s+)?(.+)/i.exec(t))) {
    return one("code_search", { pattern: clean(m[1] ?? "") }, "search the code");
  }
  if (/\brun (the )?tests?\b/i.test(t)) return one("test_run", {}, "run the tests");
  if (/\bdiagnostics\b|\bhealth check\b/i.test(t)) return one("diagnostics", {}, "run diagnostics");
  if ((m = /\brun\s+(?:the\s+)?command\s*[:\-]?\s*`?([^`]+)`?$/i.exec(t))) {
    return one("exec", { command: clean(m[1] ?? "") }, "run that command");
  }

  void lower;
  void contextUrl;
  return null;
}

/** Expand __rest into the tool's first required string argument. */
export function expandRestArg(
  args: Record<string, unknown>,
  parameters: Record<string, unknown> | undefined
): Record<string, unknown> {
  const rest = args.__rest;
  if (typeof rest !== "string") return args;
  const { __rest: _drop, ...restArgs } = args;
  const props = (parameters?.properties ?? {}) as Record<string, { type?: string }>;
  const required = Array.isArray(parameters?.required) ? parameters.required as string[] : [];
  const preferred = ["query", "text", "prompt", "place", "url", "title", "name", "word", "symbol", "coin", "country", "pattern", "path", "command", "code", "expression"];
  const key = preferred.find((k) => k in props)
    ?? required.find((k) => props[k]?.type === "string")
    ?? Object.keys(props).find((k) => props[k]?.type === "string");
  if (!key) return restArgs;
  const numeric = props[key]?.type === "number" || props[key]?.type === "integer";
  return { ...restArgs, [key]: numeric ? Number(rest) : rest };
}
