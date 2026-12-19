#!/usr/bin/env node
// Syntax-check the web console's inline scripts and service worker.
// The console ships as one HTML file with no build step, so a typo in
// its inline JS would otherwise reach users uncaught. Compilation
// only (vm.Script) — nothing is executed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "console", "index.html"), "utf8");

let checked = 0;
for (const match of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) {
  checked += 1;
  try {
    new Script(match[1], { filename: `console/index.html#script-${checked}` });
  } catch (error) {
    console.error(`console inline script ${checked} does not parse: ${error.message}`);
    process.exit(1);
  }
}
if (checked === 0) {
  console.error("no inline scripts found in console/index.html — extraction is broken");
  process.exit(1);
}

try {
  new Script(readFileSync(join(root, "console", "sw.js"), "utf8"), { filename: "console/sw.js" });
} catch (error) {
  console.error(`console/sw.js does not parse: ${error.message}`);
  process.exit(1);
}

// Layout invariants for the app shell (regression guard for the iOS
// composer floating/overlapping starter cards): the scroll region must
// be shrinkable, the composer in-flow at the bottom, and the shell
// height synced to the visual viewport for keyboard/toolbar changes.
const layoutChecks = [
  [/--app-height:100dvh/, "app-height dvh fallback"],
  [/height:var\(--app-height\)/, "body uses --app-height"],
  [/visualViewport/, "visualViewport height sync"],
  [/#log,#empty\{flex:1 1 auto;min-height:0;overflow-y:auto/, "scroll region shrinkable (min-height:0)"],
  [/#composerWrap\{flex:none/, "composer in-flow flex:none"],
  // Safe-area bottom padding may be direct env() or via the
  // --safe-bottom custom property (defined from env() below).
  [/#composerWrap\{[^}]*(env\(safe-area-inset-bottom\)|var\(--safe-bottom\))/, "composer safe-area padding"],
  [/--safe-bottom:env\(safe-area-inset-bottom\)/, "--safe-bottom from env(safe-area-inset-bottom)"],
  [/#topbar\{flex:none\}/, "header fixed-height flex:none"],
  [/interactive-widget=resizes-content/, "viewport resizes-content"],
  // Composer flush: shell anchored at top:0, never offsetTop-shifted.
  [/body\{position:fixed;left:0;right:0;top:0;/, "body anchored top:0"],
  [/--vv-height:100dvh;--vv-top:0px/, "visual-viewport vars for overlays"],
  [/\.overlayWrap,#view-settings,#confirmWrap,#voiceWrap\{top:var\(--vv-top\);height:var\(--vv-height\)/, "overlays anchored to visual viewport"],
  // Compact empty state fits a phone viewport: 2-col starters.
  [/\.starters\{/, "compact starters"],
  [/\.starters\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\);gap:7px\}/, "compact 2-column starters"],
  [/--tap: 44px/, "44px tap targets"],
  [/forced-colors:active/, "forced-colors support"],
  [/\[hidden\]\{display:none!important\}/, "[hidden] beats display:flex (empty/log void)"],
  [/body\.homeMode #empty\{flex:none;overflow:visible;margin-top:auto\}/, "home group margin-auto centering"],
  [/body\.homeMode #composerWrap\{margin-bottom:auto/, "home composer directly under topics (one centered group)"],
  [/removeProperty\("--app-height"\)/, "shell height unpinned when no keyboard (flush bottom)"],
  // Session persistence: bootstrap always asks the server (httpOnly
  // cookie may hold the session when localStorage was evicted), token
  // persistence evicts caches on quota failure, boot splash hides on
  // first show() so refresh never flashes the login page.
  [/credentials: "same-origin"/, "fetch sends session cookie"],
  [/function persistToken\(retried\)/, "token persistence with quota retry"],
  [/id="boot"/, "boot splash present"],
  [/\$\("boot"\); if \(boot\) boot\.hidden = true/, "boot splash hides on first show"],
  // iOS PWA voice/push: installed-app push messaging, silent
  // re-subscribe when permission is granted, TTS voice/lang + unlock,
  // dictation error surfacing (no silent mic failure).
  [/apple-touch-icon" sizes="180x180"/, "apple-touch-icon 180"],
  [/Add to Home Screen/, "iOS push install guidance"],
  [/iOS 16\.4 or later/, "iOS push version guidance"],
  [/async function subscribePush\(\)/, "push subscribe helper (stale-key retry)"],
  [/function unlockSpeech\(\)/, "TTS gesture unlock"],
  [/function queueSpeech\(plain, onDone\)/, "TTS chunked queue with voice/lang"],
  [/Microphone is blocked/, "dictation permission error surfaced"],
  [/blud:open-url/, "notification click routes without reload"],
  // Compact pill UI + send morphs to stop in the same spot.
  [/\.starter\{min-height:42px;[^}]*border-radius:999px\}/, "pill-shaped compact starters"],
  [/id="send"[^>]*><svg class="ic sendIcon"/, "send button carries send icon"],
  [/class="ic stopIcon" hidden/, "send button carries stop icon (morph)"],
  [/sendBtn\.classList\.toggle\("isStop", next\)/, "send morphs to stop when busy"],
  // Top-tier chat layout: flat neutral surfaces, soft gray assistant
  // bubbles, soft blue user bubbles, prominent rounded composer,
  // grouped drawer.
  [/--surface:#262624/, "neutral dark surface"],
  [/--surface:#FAF9F7/, "neutral light surface"],
  [/body\{background:var\(--surface\)/, "flat page background (no decorative blooms)"],
  [/\.b\{font-size:16px;line-height:1\.7/, "assistant plain-text column type"],
  [/\.b\{background:var\(--bubble-b\);color:var\(--on\);border-radius:18px;padding:9px 14px;width:fit-content;max-width:85%/, "soft gray assistant bubble"],
  [/\.u\{background:var\(--bubble-u\);color:var\(--bubble-u-on\);border-radius:18px/, "soft blue user bubble"],
  [/--bubble-b:#333331;--bubble-u:#24507E/, "dark bubble colors"],
  [/--bubble-b:#F0EEE9;--bubble-u:#D9EAFB/, "light bubble colors"],
  [/#q\{font-size:16px/, "composer 16px (no iOS focus zoom)"],
  // Slim pill composer: ~48px single line, grows to 5 lines then scrolls,
  // mic while empty, mic + send together with text, send morphs to
  // stop while busy.
  [/#composer\{border-radius:999px;padding:3px/, "slim pill composer single-line"],
  [/#composer\.multi\{border-radius:24px\}/, "composer radius relaxes when multiline"],
  [/#q\{height:40px;min-height:40px;max-height:128px/, "composer 40px line, 128px (5-line) cap"],
  [/Math\.max\(40, Math\.min\(q\.scrollHeight, 128\)\)/, "auto-grow capped at 5 lines"],
  [/classList\.toggle\("multi"/, "multiline class toggled by auto-grow"],
  [/classList\.toggle\("hasText"/, "hasText class drives mic/send swap"],
  [/#composer:not\(\.hasText\):not\(\.isBusy\) #send\{display:none\}/, "send hidden while empty (mic shows)"],
  [/#composer\.hasText #mic\{display:inline-flex\}/, "mic and send both visible with text"],
  [/#composer\.isBusy #mic\{display:none\}/, "mic hidden while responding (stop shows)"],
  [/#composer #send\{width:36px;height:36px;min-width:36px;min-height:36px;max-width:36px;max-height:36px;aspect-ratio:1\/1;flex:0 0 36px;padding:0;border:0;border-radius:50%/, "send disc is a locked perfect circle (no .primary padding/min-height oval)"],
  [/#composer #send\.isStop\{background:var\(--accent\)/, "stop morph keeps the accent color"],
  [/placeholder="Message"/, "Message placeholder"],
  [/aria-label="Attach, research or voice"[^>]*><svg class="ic"><use href="#i-plus"/, "plus attach button"],
  [/"Previous 7 days"/, "drawer date grouping"],
  [/#scrollBottom\{left:50%/, "centered scroll-to-bottom"],
];
for (const [pattern, label] of layoutChecks) {
  if (!pattern.test(html)) {
    console.error(`console layout invariant missing: ${label}`);
    process.exit(1);
  }
}
if (/#composerWrap\{[^}]*position:(fixed|absolute)/.test(html)) {
  console.error("console layout invariant broken: composer must not be fixed/absolute");
  process.exit(1);
}
for (const [pattern, label] of [
  [/top:var\(--app-offset\)/, "body must not be offsetTop-shifted (gap below disclaimer)"],
  [/showTools|Show tool activity|toolChip/, "tool activity must never be shown"],
  [/maybeAutoOpenArtifacts/, "artifacts must never auto-open"],
  [/error: http/, "raw http status errors must not reach the user"],
  [/if \(!token\) \{ show\("signin"\); return; \}/, "bootstrap must ask server (cookie session) before showing login"],
  [/id="stop"/, "no separate stop button: send morphs into stop in place"],
  [/id="stop"/, "no separate stop button beside send (send morphs instead)"],
]) {
  if (pattern.test(html)) {
    console.error(`console invariant broken: ${label}`);
    process.exit(1);
  }
}
for (const [pattern, label] of [
  [/isStop/, "send button morphs into stop while responding"],
  [/\.starter\{border-radius:999px/, "starter boxes are pill-shaped"],
  // Mascot identity: header avatar + name pill, home, sign-in, drawer,
  // and the blinking working indicator.
  [/#topbar\{display:grid;grid-template-columns:1fr auto 1fr/, "topbar left/center/right grid"],
  [/class="brandAvatarClip"><img src="\/mascot\.png"/, "header mascot avatar"],
  [/\.brandAvatarClip\{display:block;width:44px;height:44px;border-radius:999px/, "circular header avatar base"],
  [/#brandBtn\{flex-direction:row;align-items:center;gap:8px;min-height:44px/, "header is one row pill (avatar+name+status, no overlap)"],
  [/\.brandAvatar,\.brandAvatarClip\{width:34px;height:34px\}/, "header avatar 34px inside the row pill"],
  [/\.brandName\{margin-top:0;padding:0;background:none;border:0;box-shadow:none/, "name/status never overlap the avatar"],
  [/#topbar\{min-height:56px/, "header height locked 56px"],
  [/#composerAux\{display:flex;align-items:center;gap:6px;overflow-x:auto/, "queue chips in slim aux row above composer"],
  [/#composer\{min-height:48px;border-radius:999px;padding:3px\}/, "composer stays 48px pill in busy state"],
  [/\.queueStatus\{min-height:28px/, "queue status chip slim 28px"],
  [/\.queueChip\{min-height:30px/, "queued chips slim 30px, dismissible"],
  [/id="composerAux"><div id="queueChips"/, "queue chips outside the composer form"],
  [/No verb\/elapsed text here: the header pill is the single status/, "single thinking status source (header pill only)"],
  [/body\.isBusy #composerHint\{display:none\}/, "disclaimer hidden while busy"],
  [/\.tabBtn\{width:48px;height:40px\}/, "tab bar compact 40px tall"],
  [/<img id="homeMascot" src="\/mascot\.png"/, "home greeting mascot"],
  [/#homeMascot\{width:68px;height:68px/, "home mascot compact 68px"],
  [/<img class="authMascot" src="\/mascot\.png"/, "sign-in mascot"],
  [/mascot\.className = "wMascot"/, "working indicator is the mascot"],
  [/BLINK_FRAMES = \[0, 1, 2, 3, 4, 5, 6, 7\]/, "working mascot blink frames"],
  [/for \(const stale of log\.querySelectorAll\("\.working"\)\) stale\.remove\(\);/, "single working indicator guard"],
  [/No working indicator alongside streaming text/, "mascot replaced by reply bubble, never doubled"],
  // Error dedupe: one presentation; action/retry only when they help.
  [/if \(errored && !res\.out\) \{\s*turns\.push\(\{ role: "err"/, "no error card when the reply already explains it"],
  [/errorAction: info\.action \? info\.action : undefined/, "reconnect action rides under the explaining bubble"],
  [/function errorInfoFrom\(src, status, message\)/, "structured error code/action parsing"],
  [/"github_reconnect"/, "github reconnect action handled"],
  [/t\.retryable === true/, "Retry only when a retry can help"],
  // Drawer carries search/artifacts/settings after top-bar declutter.
  [/id="libArtifacts"[^>]*>[\s\S]*?id="artBadge"/, "library badge lives in the drawer"],
  [/\$\("sideSettings"\)\.onclick = \(\) => openSettings\(\);/, "settings reachable from the drawer"],
]) {
  if (!pattern.test(html)) { console.error(`console layout invariant missing: ${label}`); process.exit(1); }
}
for (const [pattern, label] of [
  [/id="searchBtn"|id="artifactsBtn"|id="settingsBtn"/, "top bar decluttered: search/artifacts/settings moved to the drawer"],
  [/className = "wDots"/, "working indicator is the mascot, not plain dots"],
  [/if \(errored\) turns\.push\(\{ role: "err"/, "error card must not duplicate an explaining reply"],
]) {
  if (pattern.test(html)) { console.error(`console invariant broken: ${label}`); process.exit(1); }
}
// Polish pass: readable danger actions in both themes, >=40px
// secondary tap targets, honest feedback states, focus restore,
// markdown task lists / bare URLs, pill-button consistency, and
// dead-CSS guards for the removed aurora/rainbow remnants.
for (const [pattern, label] of [
  [/\.dangerBtn\{background:var\(--danger\);color:var\(--surface\)\}/, "danger button readable in both themes"],
  [/\.topic,\.modeChip,\.followUp\{min-height:40px\}/, "secondary chips >=40px tap targets"],
  [/dark \? "#262624" : "#FAF9F7"/, "theme-color matches flat surfaces"],
  [/classList\.toggle\("dangerBtn", danger === true\)/, "confirm danger styling only on explicit danger flag"],
  [/"Sign out others", true\)/, "sign-out-others confirm is danger-styled"],
  [/"ctxMenu","slashMenu","profileWrap"\]/, "slash menu + profile sheet count as overlays for Escape"],
  [/lastSubmittedCode/, "OTP auto-submit guarded against per-keystroke resubmit"],
  [/SLASH_ALIASES = \{ "\/clear": "\/new" \}/, "slash alias typed-only, no duplicate menu entry"],
  [/id="searchEmpty" hidden/, "search empty state outside the listbox"],
  [/id="voiceOrb"[^>]*><svg class="ic" aria-hidden="true"><use href="#i-wave"/, "voice orb carries a waveform icon"],
  [/<span>System<\/span>/, "theme segment is labelled, not icon-only"],
  [/\.termBtn\{[^}]*border-radius:999px/, "computer terminal actions are pills like chat"],
  [/function restoreFocus\(el\)/, "overlay focus restore with drawer fallback"],
  [/li\.className = "task"/, "markdown task lists render checkboxes"],
  [/wrap\.setAttribute\("role", "region"\); wrap\.setAttribute\("aria-label", "Table"\)/, "markdown tables are labelled regions"],
  [/scrollBottom"\)\.style\.bottom = \(wrap\.offsetHeight \+ barH \+ 10\)/, "scroll-to-bottom pill tracks composer + tab bar height"],
  [/row\.setAttribute\("role", "option"\)/, "search results are listbox options"],
  [/scheduleSaveDraft/, "draft saving is debounced"],
  [/aria-activedescendant/, "combobox active-descendant wiring"],
]) {
  if (!pattern.test(html)) { console.error(`console polish invariant missing: ${label}`); process.exit(1); }
}
for (const [pattern, label] of [
  [/radial-gradient/, "no aurora/radial decorative gradients"],
  [/\.starter:nth-child\(\d\) \.icwrap\{background:linear-gradient/, "no rainbow starter icons"],
  [/network error -|something went wrong"|Blud is (busy|working)/, "copy is sentence-case with lowercase blud"],
  [/color:var\(--bg\)/, "no undefined --bg variable"],
]) {
  if (pattern.test(html)) { console.error(`console polish invariant broken: ${label}`); process.exit(1); }
}
// Only functional shimmer gradients (skeleton + working verb) may remain.
const gradientCount = (html.match(/linear-gradient/g) || []).length;
if (gradientCount > 2) {
  console.error(`console polish invariant broken: ${gradientCount} linear-gradients (only skeleton/working shimmer allowed)`);
  process.exit(1);
}
// Drawer lists chats before projects.
if (html.indexOf('id="drawerList"') > html.indexOf('id="dProjects"')) {
  console.error("console layout invariant broken: drawer must list chats before projects");
  process.exit(1);
}

// Navigation expansion: drawer tabs + bottom tab bar + profile sheet +
// live status + connectors hub. Every tab maps to a real surface
// (chat/library/goals/memory, connectors/settings under More);
// no dead tabs, no fake statuses. There is no Code tab or IDE: blud's
// computer works behind the scenes from chat, finished work lands in
// the Library, and its one direct window is the profile sheet's
// Computer terminal.
for (const [pattern, label] of [
  [/class="drawerTitle">blud</, "drawer big blud title"],
  [/>Tabs<\/p>/, "drawer TABS section"],
  [/>More<\/p>/, "drawer MORE section"],
  [/data-tab="chat"[^>]*>[\s\S]*?Main chat/, "drawer Main chat tab"],
  [/data-tab="library"[^>]*>[\s\S]*?Library/, "drawer Library tab"],
  [/data-tab="goals"[^>]*>[\s\S]*?Goals/, "drawer Goals tab"],
  [/data-tab="memory"[^>]*>[\s\S]*?Memory/, "drawer Memory tab"],
  [/id="dConnections"/, "drawer Connectors row (More)"],
  [/data-tab="settings"[^>]*>[\s\S]*?Settings/, "drawer Settings row (More)"],
  [/id="drawerListLabel">Chats</, "drawer CHATS section"],
  [/id="drawerSearchBtn" class="drawerSearchPill"/, "drawer bottom Search pill"],
  [/id="drawerNewChat" class="drawerCircle"/, "drawer bottom new-chat circle"],
  [/\$\("drawerNewChat"\)\.onclick = \(\) => \{ newChat\(\); closeDrawer\(\); \};/, "drawer new-chat circle wired"],
  [/\.navRow\[aria-current="page"\]\{background:var\(--nav-sel\)/, "drawer selected pill highlight"],
  [/#drawer\{width:min\(340px,88vw\)/, "drawer leaves chat peeking on mobile"],
  [/function goTab\(tab\)/, "tab switching wired"],
  [/function openGoalsPanel\(\)/, "goals tab is a real todos+goals view"],
  [/fetchPersonal\("todos"\)/, "goals view reads todos API"],
  [/fetchPersonal\("goals"\)/, "goals view reads goals API"],
  [/function openMemoryHomePanel\(\)/, "memory tab is projects+memory"],
  // Bottom tab bar: floating pill, mobile only, keyboard-aware.
  [/id="tabBar" aria-label="Main tabs"/, "bottom tab bar present"],
  [/class="tabBtn" type="button" data-tab="goals"/, "tab bar goals icon"],
  [/\.tabBtn\[aria-current="page"\]/, "tab bar selected pill"],
  [/html\.kbOpen #tabBar,body\.qFocus #tabBar,body\.drawerOpen #tabBar\{display:none\}/, "tab bar hides for keyboard/drawer"],
  [/classList\.toggle\("kbOpen", covered > 80\)/, "keyboard detection from visualViewport"],
  [/@media\(min-width:900px\)\{#tabBar\{display:none\}\}/, "tab bar hidden on desktop"],
  // Profile/status sheet: real data only, honest unknowns.
  [/id="brandBtn"[^>]*aria-haspopup="dialog"/, "header mascot opens profile sheet"],
  [/id="profileWrap" class="overlayWrap" hidden role="dialog" aria-modal="true"/, "profile sheet dialog"],
  [/data-profile-tab="activity"/, "profile Activity tab"],
  [/data-profile-tab="approvals"/, "profile Approvals tab"],
  [/data-profile-tab="computer"/, "profile Computer tab"],
  [/function renderProfileComputer\(body\)/, "computer tab renders the terminal"],
  [/api\("\/v1\/workspace\/terminal"/, "terminal streams from the workspace endpoint"],
  [/Sandboxed · network /, "jailed sandbox status measured from meta"],
  [/Not sandboxed on this server \(owner-only\) · network on/, "unjailed sandbox status is honest"],
  [/terminal is owner-only on this server/, "terminal 403 explains owner-only"],
  [/works behind the scenes from chat/, "computer copy: behind the scenes from chat"],
  [/finished work lands in your Library/, "computer copy: Library holds finished work"],
  [/data-profile-tab="browser"/, "profile Browser tab"],
  [/data-profile-tab="memory"/, "profile Memory tab"],
  [/data-profile-tab="soul"/, "profile Soul tab"],
  [/isn't told which browser lane is active/, "browser lane honestly unknown client-side"],
  [/accountDetails\.isOwner/, "approvals owner/exec state from account API"],
  [/data-mascot-choice="\/mascot-blob\.png"/, "mascot variant picker uses shipped asset"],
  [/function applyMascotChoice\(\)/, "mascot variant applied everywhere"],
  // Compact profile sheet (on-device screenshot regression guards).
  [/\.sheetNote\{color:var\(--muted\);font-size:13\.5px;line-height:1\.5/, "sheet note compact 13.5px"],
  [/#profileName\{margin:10px 0 1px;font-size:22px/, "profile name compact 22px"],
  [/\.profileAvatar\{position:relative;width:84px;height:84px\}/, "profile avatar 84px"],
  [/#profileEdit\{position:absolute;right:0;bottom:0;width:28px;height:28px/, "edit pencil disc proportioned 28px"],
  [/#profileClose\{[^}]*background:var\(--raised\);color:var\(--on\);border:1px solid var\(--border\)/, "close disc has real contrast"],
  [/class="ptLabel">Computer<\/span>/, "profile tabs carry visible labels"],
  [/\.profileTab\{flex:1;min-width:0;min-height:44px/, "profile tabs compact 44px"],
  [/\.termOut\{min-height:104px;max-height:min\(300px,38dvh\)/, "terminal sized to content, no empty void"],
  [/\.termEmpty\{[^}]*font-size:13px;line-height:1\.45;letter-spacing:0/, "terminal empty text normal spacing"],
  [/#profileBody\{overflow-y:auto;min-height:0/, "profile body no forced void height"],
  [/input\.termInput\{[^}]*height:44px;min-height:44px/, "terminal input aligns 44px with Run/Clear"],
  [/@media\(max-width:660px\)\{\.b\{font-size:15px;line-height:1\.6\}/, "chat type compact at phone width"],
  [/\.drawerTitle\{font-size:24px/, "drawer title compact 24px"],
  [/\.navRow\{[^}]*min-height:48px[^}]*font-size:15px/, "drawer nav rows compact"],
  [/\.tabBtn\{width:48px;height:40px/, "tab bar buttons compact 40px tall"],
  [/#empty h2\{font-size:26px;font-weight:600/, "home greeting compact 26px"],
  [/#signin h1,#verify h1,#reset h1\{font-size:26px\}/, "auth headings compact 26px"],
  [/\.btnPrimary,\.btnOutline\{[^}]*min-height:46px[^}]*font-size:14\.5px/, "primary actions compact"],
  [/html \{ -webkit-text-size-adjust: 100%; text-size-adjust: 100%; \}/, "iOS text inflation disabled"],
  // Live status under the header name while working.
  [/id="brandStatus" hidden/, "header live status line"],
  [/function syncLiveStatus\(\)/, "live status sync"],
  [/streamOut \? "Writing" : workingVerb\(\)/, "live verb from real working state"],
  [/body\.isBusy \.brandAvatarClip img/, "header mascot animates while busy"],
  // Connectors hub: catalog API + honest GitHub fallback + safe keys.
  [/apiJson\("\/v1\/connectors"\)/, "connectors catalog endpoint"],
  [/\/v1\/connectors\/" \+ encodeURIComponent\(entry\.id\) \+ "\/connect"/, "connector connect endpoint"],
  [/\/v1\/connectors\/" \+ encodeURIComponent\(entry\.id\) \+ "\/test"/, "connector test endpoint"],
  [/method: "DELETE" \}\)/, "connector disconnect endpoint"],
  [/full connectors catalog isn't available on this server yet/, "honest fallback when catalog absent"],
  [/input\.type = field\.secret \? "password" : "text"/, "api-key connect uses password input for secret fields"],
  [/if \(field\.secret\) input\.value = ""; \/\/ clear secrets immediately/, "api key cleared, never stored on device"],
  [/setupSteps/, "needs-setup steps from payload"],
  [/Search connectors/, "connectors hub search"],
  // Realness audit guards.
  [/if \(researchMode\) return "Researching";/, "research verb is measured, not cycling phases"],
  [/>Try a topic</, "topics are suggestions, not fake popularity"],
  [/Everything blud made for you/, "library label matches whole-workspace list"],
  [/artifactBadgePaths/, "library badge dedupes artifacts"],
  [/One-tap GitHub sign-in isn't set up on this server/, "github device flow config-gated honestly"],
  [/Notifications aren't set up on this server yet/, "push config-gated honestly"],
]) {
  if (!pattern.test(html)) { console.error(`console navigation invariant missing: ${label}`); process.exit(1); }
}
for (const [pattern, label] of [
  [/data-tab="code"|modeToggle|codeView|codeMode|bludSetMode|data-mode-btn/, "no Code tab/mode anywhere (computer lives behind chat)"],
  [/bludCode|decorateCodeBlock|blud:open-code|blud:show-diff|id="artCode"|id="diffWrap"/, "no IDE hooks, diff overlay or Open-in-Code affordance"],
  [/Searching sources|Synthesizing/, "no theatrical research phases"],
  [/Popular topics/, "no fake popularity claim"],
  [/id="voiceBtn"/, "no permanently hidden voice button"],
  [/Forecast near me/, "weather starter does not claim location it does not have"],
]) {
  if (pattern.test(html)) { console.error(`console navigation invariant broken: ${label}`); process.exit(1); }
}
// Drawer order: tabs before chats before projects.
if (!(html.indexOf('data-tab="chat"') < html.indexOf('id="drawerList"') &&
      html.indexOf('id="drawerList"') < html.indexOf('id="dProjects"'))) {
  console.error("console layout invariant broken: drawer must order tabs, chats, projects");
  process.exit(1);
}

// Service-worker version embeds the shell content hash.
const shellHash = createHash("sha256").update(html).digest("hex").slice(0, 12);
const sw = readFileSync(join(root, "console", "sw.js"), "utf8");
if (!sw.includes(`blud-shell-${shellHash}`)) {
  console.error(`console/sw.js SHELL_VERSION must embed the index.html hash blud-shell-${shellHash}`);
  process.exit(1);
}

console.log(`console scripts parse (${checked} inline + sw.js), layout invariants ok`);

// CSP compatibility (server.ts serves the console with a restrictive
// Content-Security-Policy): every subresource the static HTML loads
// must be same-origin or data:/blob:, inline script/style must stay
// allowed by the policy, and the Supabase auth origin the console
// fetches directly must be the one connect-src allows. A mismatch
// here means a console that loads blank in production.
const serverTs = readFileSync(join(root, "packages", "runtime", "src", "server.ts"), "utf8");
for (const directive of [
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "frame-ancestors 'none'",
  "object-src 'none'"
]) {
  if (!serverTs.includes(directive)) {
    console.error(`console CSP directive missing in server.ts: ${directive}`);
    process.exit(1);
  }
}
const supabase = html.match(/const SUPABASE_URL = "(https:\/\/[^"]+)"/);
if (!supabase) {
  console.error("SUPABASE_URL not found in console/index.html — CSP check is broken");
  process.exit(1);
}
if (!serverTs.includes(`connect-src 'self' ${supabase[1]}`)) {
  console.error(`console CSP connect-src does not allow the console's SUPABASE_URL ${supabase[1]}`);
  process.exit(1);
}
for (const match of html.matchAll(/<(?:script|link|img|iframe|audio|video|source)\b[^>]*\b(?:src|href)="([^"]*)"/g)) {
  const url = match[1];
  if (url.startsWith("/") || url.startsWith("#") || url.startsWith("data:") || url.startsWith("blob:")) continue;
  console.error(`console loads a subresource the CSP would block: ${url}`);
  process.exit(1);
}
console.log("console CSP compatibility ok");
