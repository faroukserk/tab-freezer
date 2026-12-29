# CHANGELOG — Tab Suspender 2.0.14.0 baseline → Tab Freezer 2.8.0

This file records every user-facing removal, every changed default, and every permission change made by the lean rebuild so any decision can be reversed from git history.

- **Baseline:** Tab Suspender `2.0.14.0`, imported from the Chrome Web Store CRX at commit `4fee8f3` (`phase 1: audit baseline Tab Suspender 2.0.14.0`).
- **Phase 3:** commit `1b96654` (`phase 3: debloat popup, options, and context menus`).
- **Phase 4:** commit `2c11285` (`phase 4: optimize suspension and remove background overhead`).
- **Phase 5:** commit `d31914a` (`phase 5: verify optimized extension and document results`) tightens unsaved-form detection so standalone app controls do not block suspension.
- **Layout:** the loadable extension now lives in `extension/`; documentation remains at the repository root. Load unpacked from `.../tab suspender/extension`.
- **Reversal:** `git revert <commit>` restores the prior state; the original unpacked source is also recoverable from the CRX at the repository root.

---

## Version 2.8.0 — on-page overlay layer, active-tab site/group suspend, and live Firefox fixes

| Area | 2.7.1 | 2.8.0 | Reason |
|---|---|---|---|
| Firefox API namespace | Used `chrome.*` directly in background, popup, options, and shared helpers | Added `var chrome = globalThis.browser \|\| globalThis.chrome;` alias in `shared.js`, `background.js`, `popup.js`, and `options.js`; guarded optional `runtime.onStartup` / `runtime.onSuspend`; `openShortcuts` opens `about:addons` in Firefox | **Root cause of “doesn’t suspend or pause any website” on Firefox:** real Firefox 162 has no `chrome` namespace in extension pages, so background and popup threw `ReferenceError: chrome is not defined` immediately. Chromium behavior is unchanged. |
| Firefox discard verification | Trusted `returned.discarded === true` from `tabs.discard()` | New `discardTabAndVerify()` re-checks the live tab when the returned tab lacks the flag; a discard that Firefox actually performed is now counted as suspended instead of `unavailable` | Firefox can resolve `tabs.discard()` before the returned Tab reports `discarded: true`. |
| Suspend this site / group / selected | Skipped the active tab; a site with only its current tab open suspended **0 tabs** (`skipped: 1 active`) | Now includes the active tab by first switching to a non-target tab (prefers normal web pages, non-pinned, nearest); applies to popup, context menu, and picker selection. If no replacement tab exists, the result explains why | Matches what users expect from “Suspend this site/group”; fixes the single-tab case that looked like the extension was doing nothing. |
| On-page overlay layer | None (only popup banner + toolbar badge) | Shadow-DOM overlay injected on demand via `chrome.scripting.executeScript`: immediate `SITE SUSPENDED` / `GROUP SUSPENDED` / `TABS SUSPENDED` summaries, `SITE PAUSED` / `CUSTOM TIMER` / `DEFAULT TIMER` confirmations, restored-tab `This website was suspended` notice (with scope/group name/timeout), and `NOTHING FROZEN` explainer for only-active-tab or fully protected cases. Auto-hides (~7.5 s), close button, `Esc`, reduced-motion support, no pointer blocking outside the card | Gives unmistakable visual proof on top of the page that a website or group was suspended/paused; no persistent content script or network requests. |
| Suspension receipts | None | `chrome.storage.session` receipts keyed by old and post-discard tab IDs, pruned after 15 min and capped at 80; used to show the restored-tab overlay exactly once | Restored tabs reload natively, so the overlay needs to remember why the tab was frozen. |
| Popup wording | “inactive tabs” for site suspend | Site/group buttons and tooltips now state that the current tab is included (switches away first); banner adds “switched to another tab first”; active-only failures suggest opening another tab | Clear expectations and feedback. |
| Version | 2.7.1 | **2.8.0** | Feature + cross-browser bugfix release; no new permissions and still zero network requests. |

Verification (all headless/background-only):
- **Real Firefox 162 live test** (`firefox-live-test.js`, 8/8): unsigned temporary add-on install, real `moz-extension://` popup loads status/controls, **Suspend this site** freezes active + inactive site tabs and switches away first, overlay `SITE SUSPENDED / Website suspended` appears on the replacement page, reopened tab shows `This website was suspended`, and Never-suspend toggle shows `SITE PAUSED`. Tested via extracted Firefox 162 + geckodriver in the workspace (no installation).
- **Edge 159 suites:** popup clarity 22/22, usability 22/22, rebrand 6/6, site rules, site suspend, other-sites, protection, YouTube fix 8/8, overlay suite **12/12**, real YouTube overlay **4/4**.
- Built 2.8.0 CRX/XPI/ZIP verified (Chromium/Edge zips in headless Edge, Firefox `web-ext lint` 0/0/0 + VM smoke).

