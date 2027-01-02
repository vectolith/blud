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
const html = readFileSync(join(root, "console", "index.html"), "utf8").replace(/\r\n/g, "\n");

let checked = 0;
for (const match of html.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*type="application\/ld\+json")[^>]*>([\s\S]*?)<\/script>/g)) {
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
  [/\.starters\{display:block;max-width:560px/, "human list starters"],
  [/--tap: 44px/, "44px tap targets"],
  [/forced-colors:active/, "forced-colors support"],
  [/\[hidden\]\{display:none!important\}/, "[hidden] beats display:flex (empty/log void)"],
  [/body\.homeMode #empty\{flex:1 1 auto;min-height:0;overflow-y:auto;margin:0;justify-content:safe center\}/, "home content centers above the dock, scrolls when tall"],
  [/body\.homeMode #composerWrap\{margin-bottom:0;padding-top:6px\}/, "home composer docked at bottom, never centered with content"],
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
  [/\.starter\{display:flex;width:100%;min-height:44px/, "human starter rows"],
  [/id="send"[^>]*><svg class="ic sendIcon"/, "send button carries send icon"],
  [/class="ic stopIcon"[^>]* hidden>/, "send button carries stop icon (morph)"],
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
  [/aria-label="Attach, research or voice"[^>]*><svg class="ic" aria-hidden="true" focusable="false"><use href="#i-plus"/, "plus attach button"],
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
  [/\.starter \.icwrap\{width:auto;height:auto;border-radius:0;background:none!important/, "plain starter icons, no wells"],
  // Mascot identity: header avatar + name pill, home, sign-in, drawer,
  // and the blinking working indicator.
  [/#topbar\{display:grid;grid-template-columns:1fr auto 1fr/, "topbar left/center/right grid"],
  [/class="brandAvatarClip"><img src="\/mascot\.png"/, "header mascot avatar"],
  [/\.brandAvatarClip\{display:block;width:44px;height:44px;border-radius:999px/, "circular header avatar base"],
  [/#brandBtn\{flex-direction:row;align-items:center;gap:7px;min-height:44px/, "header is one row pill (avatar+name+status, no overlap)"],
  [/\.brandAvatar,\.brandAvatarClip\{width:34px;height:34px\}/, "header avatar 34px inside the row pill"],
  [/\.brandName\{margin-top:0;padding:0;background:none;border:0;box-shadow:none/, "name/status never overlap the avatar"],
  [/#topbar\{min-height:52px/, "header height locked 52px (Muse-compact)"],
  [/#composerAux\{display:flex;align-items:center;gap:6px;overflow-x:auto/, "queue chips in slim aux row above composer"],
  [/#composer\{min-height:48px;border-radius:999px;padding:3px\}/, "composer stays 48px pill in busy state"],
  [/\.composerRow\{align-items:flex-end;min-height:40px\}/, "composer row 40px so pill is truly 48px (40+3+3+border)"],
  [/@media\(max-width:660px\)\{\.b,\.u\{font-size:15px/, "assistant/user bubble type matches on phone"],
  [/@media\(min-width:900px\)\{\.b\{max-width:80%\}\.uWrap\{max-width:75%\}\}/, "desktop bubble widths not overridden by shell lock"],
  [/\.u\{max-width:100%\}/, "single user-bubble width constraint on the wrap"],
  [/#log\{gap:10px/, "compact turn spacing"],
  [/\.msgActions \.iconbtn\{width:32px;height:30px\}/, "compact message actions row"],
  [/\.queueStatus\{min-height:28px/, "queue status chip slim 28px"],
  [/\.queueChip\{min-height:30px/, "queued chips slim 30px, dismissible"],
  [/id="composerAux"><div id="queueChips"/, "queue chips outside the composer form"],
  [/No verb\/elapsed text here: the header pill is the single status/, "single thinking status source (header pill only)"],
  [/body\.isBusy #composerHint\{display:none\}/, "disclaimer hidden while busy"],
  [/\.tabBtn\{height:40px\}/, "tab pill 52px, 40px targets"],
  [/<img id="homeMascot" src="\/mascot\.png"/, "home greeting mascot"],
  [/#homeMascot\{width:40px;height:40px/, "home mascot compact 40px"],
  [/<img class="authMascot heroMascot" src="\/mascot\.png"/, "sign-in mascot"],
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
  [/id="voiceOrb"[^>]*><svg class="ic" aria-hidden="true" focusable="false"><use href="#i-wave"/, "voice orb carries a waveform icon"],
  [/<span>System<\/span>/, "theme segment is labelled, not icon-only"],
  [/\.termBtn\{[^}]*border-radius:999px/, "computer terminal actions are pills like chat"],
  [/function restoreFocus\(el\)/, "overlay focus restore with drawer fallback"],
  [/li\.className = "task"/, "markdown task lists render checkboxes"],
  [/wrap\.setAttribute\("role", "region"\); wrap\.setAttribute\("aria-label", "Table"\)/, "markdown tables are labelled regions"],
  [/scrollBottom"\)\.style\.bottom = \(wrap\.offsetHeight \+ 10\)/, "scroll-to-bottom pill tracks bottom dock height"],
  [/bottomDock/, "scroll-to-bottom measures the dock container"],
  [/row\.setAttribute\("role", "option"\)/, "search results are listbox options"],
  [/scheduleSaveDraft/, "draft saving is debounced"],
  [/aria-activedescendant/, "combobox active-descendant wiring"],
]) {
  if (!pattern.test(html)) { console.error(`console polish invariant missing: ${label}`); process.exit(1); }
}
for (const [pattern, label] of [
  [/radial-gradient/, "no aurora/radial decorative gradients"],
  [/\.starter:nth-child\(\d\) \.icwrap\{/, "no tinted starter wells"],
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
  [/#drawer\{width:min\(320px,84vw\)/, "drawer leaves chat peeking on mobile"],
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
  [/function renderProfileComputer\(body, segment\)/, "computer tab renders terminal/files/browser"],
  [/api\("\/v1\/workspace\/terminal"/, "terminal streams from the workspace endpoint"],
  [/Sandboxed · network /, "jailed sandbox status measured from meta"],
  [/Not sandboxed on this server \(owner-only\) · network on/, "unjailed sandbox status is honest"],
  [/terminal is owner-only on this server/, "terminal 403 explains owner-only"],
  [/works behind the scenes from chat/, "computer copy: behind the scenes from chat"],
  [/finished work lands in your Library/, "computer copy: Library holds finished work"],
  [/data-profile-tab="browser"/, "profile Browser tab"],
  [/data-profile-tab="memory"/, "profile Memory tab"],
  [/data-profile-tab="soul"/, "profile Soul tab"],
  [/renderProfileComputer\(body, "browser"\)/, "browser tab is live computer browser pane"],
  [/compSeg/, "computer segmented terminal/files/browser"],
  [/\/v1\/workspace\/tree\?path=/, "computer files live tree"],
  [/ensureBrowserPreviewPolling/, "live browser preview poller"],
  [/browserPreviewSeq/, "live preview drops out-of-order frames"],
  [/liveBadge/, "live badge on browser/computer"],
  [/accountDetails\.isOwner/, "approvals owner/exec state from account API"],
  [/data-mascot-choice="\/mascot-blob\.png"/, "mascot variant picker uses shipped asset"],
  [/function applyMascotChoice\(\)/, "mascot variant applied everywhere"],
  // Compact profile sheet (on-device screenshot regression guards).
  [/\.sheetNote\{color:var\(--muted\);font-size:13\.5px;line-height:1\.5/, "sheet note compact 13.5px"],
  [/#profileName\{margin:10px 0 1px;font-size:22px/, "profile name compact 22px"],
  [/\.profileAvatar\{position:relative;width:64px;height:64px\}/, "profile avatar 64px compact"],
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
  [/\.tabBtn\{height:40px\}/, "tab bar buttons 40px tall"],
  [/#empty h2\{font-size:25px;font-weight:620/, "home greeting quiet 25px"],
  [/#signin h1,#verify h1,#reset h1\{font-size:26px\}/, "auth headings compact 26px"],
  [/\.btnPrimary,\.btnOutline\{[^}]*min-height:46px[^}]*font-size:14\.5px/, "primary actions compact"],
  [/html \{ -webkit-text-size-adjust: 100%; text-size-adjust: 100%; \}/, "iOS text inflation disabled"],
  // Drawer geometry + freeform mascot + brand logos (screenshot fixes).
  [/#drawerBody>\*\{flex:none\}/, "drawer rows never flex-shrink/clip under header"],
  [/#drawerBody\{flex:1 1 auto;min-height:0;overflow-y:auto/, "drawer body is the only scroller"],
  [/\.drawerLabelRow\{[^}]*flex-wrap:nowrap/, "drawer section header one nowrap row"],
  [/\.drawerLabelRow \.sectionLabel\{[^}]*white-space:nowrap/, "drawer section label never wraps"],
  [/\.srow\{min-height:48px;border-radius:14px/, "chat rows compact 48px, not giant pill cards"],
  [/\.drawerCircle\{width:44px;height:44px\}/, "drawer footer circles 44px"],
  [/\.brandAvatarClip,\.drawerMascot,\.profileAvatarClip\{border-radius:0;overflow:visible;background:none;border:0\}/, "mascot never in a circle: no crop ring or disc"],
  [/\.avatarChoice img\{border-radius:0;object-fit:contain\}/, "mascot picker freeform"],
  [/const BRAND_LOGOS = \{/, "connector brand logos embedded inline"],
  [/function connectorLogoEl\(entry\)/, "connector rows render brand logo"],
  [/row\.append\(connectorLogoEl\(entry\), main, pill\)/, "catalog row uses brand logo not generic icon"],
  [/const BRAND_MONOGRAMS = \{\"openai_compatible\": \"AI\"\}/, "honest monogram fallbacks only"],
  // Live status under the header name while working.
  [/id="brandStatus" hidden/, "header live status line"],
  [/function syncLiveStatus\(\)/, "live status sync"],
  [/streamOut \? "Writing" : workingVerb\(\)/, "live verb from real working state"],
  [/body\.isBusy \.brandAvatarClip img/, "header mascot animates while busy"],
  // Connectors hub: OAuth-only. The server filters the catalog to
  // OAuth-ready connectors plus already-connected accounts (legacy
  // included); connecting is one tap, nothing to paste, and a
  // Connect/Reconnect button appears only when oauth.ready.
  [/apiJson\("\/v1\/connectors"\)/, "connectors catalog endpoint"],
  [/\/v1\/connectors\/" \+ encodeURIComponent\(entry\.id\) \+ "\/test"/, "connector test endpoint"],
  [/method: "DELETE" \}\)/, "connector disconnect endpoint"],
  [/full connectors catalog isn't available on this server yet/, "honest fallback when catalog absent"],
  [/No connectors are available yet on this server\./, "honest empty catalog state"],
  [/Search connectors/, "connectors hub search"],
  [/raw\.stale === true \|\| raw\.needsReconnect === true/, "stale/needsReconnect parsed from catalog"],
  [/const oauthReady = !!\(entry\.oauth && entry\.oauth\.ready && !entry\.oauth\.deviceOnly\)/, "oauth.ready gates the connect action"],
  [/entry\.oauth\.deviceOnly/, "github deviceOnly routes to device sign-in, not oauth/start"],
  [/connectorOAuthConnect\(entry, ctx, "Connect"\)/, "available entry: one-tap OAuth Connect"],
  [/connectorOAuthConnect\(entry, ctx, "Reconnect"\)/, "stale entry: one-tap OAuth Reconnect"],
  [/Previously connected account/, "legacy connected account labelled honestly"],
  [/entry\.stale \? "Reconnect"/, "stale pill says Reconnect"],
  [/"btnPrimary oauthConnectBtn"/, "oauth Connect is the big primary button"],
  [/btn\.append\(connectorLogoEl\(entry\), el\("span", "", verb \+ " " \+ entry\.name\)\)/, "Connect/Reconnect button carries logo + label"],
  [/encodeURIComponent\(entry\.id\) \+ "\/oauth\/start"/, "oauth start endpoint"],
  [/entry\.oauth\.needsShop/, "shop-domain field for needsShop flows (part of OAuth)"],
  [/window\.open\("about:blank", "_blank"\)/, "authorize opens in a popup (blocker-safe)"],
  [/function watchConnectorOAuth\(entry, popup, ctx\)/, "popup completion is watched"],
  [/!\(entry\.stale && now\.stale\)/, "reconnect completes when stale clears"],
  [/addEventListener\("visibilitychange", onVisible\)/, "catalog refetch on visibility return"],
  [/reload\(true\)/, "focus/visibility refetch only re-renders on change"],
  [/Sign-in for " \+ entry\.name \+ " isn't available on this server yet\./, "unavailable sign-in stated plainly, no fake path"],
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
  [/\.brandAvatarClip\{visibility:hidden\}/, "header mascot never hides (orphan dot defect)"],
  [/data-tab="code"|modeToggle|codeView|codeMode|bludSetMode|data-mode-btn/, "no Code tab/mode anywhere (computer lives behind chat)"],
  [/bludCode|decorateCodeBlock|blud:open-code|blud:show-diff|id="artCode"|id="diffWrap"/, "no IDE hooks, diff overlay or Open-in-Code affordance"],
  [/Searching sources|Synthesizing/, "no theatrical research phases"],
  [/Popular topics/, "no fake popularity claim"],
  [/id="voiceBtn"/, "no permanently hidden voice button"],
  [/Forecast near me/, "weather starter does not claim location it does not have"],
  // OAuth-only connectors: no token/API-key paste UI anywhere.
  [/ghToken|ghPat/, "no GitHub PAT paste in Settings"],
  [/connectorAdvancedToken|connectorCredentialForm|connectorOperatorSetup/, "no token-paste or operator-setup connector UI"],
  [/Advanced: connect with a token/, "no advanced token section"],
  [/connect with a token below|Use a token instead|Paste a token/, "no token-paste hints"],
  [/credentialFields|setupSteps|tokenPaste/, "no credential-field/setup-step rendering"],
  [/\/connections\/github\/token/, "no GitHub token endpoint call"],
  [/connectorKeyForm|advancedToken|operatorSetup/, "no dead paste-form CSS/classes"],
]) {
  if (pattern.test(html)) { console.error(`console navigation invariant broken: ${label}`); process.exit(1); }
}
// Drawer order: tabs before chats before projects.
if (!(html.indexOf('data-tab="chat"') < html.indexOf('id="drawerList"') &&
      html.indexOf('id="drawerList"') < html.indexOf('id="dProjects"'))) {
  console.error("console layout invariant broken: drawer must order tabs, chats, projects");
  process.exit(1);
}


// The one-tap OAuth button is constructed in exactly one place and
// called only from the two oauth.ready branches above (Connect for
// available, Reconnect for stale) — no fake button can appear for a
// platform the server cannot sign in to.
if ((html.match(/connectorOAuthConnect\(/g) || []).length !== 3) {
  console.error("console invariant broken: oauth Connect/Reconnect must have two guarded call sites");
  process.exit(1);
}

// Every connector catalog entry has a brand logo or named monogram.
{
  const core = readFileSync(join(root, "packages", "core", "src", "tools", "connectors.ts"), "utf8");
  const catalogIds = [...core.matchAll(/^\s+"?id"?:\s*"([a-z_]+)",/gm)].map((m) => m[1]);
  const logoBlock = html.slice(html.indexOf("const BRAND_LOGOS ="), html.indexOf("const BRAND_MONOGRAMS ="));
  const monoBlock = html.slice(html.indexOf("const BRAND_MONOGRAMS ="), html.indexOf("function connectorLogoEl"));
  const missing = catalogIds.filter((id) => !logoBlock.includes(`"${id}":`) && !monoBlock.includes(`"${id}":`));
  if (catalogIds.length === 0 || missing.length) {
    console.error(`console invariant broken: connector logos missing for ${missing.join(",")} (catalog ${catalogIds.length})`);
    process.exit(1);
  }
  const mobileLogo = readFileSync(join(root, "apps", "blud-mobile", "src", "components", "ConnectorLogo.tsx"), "utf8");
  const mobileMissing = catalogIds.filter((id) => !mobileLogo.includes(`"${id}":`));
  if (mobileMissing.length) {
    console.error(`console invariant broken: mobile connector logos missing for ${mobileMissing.join(",")}`);
    process.exit(1);
  }
  if (/\.brandAvatarClip\{[^}]*border-radius:999px[^}]*\}\s*$/.test(html) && !html.includes(".brandAvatarClip,.drawerMascot,.profileAvatarClip{border-radius:0")) {
    console.error("console invariant broken: circular mascot container returned");
    process.exit(1);
  }
}

// Settings is a grouped-card list (icon + label + chevron rows) with
// subpages inside the sheet. Every row is real and wired: subpage
// rows show the moved section blocks, Connectors/Browser
// hand off to the surfaces that own them, Reminders is a real
// subpage over /v1/jobs, Log out is the signOutBtn
// row itself. No Wallet or App lock rows — blud has neither.
for (const [pattern, label] of [
  [/\.setGroup\{background:var\(--raised\);border:1px solid var\(--hairline\);border-radius:20px/, "settings groups are raised 20px-radius cards"],
  [/\.setRow\{display:flex;align-items:center;gap:12px;width:100%;min-height:52px/, "settings rows are 52px"],
  [/\.setRow\+\.setRow::before\{content:"";position:absolute;top:0;left:58px;right:0;height:1px;background:var\(--hairline\)\}/, "row separators are hairlines inset past the icon well"],
  [/\.setIcon\{width:32px;height:32px/, "row icon well is 32px"],
  [/\.setIcon \.ic\{width:20px;height:20px\}/, "row icon is 20px"],
  [/\.setChev\{color:var\(--muted\)/, "row chevron is muted"],
  [/id="i-chevron"/, "chevron symbol shipped"],
  [/#settingsClose,#settingsPageBack\{width:36px;height:36px;flex:none;background:var\(--raised\);color:var\(--on\);border:1px solid var\(--border\)/, "settings close/back are contrast discs"],
  [/class="setVersion">blud v<span id="sVersion">/, "version footer carries the dynamic sVersion"],
  [/\.setVersion\{text-align:center;color:var\(--muted\)/, "version footer muted and centered"],
  [/\.setRowDanger\{color:var\(--danger\)\}/, "log out row is red"],
  [/id="signOutBtn" class="setRow setRowDanger"[^>]*data-settings-page="logout"/, "log out row is the signOutBtn itself"],
  [/\$\("signOutBtn"\)\.onclick = async/, "log out keeps the existing sign-out flow"],
  [/if \(row\.id === "signOutBtn"\) continue;/, "row wiring never overwrites the sign-out handler"],
  [/page === "connectors"\) openConnectorsPanel\(\)/, "Connectors row opens the connectors hub"],
  [/page === "browser"\) openProfileSheet\("browser"\)/, "Browser row opens the profile Browser tab"],
  [/data-settings-view="reminders"/, "Reminders is a real settings subpage (not the goals panel)"],
  [/reminders: "Reminders"/, "Reminders subpage title"],
  [/if \(settingsPage === "reminders"\) loadSettingsReminders\(\);/, "Reminders subpage loads on open"],
  [/apiJson\("\/v1\/jobs"\)/, "Reminders lists scheduled jobs from /v1/jobs"],
  [/apiJson\("\/v1\/jobs\/" \+ encodeURIComponent\(String\(job\.id\)\), \{ method: "DELETE" \}\)/, "Reminders cancel deletes the job"],
  [/else showSettingsPage\(page\)/, "subpage rows show their subpage"],
  [/apiJson\("\/v1\/channels"\)/, "Messaging channels reads the real channels endpoint"],
  [/channel\.configured === false \? "Not set up"/, "channels status is honest about unconfigured adapters"],
  [/github\.com\/vectolith\/blud\/issues/, "Report an issue links the real GitHub issues"],
  [/href="\/privacy\.html">Privacy policy/, "Legal info links the privacy policy"],
  [/href="\/terms\.html">Terms of use/, "Legal info links the terms"],
  [/open source under the MIT License/, "Legal info states the MIT license"],
  [/if \(settingsPage\) showSettingsPage\(null\); else closeSettings\(\);/, "Escape/back returns home before closing settings"],
]) {
  if (!pattern.test(html)) { console.error(`console settings invariant missing: ${label}`); process.exit(1); }
}
{
  const settingsRegion = html.slice(html.indexOf('id="view-settings"'), html.indexOf('id="profileWrap"'));
  const rows = [...settingsRegion.matchAll(/data-settings-page="([a-z-]+)"/g)].map((m) => m[1]);
  const expectedRows = ["account", "devices", "credentials", "connectors", "permissions",
    "channels", "notifications", "appearance", "browser", "voice", "reminders",
    "data", "report", "help", "legal", "owner", "logout"];
  if (JSON.stringify(rows) !== JSON.stringify(expectedRows)) {
    console.error(`console settings invariant broken: home rows are ${rows.join(",")}`);
    process.exit(1);
  }
  if (/wallet|app lock/i.test(settingsRegion)) {
    console.error("console settings invariant broken: no Wallet/App lock rows (not real in blud)");
    process.exit(1);
  }
  // Every subpage row has exactly one matching view, and every view
  // is reachable from a row; external rows have no dead view.
  const views = [...settingsRegion.matchAll(/data-settings-view="([a-z-]+)"/g)].map((m) => m[1]);
  const external = new Set(["connectors", "browser", "logout"]);
  const subpages = expectedRows.filter((r) => !external.has(r));
  if (JSON.stringify(views) !== JSON.stringify(subpages)) {
    console.error(`console settings invariant broken: subpage views are ${views.join(",")}`);
    process.exit(1);
  }
  // Moved section blocks keep their ids exactly once in the sheet.
  for (const id of ["acctEmail", "shareChats", "changePwBtn", "acctSessions", "revokeOthersBtn",
    "exportBtn", "deleteAcctBtn", "assistantName", "mascotSeg", "proactivitySeg", "cautionSeg",
    "morningBriefing", "savePersonalBtn", "settingsMemoryBtn", "pushBtn", "usageBox", "themeSeg",
    "shortcutsBtn", "sVersion", "sOrigin", "ghStatus", "ghConnectBtn",
    "ghDisconnectBtn", "signOutBtn", "settingsClose"]) {
    const count = (settingsRegion.match(new RegExp(`id="${id}"`, "g")) || []).length;
    if (count !== 1) {
      console.error(`console settings invariant broken: #${id} appears ${count} times in settings`);
      process.exit(1);
    }
  }
}

// Bottom dock geometry: #bottomDock is the last flex item of #view
// (a column), holding composerWrap then tabBar as one stack docked
// at the screen bottom in home and chat. It must never sit in #body
// (a row), where stretch stole width/height from the chat column.
// Arithmetic at phone widths: composer->tab gap is composerWrap
// padding-bottom 8px + tabBar padding 0 = 8px (<=12), disclaimer
// hidden, dock bottom offset 8px + safe-area; keyboard open hides
// tab+disclaimer and docks the composer 6px above the keyboard.
{
  const viewOpen = html.indexOf('<div id="view"');
  const dockAt = html.indexOf('<div id="bottomDock">');
  const composerAt = html.indexOf('<div id="composerWrap">');
  const tabBarAt = html.indexOf('<nav id="tabBar"');
  const settingsAt = html.indexOf('id="view-settings"');
  if (!(viewOpen < dockAt && dockAt < composerAt && composerAt < tabBarAt && tabBarAt < settingsAt)) {
    console.error("console shell invariant broken: #bottomDock must wrap composer then tab bar inside #view");
    process.exit(1);
  }
  if (/margin-bottom:auto/.test(html)) {
    console.error("console shell invariant broken: margin-bottom:auto re-centers the composer and reopens the dock gap");
    process.exit(1);
  }
  for (const [pattern, label] of [
    [/#bottomDock\{flex:none;width:100%;display:flex;flex-direction:column;align-items:center;padding:0 0 calc\(8px \+ var\(--safe-bottom\)\)\}/, "dock bottom offset 8px + safe-area"],
    [/#bottomDock #tabBar\{padding:0\}/, "tab pill flush in dock (no extra gap)"],
    [/@media\(max-width:899px\)\{\s*#bottomDock #composerWrap\{padding-bottom:8px\}\s*#composerHint\{display:none\}/, "phone dock: 8px composer-to-tab gap, disclaimer hidden"],
    [/html\.kbOpen #bottomDock,body\.qFocus #bottomDock\{padding-bottom:6px\}/, "keyboard: composer docks 6px above keyboard"],
    [/html\.kbOpen #bottomDock #composerWrap,body\.qFocus #bottomDock #composerWrap\{padding-bottom:0\}/, "keyboard: no composer bottom padding dead space"],
    [/#tabBar\{flex:none;align-self:stretch;width:100%;max-width:100%;height:auto;max-height:64px\}/, "tab bar slim, never full-height"],
    [/\.tabBarPill\{flex:none;width:min\(340px,calc\(100vw - 24px\)\);height:52px;max-height:52px\}/, "tab pill full-width locked inside viewport"],
    [/html\.kbOpen body\.homeMode #composerWrap\{margin-bottom:0/, "keyboard: composer docks above keyboard, no dead gap"],
    [/html\.kbOpen #tabBar\{display:none\}/, "keyboard: tab pill hidden while typing"],
    [/\.topic\{min-height:32px/, "topic chips compact 32px"],
    [/\.browserCard\{[^}]*border-radius:18px/, "browser work card in chat"],
    [/api\("\/v1\/browser\/preview"\)/, "browser card uses real preview endpoint"],
    [/open\.textContent = "Open browser"/, "browser card Open browser button"],
    [/liveTools\.some\(\(t\) => t\.name && t\.name\.startsWith\("browser_"\)\)[\s\S]{0,300}browserCardEl/, "browser card renders during stream even with text"],
    [/turn\.browser =|browser: res\.browser/, "browser result card persists with reply"],
    [/pendingBrowser/, "browser card reconstructed from history on reload"],
    [/browserCardFallback/, "browser card honest fallback, never blank img"],
    [/session\.browserFrames/, "persisted browser frame merged on reload"],
    [/Preview unavailable/, "browser overlay honest fallback, never blank white"],
    [/id="githubSignIn"[^>]*aria-label="Continue with GitHub"/, "Continue with GitHub button"],
    [/startOAuth\("github"\)/, "GitHub sign-in via Supabase provider"],
    [/hashParams\.has\("access_token"\)/, "implicit hash session consumed"],
    [/#view\{flex:1 1 auto;min-width:0;width:auto;max-width:100%\}/, "chat view takes full remaining width"],
    [/#log,#empty\{width:100%;max-width:min\(740px,100%\)\}/, "chat column full width, max 740 centered"],
    [/#composerWrap\{width:100%;max-width:min\(740px,100%\)\}/, "composer wrap full width, max 740"],
    [/#q::placeholder\{white-space:nowrap/, "composer placeholder never wraps"]
  ]) {
    if (!pattern.test(html)) {
      console.error(`console shell invariant missing: ${label}`);
      process.exit(1);
    }
  }
}

// Public surface: strangers landing on the sign-in page learn what
// blud is and that it is free, social previews carry real meta, a
// sleeping free server shows an honest waking state (never a login
// flash), and the terms page ships linked from sign-in + Settings
// and cached by the service worker like privacy.
for (const [pattern, label] of [
  [/<title>blud — your personal AI assistant<\/title>/, "descriptive page title"],
  [/property="og:description" content="Chat, search the web, set reminders and more\. Free to use; create an account in seconds\."/, "og:description"],
  [/property="og:type" content="website"/, "og:type website"],
  [/property="og:url" content="https:\/\/blud\.up\.railway\.app\/"/, "og:url canonical"],
  [/name="twitter:title" content="blud — your personal AI assistant"/, "twitter:title"],
  [/name="twitter:description" content="Chat, search the web, set reminders and more\. Free to use; create an account in seconds\."/, "twitter:description"],
  [/Your personal AI assistant — one that does things, not just answers\. Free to use; create an account in seconds\./, "sign-in lede says what blud is + free"],
  [/class="landGrid"/, "landing feature cards for logged-out visitors"],
  [/class="landNav"/, "landing nav pill"],
  [/data-land-start/, "landing composer/chips go to sign-in"],
  [/id="authPanel" hidden/, "auth hidden until CTA click"],
  [/data-land-start>Start now<\/button>/, "nav Start now reveals auth"],
  [/data-land-start>Chat with blud<\/button>/, "hero Chat with blud reveals auth"],
  [/window\.revealAuth/, "CTA revealAuth wiring"],
  [/16 connectors, connect once/, "landing connectors card"],
  [/@media\(max-width:640px\)\{\.landGrid,\.landSteps\{grid-template-columns:minmax\(0,1fr\)\}/, "landing single column on phone, no overflow"],
  [/fair-use daily quotas, equal for everyone/, "landing honest free limits"],
  [/By creating an account you agree to the/, "assent text at account creation"],
  [/<link rel="canonical" href="https:\/\/blud\.up\.railway\.app\/">/, "canonical link"],
  [/application\/ld\+json/, "JSON-LD structured data"],
  [/<noscript>/, "noscript landing for crawlers/no-JS"],
  [/href="\/about">About blud<\/a>/, "sign-in links about page"],
  [/Free to use; a 6-digit code will confirm your email\./, "register lede keeps free + code note"],
  [/href="\/terms">Terms<\/a> and <a href="\/privacy">Privacy policy<\/a>/, "sign-in legal line links privacy + terms"],
  [/id="bootMsg" hidden>Waking blud up — the free server can take a moment to start…/, "boot waking message"],
  [/function armBootWake\(\)/, "boot wake timer armed at bootstrap"],
  [/bootWakeTimer = setTimeout\(showBootWake, 2500\)/, "waking copy after a short grace period"],
  [/clearTimeout\(bootWakeTimer\); bootWakeTimer = null;/, "boot wake timer cleared on first show"],
  [/blud's server is taking a while to wake up/, "honest sign-in note after wake retries"],
]) {
  if (!pattern.test(html)) { console.error(`console public-surface invariant missing: ${label}`); process.exit(1); }
}
{
  const terms = readFileSync(join(root, "console", "terms.html"), "utf8");
  for (const [pattern, label] of [
    [/<title>blud terms<\/title>/, "terms title"],
    [/Free, with shared limits/, "terms: free/shared limits"],
    [/fair-use quotas/, "terms: fair-use quotas"],
    [/AI output can be wrong/, "terms: AI output disclaimer"],
    [/Acceptable use/, "terms: acceptable use"],
    [/through that service(?:'s|&#x27;s) own sign-in \(OAuth\)/, "terms: connectors are OAuth"],
    [/disconnect a service at any time/, "terms: disconnect anytime"],
    [/may sleep when nobody is using it/, "terms: free server may sleep"],
    [/no warranty of any kind/, "terms: no warranty"],
    [/href="\/privacy"/, "terms links privacy (export/deletion)"],
    [/github\.com\/vectolith\/blud\/issues/, "terms contact via GitHub repo"],
    [/prefers-color-scheme: light/, "terms matches privacy dark/light style"],
  ]) {
    if (!pattern.test(terms)) { console.error(`console terms invariant missing: ${label}`); process.exit(1); }
  }
  const swText = readFileSync(join(root, "console", "sw.js"), "utf8");
  if (!swText.includes('"/terms.html",') ||
      !swText.includes('"/index.html", "/privacy.html", "/terms.html"')) {
    console.error("console invariant broken: sw.js must cache /terms.html in SHELL and NAV_PATHS");
    process.exit(1);
  }
}

// UI audit guards: bubble cascade, one mascot per state, contrast,
// mascot shell assets, privacy connectors section.
// Cascade-aware: after the bubble rules (.u blue / .b gray), no later
// rule whose selector list mentions .u or .b may set background —
// that is how the glass layer once repainted user bubbles glass.
{
  for (const cls of ["u", "b"]) {
    const bubbleAt = html.indexOf(`.${cls}{background:var(--bubble-${cls})`);
    if (bubbleAt < 0) {
      console.error(`console invariant broken: .${cls} bubble rule missing`);
      process.exit(1);
    }
    const after = html.slice(bubbleAt).replace(/\/\*[\s\S]*?\*\//g, ""); // comments are not rules
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    let first = true;
    for (const m of after.matchAll(ruleRe)) {
      if (first) { first = false; continue; } // the bubble rule itself
      const selector = m[1];
      if (selector.includes("</style>")) break;
      // Only when .u/.b is the subject (last compound) of a selector
      // in the list — descendant rules like ".b .md code" are fine.
      const mentions = selector.split(",").some((part) => {
        const subject = part.trim().split(/[\s>+~]+/).pop() || "";
        return new RegExp(`\\.${cls}(?![\\w-])`).test(subject);
      });
      if (mentions && /background\s*:/.test(m[2])) {
        console.error(`console invariant broken: later .${cls} background override after bubble rule: ${selector.trim().slice(0, 120)}`);
        process.exit(1);
      }
    }
  }
  for (const [pattern, label] of [
    [/#drawer\{background:var\(--drawer-bg\);-webkit-backdrop-filter:none;backdrop-filter:none\}/, "drawer solid, no text bleed-through"],
    [/\.panelCard,\.profileCard,#confirmCard,#ctxMenu,\.toast\{background:var\(--surface\);-webkit-backdrop-filter:none;backdrop-filter:none\}/, "dialogs solid, no text bleed-through"],
    [/@media\(max-width:899px\)\{\.drawerMascot\{display:none\}\}/, "no duplicate drawer mascot on mobile (header pill present)"],
    [/@media\(min-width:900px\)\{\.drawerMascot\{display:block\}\}/, "desktop sidebar keeps the one mascot"],
    [/\.brandAvatarClip,\.profileAvatarClip\{animation:none;box-shadow:none\}/, "no square halo behind freeform mascot"],
    [/\.approvalBadge\{position:static;flex:none\}/, "approvals badge inline, never overlaps mascot/pill"],
    [/class="brandNameRow"><span id="brandNameText">blud<\/span><span id="approvalBadge"/, "badge sits in name row"],
    [/connected: entries\.filter\(\(e\) => e\.status === "connected" && !e\.stale\)\.length/, "summary counts healthy connections only"],
    [/res\.body\.stale === true \|\| res\.body\.needsReconnect === true\)\) reload\(\)/, "failed Test reloads catalog, pill flips to Reconnect"],
    [/body\.homeMode \.drawerMascot,body\.workingMascot \.drawerMascot\{display:none\}/, "sidebar mascot hides for home/working"],
    [/body\.drawerOpen #homeMascot,body\.drawerOpen \.working\{visibility:hidden\}/, "drawer mascot replaces home/working behind scrim"],
    [/classList\.toggle\("workingMascot", streamText === ""\)/, "workingMascot tracks the blinking indicator exactly"],
    [/\.newChatBtn\{[^}]*background:var\(--accent\);color:var\(--accentContrast\)/, "newChatBtn uses accentContrast (no white on light accent)"],
    [/\.modeChip\[aria-pressed="true"\]\{background:var\(--accent\);color:var\(--accentContrast\)/, "pressed mode chip uses accentContrast"],
  ]) {
    if (!pattern.test(html)) { console.error(`console audit invariant missing: ${label}`); process.exit(1); }
  }
  if (/background:var\(--grad\);color:#fff/.test(html)) {
    console.error("console invariant broken: white text on --grad/accent (contrast)");
    process.exit(1);
  }
  const swText2 = readFileSync(join(root, "console", "sw.js"), "utf8");
  for (const asset of ["/mascot.png", "/mascot-blob.png",
    ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => `/mascot-blink/frame-${i}.png`)]) {
    if (!swText2.includes(`"${asset}",`)) {
      console.error(`console invariant broken: sw.js SHELL missing ${asset}`);
      process.exit(1);
    }
  }
  if (!html.includes("mascot repair: never broken") || !html.includes("this.src='/icon-512.png'")) {
    console.error("console invariant broken: mascot fallback/contrast repair missing"); process.exit(1);
  }
  if (!swText2.includes("Stale-while-revalidate: a bad cached mascot")) {
    console.error("console invariant broken: sw mascot self-heal missing"); process.exit(1);
  }
  const privacy = readFileSync(join(root, "console", "privacy.html"), "utf8");
  for (const [pattern, label] of [
    [/<meta name="description" content="[^"]*connectors[^"]*">/, "privacy description meta"],
    [/<a href="\/">← Back to blud<\/a>/, "privacy back link to /"],
    [/<h2>Connectors<\/h2>/, "privacy Connectors section"],
    [/connect by OAuth sign-in only/, "privacy connectors OAuth only"],
    [/stored encrypted server-side/, "privacy connectors encrypted server-side"],
    [/excluded from data exports, and deleted when you disconnect/, "privacy connectors excluded from export, disconnect deletes"],
    [/every other connector connection/, "privacy deletion list includes connectors"],
  ]) {
    if (!pattern.test(privacy)) { console.error(`console privacy invariant missing: ${label}`); process.exit(1); }
  }
}

{
  const about = readFileSync(join(root, "console", "about.html"), "utf8");
  const robots = readFileSync(join(root, "console", "robots.txt"), "utf8");
  const sitemap = readFileSync(join(root, "console", "sitemap.xml"), "utf8");
  const notFound = readFileSync(join(root, "console", "404.html"), "utf8");
  for (const [ok, label] of [
    [about.includes("Meet blud") && about.includes('href="/"'), "about page pitches + CTA"],
    [about.includes("fair-use daily quotas"), "about honest limits"],
    [robots.includes("Sitemap: https://blud.up.railway.app/sitemap.xml"), "robots sitemap line"],
    [sitemap.includes("/about") && sitemap.includes("/terms") && sitemap.includes("/privacy"), "sitemap public pages"],
    [notFound.includes("noindex") && notFound.includes('href="/"'), "branded 404 with way back"],
  ]) { if (!ok) { console.error(`console public-page invariant missing: ${label}`); process.exit(1); } }
}

// Icon system invariants: blud's original blob-geometry set. Every sprite
// symbol must be used, every referenced icon must be defined, decorative
// glyphs stay aria-hidden, no emoji/glyph icons in UI chrome, and the
// mobile Icon component must carry identical path data for shared names.
{
  const sprite = html.match(/<defs>([\s\S]*?)<\/defs>/);
  if (!sprite) { console.error("icon sprite <defs> missing"); process.exit(1); }
  const symbols = new Map();
  for (const m of sprite[1].matchAll(/<symbol id="i-([A-Za-z]+)"[^>]*>([\s\S]*?)<\/symbol>/g)) {
    const paths = [...m[2].matchAll(/<path([^>]*)\bd="([^"]+)"/g)].map((p) =>
      (p[1].includes('fill="currentColor"') ? "!" : "") + p[2]);
    symbols.set(m[1], paths);
  }
  const rest = html.replace(sprite[0], "");
  const used = new Set();
  for (const m of rest.matchAll(/#i-([A-Za-z]+)/g)) used.add(m[1]);
  for (const name of symbols.keys()) {
    if (new RegExp(`["']${name}["']`).test(rest)) used.add(name);
  }
  for (const name of used) {
    if (!symbols.has(name)) { console.error(`icon referenced but not defined: ${name}`); process.exit(1); }
  }
  for (const name of symbols.keys()) {
    if (!used.has(name)) { console.error(`icon defined but never used: ${name}`); process.exit(1); }
  }
  for (const m of html.matchAll(/<svg class="ic[^"]*"[^>]*>/g)) {
    if (!m[0].includes('aria-hidden="true"')) {
      console.error(`decorative icon svg missing aria-hidden: ${m[0]}`); process.exit(1);
    }
  }
  if (/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}▾▸☑☐]/u.test(html)) {
    console.error("emoji/glyph icon found in console UI chrome"); process.exit(1);
  }
  if (!/\.ic \{[^}]*stroke-width: 2\.05/.test(html)) {
    console.error("icon stroke weight invariant missing (.ic 2.05)"); process.exit(1);
  }
  const mobileIcon = readFileSync(
    join(root, "apps", "blud-mobile", "src", "components", "Icon.tsx"), "utf8");
  for (const m of mobileIcon.matchAll(/^  ([A-Za-z]+): \[([^\]]*)\],$/gm)) {
    const paths = [...m[2].matchAll(/"([^"]+)"/g)].map((p) => p[1]);
    const web = symbols.get(m[1]);
    if (web && JSON.stringify(web) !== JSON.stringify(paths)) {
      console.error(`icon path data differs between console and mobile: ${m[1]}`); process.exit(1);
    }
  }
  if (!/size <= 16 \? 2\.3/.test(mobileIcon)) {
    console.error("mobile icon optical sizing invariant missing"); process.exit(1);
  }
  console.log(`icon system ok (${symbols.size} console glyphs, all used, mobile parity)`);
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
  if (/rel="canonical"/.test(match[0])) continue; // metadata, not a loaded subresource
  const url = match[1];
  if (url.startsWith("/") || url.startsWith("#") || url.startsWith("data:") || url.startsWith("blob:")) continue;
  console.error(`console loads a subresource the CSP would block: ${url}`);
  process.exit(1);
}
console.log("console CSP compatibility ok");

// Mobile Turnstile widget page + PWA manifest assets: the hosted
// widget page must parse and stay config-driven (honestly off when
// the server says so), and every manifest icon/screenshot must be a
// real file on disk with the declared size class.
{
  const widget = readFileSync(join(root, "console", "turnstile.html"), "utf8");
  for (const m of widget.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    try { new Script(m[1], { filename: "console/turnstile.html" }); }
    catch (error) { console.error(`turnstile.html script does not parse: ${error.message}`); process.exit(1); }
  }
  for (const needle of ["/v1/auth/config", "blud-turnstile", "ReactNativeWebView"]) {
    if (!widget.includes(needle)) { console.error(`turnstile.html missing ${needle}`); process.exit(1); }
  }
  const manifest = JSON.parse(readFileSync(join(root, "console", "manifest.json"), "utf8"));
  const shots = manifest.screenshots ?? [];
  const forms = new Set(shots.map((s) => s.form_factor));
  if (!forms.has("narrow") || !forms.has("wide")) {
    console.error("manifest screenshots must cover narrow and wide form factors"); process.exit(1);
  }
  for (const entry of [...(manifest.icons ?? []), ...shots]) {
    const file = join(root, "console", entry.src.replace(/^\//, ""));
    let head;
    try { head = readFileSync(file); }
    catch {
      // Pushed as base64 text, decoded in the Docker build.
      try { head = Buffer.from(readFileSync(file + ".b64", "utf8").replace(/\s+/g, ""), "base64"); }
      catch { console.error(`manifest asset missing: ${entry.src}`); process.exit(1); }
    }
    if (head.length < 1024 || head.subarray(1, 4).toString() !== "PNG") {
      console.error(`manifest asset is not a real PNG: ${entry.src}`); process.exit(1);
    }
    const [w, h] = entry.sizes.split("x").map(Number);
    if (head.readUInt32BE(16) !== w || head.readUInt32BE(20) !== h) {
      console.error(`manifest asset size mismatch: ${entry.src} declared ${entry.sizes}`); process.exit(1);
    }
  }
  if (!(manifest.icons ?? []).some((i) => i.purpose === "maskable" && i.src.includes("maskable"))) {
    console.error("manifest needs padded maskable icons"); process.exit(1);
  }
  console.log(`turnstile widget + manifest assets ok (${shots.length} screenshots)`);
}