---

## Version 2.7.1 — YouTube and search-page suspension fix

| Area | 2.7.0 | 2.7.1 | Reason |
|---|---|---|---|
| Unsaved-form guard | Flagged any visible named `input`/`textarea` whose `value !== defaultValue` | Also skips **values restored from the current URL query** and **search-navigation fields** (role=search, search endpoints/actions, search-named fields such as YouTube's `search_query`, plus `type="search"`) | YouTube search-result pages populate `<input name="search_query">` from `?search_query=...` on load while `defaultValue` stays empty, so 2.7.0 reported a false `form` skip and never suspended those tabs (manually or automatically). The same issue affected other sites' search-result pages. |
| Draft protection | Blocked typed textarea/input/contenteditable drafts | **Unchanged** — typed notes, messages, and comment drafts still block suspension with the `form` reason | Fixes the false positive without weakening the guardrail. |
| Version | 2.7.0 | **2.7.1** | Bugfix release; no popup/UI or permission changes. |

Headless verification against **real YouTube** (`youtube-fix-test.js`, 8/8 checks passed in headless Edge 159):
- `https://www.youtube.com/results?search_query=...` and `https://www.youtube.com/watch?v=...` form checks now return `false`.
- Popup **Suspend this site** suspended both inactive YouTube tabs while keeping the active YouTube tab running.
- Automatic idle suspension also suspended a YouTube search-results tab.
- Typed `<textarea name="message">` and typed `contenteditable` comment drafts still returned `skipped: form` and were not discarded.
- URL-prefilled non-search inputs and half-typed search-box text no longer block suspension (documented tradeoff: search boxes are navigation controls, not drafts).

---

## Version 2.7.0 — clear popup actions and honest site-rule controls

| Area | 2.6.0 | 2.7.0 | Reason |
|---|---|---|---|
| Popup structure | Flat stack: status, primary `Suspend now`, 2×2 target grid, 2×2 site toggles, `Tabs & groups` | Three labelled sections separating **one-time actions** from **persistent rules**: header Auto-suspend switch + status card, **Suspend now** (*Free memory immediately*), **Rules for this site**, and collapsible **Choose specific tabs** | Users could not tell which controls suspend tabs immediately and which change ongoing settings. |
| Misleading site buttons | **Disable this site** actually toggled a custom idle timer ON at 10 min; **Pause on this site** actually toggled permanent **Never-suspend** whitelist membership | Replaced with labelled `role="switch"` switches: **Custom timer for this site** and **Never suspend this site** (button IDs `#site-disable` and `#site-toggle` retained for compatibility; state exposed via `aria-checked`) | Previous labels said the opposite of what the code did — the main source of button confusion. |
| Custom timer editing | Popup rule toggle always used fixed 10-minute default; changing minutes required opening Settings | Turning custom timer ON reveals an inline **Suspend after [N] min idle — Save** editor (1–1440 min, Enter to save); switching OFF removes the rule; summary shows custom vs default minutes and warns when Never-suspend overrides it | Lets users customize per-site timeout right where they enable it without surprising timer changes. |
| Action button labels | `Suspend now` (vague scope); four plain-text grid buttons with long repeated `Suspend …` labels | Primary **Suspend all inactive tabs** (`All windows · shortcut Alt+S`); grid buttons keep clear action titles plus scope subtitles (`<domain> · N open`, `<group> · N tabs`, `Keeps only <domain>`, `Switches to another tab first`); odd last visible tile spans full width cleanly | Every button states its exact scope and side effects (or lack thereof: action buttons do not change settings). |
| Global auto-suspend & pause | Turning auto-suspend on/off required opening Settings; paused state had no quick resume in popup | Header **Auto-suspend** switch toggles `settings.enabled` via new `setEnabled` message; paused status shows inline **Resume** button (`resume` message) | Direct, unambiguous control over automatic suspension without hiding it behind site buttons. |
| Protection explanation | Protection rules only explained after a skip occurred | Static one-line note under **Suspend now**: pinned, playing audio, Never-suspend, and unsaved-form tabs are skipped | Sets expectations before clicking. |
| Picker labels | `Tabs & groups`, `Tabs & groups` summary count, `Select shown` / `Clear` / `Suspend selected` | **Choose specific tabs** with `<N> suspended` note, *Select a whole group* caption above group chips, `Suspend selected` / `Suspend selected (N)` | Clearer grouping of batch-selection controls. |
| Footer | `Settings`, `Ko-Fi`, `Alt+S` hint | **All settings**, **Ko-Fi**, `By Farouk Serkini` credit (`Alt+S` moved into primary button subtitle) | Matches author credit and keeps shortcut discoverable where it applies. |
| Runtime messages | Toggle-only `toggleSiteDisable` / `toggleSitePause` | Added explicit `setEnabled`, `saveSiteRule` (clamps 1–1440 min), and `removeSiteRule` handlers; `toggleSiteDisable` and `toggleSitePause` remain supported for compatibility | Popup switches map cleanly to deterministic state changes. |
| Context menu & command wording | `Suspend inactive tabs now`, `Pause / resume on this site`; command description `Pause or resume auto-suspend on this site` | `Suspend all inactive tabs now`, `Toggle Never-suspend on this site`; command description `Toggle Never-suspend protection on this site` (command key names unchanged, so custom shortcuts are preserved) | Consistent Never-suspend terminology; pause is reserved for temporary global pause. |
| Settings page | Card titled **Suspended sites** (sounded like currently sleeping tabs); button `Add site` | Card titled **Custom site timers** with help text explaining Never-suspend precedence; button `Add timer` | Removes confusion between suspended tab state and per-site timer rules. |
| Width / styling | 340 px, generic border buttons | 360 px, card sections, SVG snowflake on primary action, `role="switch"` pill switches with accessible focus outlines, light + dark tokens | More legible labels without cramping. |
| Version | 2.6.0 | **2.7.0** | Popup usability release; no permission changes and no new network/telemetry behavior. |

Headless verification (run in **headless Microsoft Edge 159**, because the previous Playwright Chromium 1248 binary is no longer present on this machine and branded Chrome 159 blocks `--load-extension`):
- `popup-clarity-test.json`: **22/22 checks passed** (labels, zero legacy misleading labels, Auto-suspend switch, Never-suspend and custom-timer switches, precedence warning, inline timer save + invalid-value rejection, Resume from pause, group 2×2 layout, dark mode, context menu labels, zero external requests, zero console/page errors). Median `DOMContentLoaded` across 3 fresh loads: **54.9 ms**. Visual screenshots saved as `.workbuddy-ai/measurements/popup-2.7-{light,custom-timer,grouped,dark}.png`.
- Regression suites all passed: `usability-test.js` (22/22), `rebrand-test.js` (6/6), `site-rules-test.js`, `site-suspend-test.js`, `other-sites-test.js`, and `protection-test.js` (active/pinned/whitelisted/unsaved-form protections intact).
- Built packages verified in `.workbuddy-ai/measurements/package-verify-2.7.json`: Chromium and Edge 2.7.0 zips extracted fresh and tested in headless Edge 159 (new labels, timer editor, auto-suspend switch, alarm, inactive suspension with active tab protected); Firefox 2.7.0 zip passed `web-ext lint` **0 errors / 0 warnings / 0 notices** and a Node VM runtime smoke test of its event-page `background.scripts` and new messages. Firefox itself is not installed on this machine, so a live Firefox UI load was not performed.

---

## Version 2.6.0 — Tab Freezer rebrand

| Area | 2.5.0 | 2.6.0 | Notes |
|---|---|---|---|
| Extension name | Tab Suspender | **Tab Freezer** (`name` and `short_name`) | Popup title, Settings `<title>` and `<h1>`, action tooltip, context-menu root, badge tooltips, and confirm dialog all updated. |
| Author / homepage | None | `author: "Farouk Serkini"`, `homepage_url: "https://ko-fi.com/faroukserkini"` | Shown on the extension card in `chrome://extensions` too. |
| Credit and Ko-Fi links | None | Settings header byline (`By Farouk Serkini · Support on Ko-Fi`), Settings footer, and a small **Ko-Fi** link in the popup footer | All use `target="_blank" rel="noopener noreferrer"`. Verified headlessly that loading popup/Settings makes **zero** requests to Ko-Fi or any external host; navigation happens only on an explicit click. |
| Icons | Original package icons | New custom snowflake icons (`icon16/32/64/128.png`) | Drawn procedurally via canvas on an ice-blue gradient rounded square; replaces all original icon artwork. |
| Internal alarm name | `tab-suspender-check` | `tab-freezer-check` | `ensureAlarm()` clears the legacy alarm on load so no duplicate alarm remains. |
| Legacy migration keys | `store.tabSuspenderSettings.*` | Unchanged string literals | Kept solely as invisible storage keys so one-time settings import still works; user-facing comments rebranded. |
| Version | 2.5.0 | **2.6.0** | Rebrand release. |

Historical files (`AUDIT.md`, `BASELINE.md`, the source CRX, and historical sections of `AFTER.md`) intentionally retain the original package name because they document the measurements of that audited baseline. Existing users reloading the unpacked folder keep their `chrome.storage.local` settings.

---

## Version 2.5.0 — targeted suspend and visible feedback

| Area | 2.4.0 | 2.5.0 | Reason |
|---|---|---|---|
| Popup controls | 5 regular + 1 small shortcut + Settings (6–7) | **8 initial DOM buttons** (Suspend now; This tab, This site, This group [conditional visibility], Other sites; Disable this site, Pause on this site; Settings), plus controls inside a collapsed lazy-built picker | Compact 2-column grid adds single-tab and group targets without stretching the popup vertically. |
| Suspension feedback | Button briefly showed `Suspending…`, then refresh overwrote status; `0` results were unexplained | Persistent result banner with live `done/total` progress and exact skip breakdown (`active`, `pinned`, `audible`, `whitelisted`, `ignored`, `form`, `loading`, `restricted`, `unavailable`); per-tab badges in picker | Users can see *what* suspended and *why* other tabs did not. |
| Toolbar icon badge | None | `…` during manual jobs, green `+N` flash for 3 s on completion, then suspended-tab count and descriptive tooltip | Feedback remains visible after the popup closes, including context-menu and shortcut actions, without OS notifications. |
| Single-tab suspend | None (only inactive bulk/site actions) | `Suspend this tab` button + `Suspend this tab` context menu + `suspendTab` message; switches to the closest other non-discarded tab (preferring unpinned) in the same window first, then discards; skips with reason if no other tab exists | Provides an explicit "that tab" action while never discarding the active tab. |
| Group suspend | None | `Suspend this group` button when current tab has `groupId >= 0` (shows group name), group chips in picker, and `suspendGroup` message | Covers "a group of tabs" by real Chrome group ID, without touching non-group tabs on the same domain. |
| Specific / arbitrary tabs | Only current site or global | Collapsible **Tabs & groups** picker with filter input, group chips, checkboxes, **Select shown**, and **Suspend selected (N)** (`suspendSelected` message) | Suspend any specific tabs or a specific site's tabs without switching to them first. Picker renders lazily and inserts titles via `textContent`. |
| Unsaved form detection | Any non-empty named input (including pre-filled `value="..."`) blocked suspension | Flags user-edited state (`value !== defaultValue` for text-like inputs/textareas, selected vs `defaultSelected` mismatch for selects, non-empty contenteditable); unnamed app controls still ignored | Search queries and pre-filled form defaults no longer cause false-positive "unsaved form" blocks; typed edits still protect tabs. |
| `ignoreGroupedTabs` setting | Blocked grouped tabs even for manual passes | Applies to automatic idle suspension and auto-close only (`Auto-skip tab groups`); explicit manual group/selected actions still work | Manual choices no longer get silently vetoed by an auto-suspend preference. |
| Whitelist precedence | Whitelist blocked manual and auto | Unchanged — whitelist still always protects (`Resume on this site` / Settings can lift it; feedback explains this) | Preserves the project guardrail against suspending whitelisted tabs. |
| Batch execution | Sequential `await` per tab (slow on many tabs) | Bounded concurrency (`mapPool`, 5 workers) for form checks + discards, emitting live `jobProgress` events | Much faster batch suspension and real-time per-row status updates. |
| Context menu | 4 action items + separator + Settings (5–6 entries) | Added **Suspend this tab** and **Suspend this site**; menus rebuilt on install, startup, and service-worker top level | Right-click tab/site suspension with badge/tooltip feedback. |
| Active-tab context in popup | Fell back to the first http tab in window if active tab was `chrome://` or extension page | Only falls back when the active tab is `popup.html` itself (automation harness); a real `chrome://` tab hides site buttons and disables single-tab suspend | Stops showing a random website's controls while you are on a browser settings page. |
| Permissions | `tabs`, `storage`, `contextMenus`, `scripting`, `alarms` | Added **`tabGroups`** (no new host permissions, no warnings, local-only) | Read group titles/colors for tooltips and group chips. |
| Version | 2.4.0 | **2.5.0** | Feature and usability release. |

Headless verification: `.workbuddy-ai/measurements/usability-test.json` (22/22 checks passed), plus regression scripts `smoke-final.js`, `protection-test.js`, `popup-benchmark.js` (8 initial controls, 56.7 ms median DCL across 6 opens with 0 console errors, one 413 ms cold outlier), `site-rules-test.js`, `site-suspend-test.js`, and `other-sites-test.js` (all passed). Note that some headless Chromium builds replace a tab's ID after `chrome.tabs.discard`; the extension prunes stale `lastActive` entries and the tests match discarded tabs by URL.

---

## Version 2.4.0 — compact other-sites suspend

| Area | 2.3.0 | 2.4.0 | Reason |
|---|---|---|---|
| Popup controls | 5 regular | **5 regular + 1 small shortcut** | Added a compact "Suspend other sites" button below the regular actions. |
| Manual suspension | Global and same-site | Added other-sites suspension | Immediately discards eligible inactive tabs on every site except the current site's base domain and subdomains. |
| New runtime message | none | `suspendOtherSites` | Normalizes the current URL to a base domain and runs a manual suspend pass with that domain excluded. |
| Protection rules | Same for all manual suspend | Unchanged | Active, pinned, audible, whitelisted, ignored, and unsaved-form tabs are still skipped; the active tab is never switched away. |
| Version | 2.3.0 | 2.4.0 | Additive feature release. |

`getStatus()` now also reports `otherSiteSuspendableCount` so the compact button can be disabled when no other-site tabs are available. Headless verification: `.workbuddy-ai/measurements/other-sites-test.json`.

---

## Version 2.3.0 — immediate site suspension

| Area | 2.2.0 | 2.3.0 | Reason |
|---|---|---|---|
| Popup controls | 4 | **5** | Added "Suspend this site" next to "Disable this site". |
| Manual suspension | Global "Suspend now" only | Added site-scoped "Suspend this site" | Immediately discards eligible inactive tabs on the current base domain and subdomains. |
| New runtime message | none | `suspendSite` | Passes the current URL to the service worker, which normalizes it to a base domain and filters the manual suspend pass. |
| Protection rules | Same for global suspend | Unchanged for site suspend | Active, pinned, audible, whitelisted, ignored, and unsaved-form tabs are still skipped. The active tab is never auto-switched away. |
| Version | 2.2.0 | 2.3.0 | Additive feature release. |

`getStatus()` now also reports `currentSiteTabCount` and `currentSiteSuspendableCount` so the popup can disable the button when there is nothing eligible. Headless verification: `.workbuddy-ai/measurements/site-suspend-test.json`.

---

## 0. Version 2.2.0 — per-site suspend rules

| Area | 2.1.0 | 2.2.0 | Reason |
|---|---|---|---|
| Site-specific suspension | Global timeout only | New `siteRules` list in `chrome.storage.local`; each rule stores `{ domain, timeoutMinutes }` | Lets one site suspend sooner or later than the global setting. |
| Site matching | Whitelist patterns only | Base-domain matching with subdomains (`youtube.com` covers `www.` and `music.youtube.com`); common multi-part TLDs such as `co.uk` handled | One simple rule per website. |
| New-site default | n/a | Popup "Disable this site" adds a 10-minute rule; Options accepts 1–1440 minutes | One click does something useful immediately, and the timeout stays editable. |
| Precedence | Whitelist always protected | Whitelist still wins over a site rule; active/pinned/audible/ignored/unsaved-form tabs remain protected | A "never suspend" entry must not be canceled by a "disable" rule. |
| Active tab on a disabled site | n/a | Left running until it becomes inactive | Chrome cannot discard the active tab; no surprise tab switching. |
| Popup controls | 3 | **4** | Added "Disable this site / Enable this site". |
| Options controls | 11 (3 visible General) | **14 static** (6 visible General, 8 Advanced), plus 2 controls per saved rule | Added editable site-rules list with add, timeout, and remove actions. |
| New runtime message | none | `toggleSiteDisable` | Popup one-click rule toggle with validation in the service worker. |
| Version | 2.1.0 | 2.2.0 | Additive feature release. |

Migration from 2.1.0 preserves all existing settings; `siteRules` defaults to `[]` when absent. No new permissions, network requests, content scripts, or background pages were added. Headless verification: `.workbuddy-ai/measurements/site-rules-test.json`.

---

## 1. Behavior changes and new defaults

| Area | 2.0.14.0 | 2.1.0 | Reason |
|---|---|---|---|
| Suspension mechanism | Replace tab with `park.html` (screenshot + title/favicon), then `chrome.tabs.discard` after `timeout × 0.05` | Direct `chrome.tabs.discard` on the original tab | Frees the renderer immediately; removes placeholder navigation, screenshot capture, IndexedDB, and park-page reload overhead. |
| Trigger | 10 s `setInterval` scan of every window/tab | 1-minute `chrome.alarms` check + tab/window activity events + `chrome.storage.session` timestamps | MV3-compliant ephemeral service worker; no persistent timers. |
| Timeout default | 1800 s (30 min) | 30 min | Same default; stored as `timeoutMinutes` instead of seconds. |
| Adaptive timeout | `adaptiveSuspendTimeout: true` by default; extended each tab's timeout by active time/switch count | Removed; fixed timeout | Predictable RAM release; removes a hidden variable that could delay suspension far beyond the configured interval. |
| Active tab in unfocused/minimized windows | `suspendUnfocusedActiveTabs: true` for fresh installs; active tab of an unfocused window could be parked | Active tab is never suspended in any window | Enforces constraint #4 ("never suspend the active tab"). |
| Pinned / audible tabs | Opt-out via `pinned` and `ignoreAudible` checkboxes | Always protected; no opt-out | Enforces constraint #4. |
| Whitelist defaults | 5 mail patterns + `examplesite.com*` + `*.examplesitesecond.com*`; iCloud pattern `*icloud.com/#mail*` | 5 real mail patterns only (`*mail.google.com*`, `*outlook.live.com*`, `*mail.yahoo.com*`, `*mail.aol.com*`, `*icloud.com/mail*`) | Removes placeholder examples; fixes iCloud mail pattern. |
| Unsaved form input | Content script tracked change events, saved form values before parking, restored on return | On-demand `chrome.scripting.executeScript` boolean check immediately before discarding; form values are not captured/restored | No content script in every tab; protects tabs with non-empty named/form text-like inputs, textareas, selected selects in forms, or editable content. Standalone app controls (zoom, grid size, search) are ignored. Chrome normally preserves form state across native discard/reload. |
| Pause | Popup durations 10 min / 1 h / 5 h / 1 day; in-memory countdown | Single "Pause for 1 hour" + "Resume now" under Options → Advanced; deadline persisted in `chrome.storage.local` | Preserves the pause workflow without popup clutter; survives service-worker restarts. |
| Auto-close tabs | Could close any unused tab beyond `limitOfOpenedTabs` after `closeTimeout`, based on ranking | Off by default; under Advanced; only closes tabs that are already suspended, oldest first, never the active tab | Preserves the optional feature with a much safer rule. |
| Ignore tab | In-memory only, lost on service-worker restart | Stored in `chrome.storage.session`; pruned on tab close | Works with ephemeral service worker; still session-only ("while tab is alive"). |
| Site whitelist toggle | Opened a pattern-builder dialog with site/page sliders | One-click "Pause on this site" / "Resume on this site" in popup and context menu | Common path is one click; patterns remain editable in Settings. |
| Manual suspend | Five "Suspend: Tab / Group / Window / All Other / All" actions | One "Suspend now" action that discards all eligible inactive tabs | Single primary action; active tab is protected, so a manual active-tab park is no longer offered. |
| Restore | `park.js` click/hover/history fallback | Chrome native restore on tab activation | No placeholder page needed. Scroll position is not stored by the extension; it relies on Chrome. |
| Version | 2.0.14 | 2.1.0 | Distinguishes the rebuilt source from the audited store package. |

---

## 2. Removed controls

### 2.1 Popup — 39 of 42 interactive controls removed

Kept (3): **Suspend now** (replaces the old five Suspend actions), **Pause / Resume on this site** (replaces the old whitelist add/remove dialog flow), **Settings** link. The old popup's 3 permanently hidden legacy whitelist controls are also gone.

Removed or relocated:

| Old popup control | Disposition |
|---|---|
| `#tabSuspenderActive` global toggle | Moved to Options → General ("Auto-suspend enabled"). |
| `#link` Chrome Web Store review link | Removed. |
| `.tab-button-link` "Close Unused Tabs Automatically" expander | Moved to Options → Advanced → Auto-close. |
| `#recicleTab` auto-close checkbox | Moved to Options → Advanced. |
| Close-timeout slider `.js-range-slider-recicle-after` | Moved to Options → Advanced ("Close a suspended tab after"). |
| Close-timeout slider max-doubler `#increaseSliderRecicleAfterInterval` | Removed. |
| Max-tabs slider `.js-range-slider-recicle-keep` | Moved to Options → Advanced ("Keep at most"). |
| Auto-suspend interval slider `#main-slider` | Moved to Options → General ("Suspend tabs after"). |
| Auto-suspend slider max-doubler `#increaseSliderInterval` | Removed. |
| `#addToWhilelist` "Don't Suspend this Site..." menu | Replaced by one-click "Pause on this site"; pattern editor remains in Options. |
| `#removePageFromWhitelist` "Remove" link | Replaced by "Resume on this site". |
| `#ignodeCurrentTab` "Don't Suspend this Tab" menu | Moved to context menu ("Ignore / unignore this tab"). |
| `#suspend` (Tab) | Replaced by "Suspend now" (eligible inactive tabs). |
| `#suspendGroup` | Removed; active-tab/direct-discard model has no group park flow. |
| `#suspendWindow` | Removed. |
| `#suspendAllOther` | Folded into "Suspend now". |
| `#suspendAll` | Removed. |
| `#unsuspendGroup` | Removed; Chrome restores discarded tabs on activation. |
| `#unsuspendWindow` | Removed. |
| `#unsuspendAll` | Removed. |
| `#sessionManager` Session Manager... | Removed (session manager page deleted). |
| `#activeSessionsButton` "Show Window Sessions" | Removed (preview strip deleted). |
| `#sessionManagerLink` open-sessions icon | Removed. |
| `#showWindowSessionByDefault` checkbox | Removed. |
| `#suspendHistory` / `#closeHistory` history buttons | Removed (history page deleted). |
| `#resetPauseTimer` pause icon | Removed; pause is managed in Options → Advanced. |
| `#progress-bar` clickable pause countdown | Removed. |
| Pause 10 min / 1 h / 5 h / 1 day buttons | Replaced by single 1-hour pause in Options → Advanced. |
| `#hotkeys` "Change Hotkeys..." | Moved to Options → Advanced → Keyboard shortcuts. |
| `#donate` Patreon link | Removed. |
| Facebook / Google+ / VK / Twitter share buttons | Removed. |
| Hidden legacy `#whitelistButton`, `#whitelistInput`, `#whitelistAddButton` | Removed. |

### 2.2 Options page — 36 old controls reduced to 11 controls (3 visible in General, 8 under Advanced)

Removed from 2.0.14.0:

- **Battery:** `autoSuspendOnlyOnBatteryOnly`, `enableSuspendOnlyIfBattLvlLessValue`, `battLvlLessValue` (required the offscreen document/battery API).
- **Protection opt-outs:** `pinned`, `ignoreAudible` (now always protected), `suspendUnfocusedActiveTabs` (removed; active tab always protected).
- **Screenshots:** `screenshotsEnabled`, `screenshotQuality`.
- **Discard toggle:** `discardTabAfterSuspendWithTimeout` (discard is now the only mechanism).
- **Timeout behavior:** `adaptiveSuspendTimeout`.
- **Advanced suspension edge cases:** `suspendOnCtrlClick` (no content script to detect Ctrl/Cmd+click), `openUnfocusedTabDiscarded`.
- **Suspended-page style:** `parkBgColor`, `restoreButtonView`, `screenshotCssStyle` (no placeholder page).
- **Tab icon:** `tabIconOpacityChange`, `tabIconStatusVisualize`, `animateTabIconSuspendTimeout`.
- **Restore behavior:** `restoreOnMouseHover` (Chrome native restore on activation; no hover surface).
- **Startup:** `startDiscarted`, `startNormalTabsDiscarted`, `restoreTabOnStartup` (the last had zero consumers).
- **Other:** `sendErrors` (telemetry no-op).
- **Maintenance:** "Export Settings" and "Import Settings" removed; "Reset All Settings" remains under Advanced as "Reset to defaults".

Moved to Advanced: auto-close settings (`autoCloseEnabled`, `autoCloseMinutes`, `maxTabs`), group protection (`ignoreGroupedTabs`).

New: single pause/resume control, keyboard shortcuts button, reset button.

### 2.3 Context menu — 15 visible items + 1 hidden command-only item reduced to 4 items + separator

Kept/replaced:

- **Suspend inactive tabs now** (replaces "Suspend Tab", "Suspend all", "Suspend all Other", "Suspend Window", "Suspend Tab Group").
- **Pause / resume on this site** (replaces "Add to Whitelist..." checkbox; no pattern dialog).
- **Ignore / unignore this tab** (replaces "Ignore Current Tab" checkbox; state is now persisted in `chrome.storage.session`).
- **Settings…** (kept).

Removed:

- "Suspend Tab" (active tab cannot be discarded; replaced by "Suspend inactive tabs now").
- "Add to Whitelist..." dialog item.
- "Suspend all", "Suspend all Other", "Suspend Window", "Suspend Tab Group".
- "Unsuspend all Tabs", "Unsuspend Window", "Unsuspend Tab Group", "Unsuspend Current Tab" (Chrome restores discarded tabs on activation).
- "Ignore Current Tab" checkbox item (replaced by toggle item).
- Hidden "Suspend or Unsuspend Current Tab" command-only item.
- "Change Hotkeys..." (moved to Options → Advanced).
- "Suspended History...", "Closed Tabs History..." (pages removed).

### 2.4 Keyboard commands — 12 declared commands reduced to 2

Kept/added:

- `suspend-inactive-tabs` — default `Alt+S` (formerly `suspend-current` at `Alt+S`).
- `toggle-site-pause` — no default key.

Removed commands: `suspend-current`, `suspend-all-other`, `suspend-all-window`, `suspend-tab-group`, `unsuspend-current-window`, `unsuspend-current-tab`, `unsuspend-all-tabs`, `add-to-white-list`, `remove-from-white-list`, `ignore-current-tab`, `remove-current-tab-from-ignore`, `suspend-or-unsuspend-current-tab`. Users can reassign the two new commands at `chrome://extensions/shortcuts`.

### 2.5 Secondary surfaces removed

- **Suspended placeholder page** (`park.html`, `park.js`, `part-options.css`) — removed.
- **First-run wizard** (`wizard.html`, `wizard.js`, `wizard.css`, `wizard_background.html`, 1.1 MB tutorial video) — removed.
- **History page** (`history.html`, `history.js`, `history.css`, preview tiles) — removed.
- **Session manager** (`sessions.html`, `sessions.js`) — removed.
- **Whitelist dialog** (`dialog.html`, `dialog.js`, `dialog.css`) — removed.
- **Offscreen document** (`offscreenDocument.html`, `offscreenDocument.js`, `OffscreenDocumentProvider.js`) — removed.
- **Legacy options framework** (`fancy-settings/`), `lib/` third-party libraries, `modules/` legacy engine, old `worker.js`, `utils.js`, `errorsProcessing.js`, `TSKeeper.js`, `background.pre.js`, `background.html`, `buy.js`, `index.html`, `jest.config.cjs`, `tsconfig.tsbuildinfo`, all `.map` files and unused images — removed.
- **Localization** (`_locales/` for en/es/hi/ru/zh) — removed; UI is English-only.

---

## 3. Permission and manifest changes

| Item | 2.0.14.0 | 2.1.0 | Reason |
|---|---|---|---|
| `notifications` | Present | **Removed** | Only used for whitelist toast notifications and debug errors. |
| `unlimitedStorage` | Present | **Removed** | Only needed for screenshot/form IndexedDB data. |
| `favicon` | Present | **Removed** | No `chrome.favicon` calls existed; `_favicon/*` was unused. |
| `offscreen` | Present | **Removed** | Offscreen document (heartbeat/battery/backup sync) deleted. |
| `alarms` | Absent | **Added** | Required for the periodic MV3 check that replaces `setInterval`. |
| `tabs`, `storage`, `contextMenus`, `scripting` | Present | Kept | Core tab management, settings/session state, context menu, on-demand form check. |
| `host_permissions` | `["*://*/*", "<all_urls>"]` | `["*://*/*"]` | Removed duplicate/over-broad `<all_urls>`; single http/https pattern is used only for on-demand `executeScript` form detection. |
| `optional_permissions` | `[]` | **Removed field** | Empty. |
| `content_scripts` | `<all_urls>`: `lib/h2c.js`, `inject.js` at `document_end` | **Removed** | No persistent content script in every page. |
| `web_accessible_resources` | All HTML/JS/maps/CSS/images/video to `<all_urls>` and `extension_ids: ["*"]` | **Removed** | No embedded extension pages; removes broad exposure. |
| `default_locale` / `_locales` | en, es, hi, ru, zh | **Removed** | English-only UI; unused locale strings removed. |
| `incognito` | `"split"` | Removed (default spanning) | Avoids a separate incognito extension process/state. |
| `update_url` | Chrome Web Store endpoint | Removed | Unpacked/self-distributed build; no automatic update URL. |
| `minimum_chrome_version` | `"109"` | `"116"` | Aligns with APIs used/available; `getContexts` (116+) no longer used. |
| `commands` | 12 | 2 | See section 2.4. |

### Network, telemetry, and remote-code removals

- Removed hidden backup-sync iframe `https://uninstall.tab-suspender.com/sync.html` and its 20-second upload of suspended tab URLs/titles/favicons.
- Removed `chrome.runtime.setUninstallURL('https://uninstall.tab-suspender.com/')`.
- Removed per-page favicon `fetch(tab.favIconUrl)` and favicon rewriting.
- Removed Sentry bundle/init scaffolding, `errorsProcessing.js`, `trackError`/`trackView`, and `sendErrors`.
- Removed `chrome.runtime.onMessageExternal` test listener.
- The extension now makes **no network requests** and contains **no telemetry or remote code**.

---

## 4. Data migration and reversibility

- **Settings migration:** on first run, `getSettings()` imports legacy `store.tabSuspenderSettings.timeout` (seconds → minutes, clamped 1–1440), `store.tabSuspenderSettings.exceptionPatternsV2` (placeholder examples removed), and `store.tabSuspenderSettings.active` if a new `settings` object does not exist yet. All other old settings are ignored and defaults apply.
- **Old data left in place:** legacy `store.tabSuspenderSettings.*` keys, `tabInfos`, `parkHistory`, `closeHistory`, and IndexedDB `TSDB` are not deleted by the new code; they are simply no longer read (except the three migrated keys). Removing them is optional; see the audit for the old keys.
- **To reverse a specific decision:** use `git show 4fee8f3:<path>` for the original file, or revert the Phase 3/4 commits. The original CRX is also present at the repository root.
- **Known tradeoffs accepted:** active-tab manual suspension is gone (direct discard cannot discard the active tab); screenshot previews, history, session manager, wizard, battery options, tab-icon decoration, hover restore, and non-English locales are removed; scroll restoration relies on Chrome; unsaved-form detection is conservative and boolean-only.
