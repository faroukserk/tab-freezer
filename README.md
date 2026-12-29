**By [Farouk Serkini](https://ko-fi.com/faroukserkini) · [Support on Ko-Fi](https://ko-fi.com/faroukserkini)**

# Tab Freezer

Freeze inactive tabs to reclaim memory and reload them instantly when you return. A minimal, offline-only Manifest V3 browser extension with per-site timers, tab-group controls, and clear one-click suspension — no telemetry, no remote code, no network requests.

[Download v2.8.0](#downloads-v280) · [Changelog](CHANGELOG.md) · [Settings](#settings) · [Permissions](#permissions)

---

## Downloads (v2.8.0)

All current-version packages are also attached to the **[v2.8.0 GitHub Release](https://github.com/faroukserk/tab-freezer/releases/latest)**.

| Browser | Package | Format | How to install |
|---|---|---|---|
| **Chrome, Chromium, Brave, Vivaldi, Opera** | [tab-freezer-2.8.0-chromium.crx](downloads/tab-freezer-2.8.0-chromium.crx) · [ZIP](downloads/tab-freezer-2.8.0-chromium.zip) | CRX3 (locally signed) / unpacked ZIP | Enable **Developer mode** in `chrome://extensions`, then drag the `.crx` onto the page. If your browser blocks third-party CRX files, extract the ZIP and choose **Load unpacked**. |
| **Microsoft Edge** | [tab-freezer-2.8.0-edge.crx](downloads/tab-freezer-2.8.0-edge.crx) · [ZIP](downloads/tab-freezer-2.8.0-edge.zip) | CRX3 (locally signed) / unpacked ZIP | Enable **Developer mode** in `edge://extensions`, then drag the `.crx` onto the page, or extract the ZIP and choose **Load unpacked**. |
| **Firefox 142+** | [tab-freezer-2.8.0-firefox.xpi](downloads/tab-freezer-2.8.0-firefox.xpi) · [ZIP](downloads/tab-freezer-2.8.0-firefox.zip) | XPI (unsigned) / AMO-ready ZIP | Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** and select `manifest.json` inside the extracted ZIP. In Firefox Developer Edition/Nightly you can install the `.xpi` with `xpinstall.signatures.required = false`. Permanent installs on standard Firefox require signing by Mozilla (upload the ZIP to AMO). |

> **About CRX and XPI signing:** The `.crx` files are signed with a local developer key that is deliberately not published, so Chrome/Edge may show an "unverified publisher" warning. Unpacked loading from the ZIP is the most reliable local method. The Firefox `.xpi` is unsigned for the same reason. Every package contains the same source and makes **zero network requests** — the Ko-Fi link opens only when you click it.

### Load from source (unpacked)

1. Download or clone this repository and keep the `extension/` folder in a permanent location.
2. Open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder. Click **Reload** on the extension card after updating.

Manifest V3 · version `2.8.0` · Firefox package ID `tab-freezer@faroukserkini` · `data_collection_permissions: none`.

---

## Highlights

- **Visible confirmation on the page:** a shadow-DOM overlay layer announces **SITE SUSPENDED**, **GROUP SUSPENDED**, or **SITE PAUSED** on the active page, and shows **“This website was suspended”** when you reopen a frozen tab.
- **One-time actions, clearly separated from settings:** the popup's **Suspend now** section suspends immediately without changing any timers; **Rules for this site** uses on/off switches for persistent settings.
- **Site and group suspend include the current tab:** **Suspend this site** and **Suspend this group** switch to a tab outside the target first, then freeze every tab in scope.
- **Flexible targeting:** suspend all inactive tabs, just this tab, this site, this tab group, all other sites, or any hand-picked set of tabs.
- **Per-site idle timers:** give individual base domains their own timeout (1–1440 min) from the popup or Settings, including subdomains.
- **Never-suspend protection:** keep important sites running permanently; protection always overrides per-site timers.
- **Visible feedback:** a persistent result banner shows exactly how many tabs were suspended and why any tab was skipped, plus toolbar badge progress and per-row status badges in the picker.
- **Conservative by default:** active, pinned, audible, whitelisted, ignored, and unsaved-form tabs are never discarded by bulk actions.
- **Lightweight and offline:** no content scripts at page load, no placeholder pages, no screenshots, no notifications, no analytics, no remote code.

## How it works

- A single `chrome.alarms` alarm runs once a minute. Tab/window events keep a small `lastActive` map in `chrome.storage.session`; a tab becomes eligible when it has been inactive for the configured number of minutes.
- **Custom site timers** override that global timeout for specific websites. A timer matches the site's base domain and its subdomains (for example `youtube.com` covers `www.youtube.com` and `music.youtube.com`), each with its own 1–1440 minute timeout.
- Suspension uses **`chrome.tabs.discard()`** directly. The browser frees the tab's renderer and reloads the original page when you activate it again. There is no replacement page, screenshot, IndexedDB database, or content script.
- **Protections:** automatic, site, group, and "other sites" suspension never discard the active tab, pinned tabs, tabs playing audio, whitelisted sites, ignored tabs, or tabs with detectable unsaved form input. **Suspend this tab** explicitly targets the current tab: it respects those protections and switches to another non-discarded tab in the same window first. If there is no other open tab to switch to, it is left running and reported as skipped. Every skipped tab is counted with its reason.
- **Unsaved form detection:** immediately before discarding a candidate, the service worker injects a small on-demand check via `chrome.scripting.executeScript`. It flags user-edited values — named text-like inputs/textareas whose value differs from their initial/default value, form `<select>` elements whose selection differs from the default, and non-empty contenteditable elements. Pre-filled page defaults do not block suspension. Standalone unnamed app controls, checkboxes/radios, hidden/disabled/read-only/invisible fields are ignored. It returns only a boolean; field values never leave the page. Pages that cannot be scripted are treated as protected.
- **Restoring** is handled natively by the browser when a discarded tab is selected. Scroll position is not stored by the extension.

## Popup (2.8.0 layout)

The 360 px popup separates **one-time actions** (buttons that suspend tabs immediately and change no settings) from **persistent rules** (switches that change settings and show their current state). Buttons use a bold action title plus a scope subtitle.

- **Header:** **Tab Freezer** branding and an **Auto-suspend** on/off switch for automatic idle suspension. Manual suspend buttons still work when it is off.
- **Status card:** suspended/open counts, default or effective timer, and `Auto-suspend is on` / `Auto-suspend is off` / `Paused until HH:MM` with an inline **Resume** link while paused. The toolbar badge shows the suspended count (`…` during jobs, green `+N` flash on completion).
- **Feedback banner:** every action immediately shows `Suspending …` with a live `done/total` counter, then keeps a persistent result banner such as `Suspended 4 tabs (youtube.com) · skipped 1 pinned, 1 unsaved form.` — never silently wiped on refresh.
- **Suspend now** (*Free memory immediately*):
  - **Suspend all inactive tabs** — `All windows · shortcut Alt+S`.
  - **Suspend this tab** — `Switches to another tab first`.
  - **Suspend this site** — `<domain> · N open` (every tab on the current base domain and subdomains, including the tab you are viewing — it switches to another tab first).
  - **Suspend this group** — `<group title> · N tabs` (only shown when the current tab is in a tab group; freezes every tab in the group, switching away first if needed).
  - **Suspend other sites** — `Keeps only <domain>`.
  - A one-line note lists what stays protected: pinned, playing audio, Never-suspend, and unsaved-form tabs.
- **Rules for this site** (shown on http/https sites, with the domain in a badge):
  - **Never suspend this site** — adds/removes the site from the Never-suspend list.
  - **Custom timer for this site** — adds/removes a per-site idle timer. Turning it on starts at 10 minutes and reveals an inline **Suspend after [N] min idle — Save** editor (1–1440 min, Enter or Save). Turning it off removes the rule and returns to the default timer.
  - A plain-English summary shows the active rule and warns when **Never-suspend** overrides a custom timer.
- **Choose specific tabs** (collapsible): lazy-built panel with a site/title/group filter, clickable group chips, live per-row badges (`Suspended`, `Active`, `Pinned`, `Suspending…`, `Form input`, `Never-suspend`), **Select shown**, **Clear**, and **Suspend selected (N)**.
- **Footer:** **All settings**, [Ko-Fi](https://ko-fi.com/faroukserkini), and `By Farouk Serkini`.

### On-page overlay layer

Every action that changes a website's state shows a compact dark-glass layer at the top of the active page (isolated in a Shadow DOM, auto-hides after ~7.5 seconds, closes with its `×` button or `Esc`, never blocks clicks outside the card):

- **Immediate summaries:** `SITE SUSPENDED · youtube.com · Website suspended · 2 tabs frozen`, `GROUP SUSPENDED · Research · Group suspended`, `SITE PAUSED · Site paused`, `CUSTOM TIMER`, `DEFAULT TIMER`, or `TABS SUSPENDED`.
- **Restored-tab notice:** when you reopen a frozen tab, the reloaded page shows `SITE SUSPENDED` / `GROUP SUSPENDED` / `AUTO-SUSPENDED` with **“This website was suspended”** and why (for example `Frozen with group “Research” · reloaded just now`).
- **Helpful failures:** if a site/group has only the active tab open and no other tab to switch to, the overlay explains **“Open another tab first”** instead of silently doing nothing; protected tabs produce a `Nothing was frozen — Skipped: …` summary.

The overlay is injected on demand with `chrome.scripting.executeScript` (no persistent content script, no network requests, and no page data leaves the browser).

Manual suspends check and discard candidates concurrently (bounded pool) rather than one tab at a time. Site and group buttons stay clickable when possible even if every matching tab is protected, so clicking tells you *why* nothing was suspended.

## Settings

Open **All settings** from the popup or **Settings…** from the context menu. General settings and custom site timers are visible by default; everything else is under **Advanced**.

### General

| Setting | Default | What it does |
|---|---:|---|
| Auto-suspend enabled | On | Turns automatic suspension on or off (also switchable from the popup header). Manual suspend actions still work when off. |
| Suspend tabs after | 30 min | Inactivity timeout before an eligible tab is discarded (1–1440 minutes). |
| Never suspend these sites | 5 mail patterns | One wildcard pattern per line, matched against host + path without the scheme. `*` matches any characters; for example `*mail.google.com*`. |

Default whitelist patterns: `*mail.google.com*`, `*outlook.live.com*`, `*mail.yahoo.com*`, `*mail.aol.com*`, `*icloud.com/mail*`.

### Custom site timers

| Setting | Default | What it does |
|---|---:|---|
| Custom site timers | None | Each rule suspends all tabs on that base domain after its own idle timeout. Add a domain or URL plus a 1–1440 minute timeout; edit or remove rules from the list. |

Custom timers can also be turned on and edited directly in the popup under **Rules for this site → Custom timer for this site**. Rules start at 10 minutes when turned on there. If a site appears in **Never suspend these sites**, that whitelist wins over its custom timer.

### Advanced (collapsed by default)

| Setting | Default | What it does |
|---|---:|---|
| Close suspended tabs automatically | Off | Enables auto-close. Only tabs that are already suspended can be closed; the active tab is never closed. |
| Close a suspended tab after | 60 min | Inactivity time before a suspended tab becomes eligible to close. |
| Keep at most | 20 tabs | Open tabs (including suspended ones). When there are more, the oldest eligible suspended tabs are closed first. |
| Auto-skip tab groups | Off | Skips grouped tabs during automatic idle suspension and auto-close. Manual group or selected-tab actions still work when you explicitly ask for them. |
| Pause auto-suspend | Not paused | Pauses automatic suspension for 1 hour; **Resume now** (also in the popup status card while paused) clears it. Manual suspend actions are not blocked by pause. |
| Keyboard shortcuts | — | Opens the browser's shortcut editor. |
| Reset to defaults | — | Restores default settings and clears the pause state and ignored tabs. |

## Context menu and shortcuts

Right-click menu under **Tab Freezer**:

- **Suspend this tab**
- **Suspend this site**
- **Suspend all inactive tabs now** (`Alt+S` works globally via browser commands)
- **Toggle Never-suspend on this site**
- **Ignore / unignore this tab** (session-only, stored in `chrome.storage.session`, cleared when the tab closes)
- **Settings…**

Context-menu suspends update the toolbar badge and icon tooltip (`Tab Freezer — suspended N tabs (…)`), so there is feedback even when no popup is open. No OS notifications or windows are used.

## Permissions

| Permission | Why it is needed |
|---|---|
| `tabs` | Read tab URL/title, query tabs, switch to another tab for single-tab suspend, and call `chrome.tabs.discard` / `chrome.tabs.remove`. |
| `tabGroups` | Read tab-group titles/colors for the group button, group chips, and group-scoped suspension. Grouping state itself is read locally. |
| `storage` | Store settings in `chrome.storage.local` and ephemeral timing/ignore state in `chrome.storage.session`. |
| `contextMenus` | Add the right-click menu items. |
| `scripting` + host permission `*://*/*` | On-demand unsaved-form-input check immediately before suspending an http/https tab. No content script is injected into pages at load time, and no host data is fetched over the network. |
| `alarms` | Periodic one-minute check in the ephemeral MV3 service worker. |

There are no `content_scripts`, no `web_accessible_resources`, no offscreen documents, no notifications, no unlimited storage, and no remote requests.

## Building all packages

From the repository root (pure Node, no npm dependencies; Microsoft Edge is used to sign CRX3 packages when present):

```bash
node scripts/build-packages.js
```

This writes unpacked folders, `.zip` archives, locally signed `.crx` files, the Firefox `.xpi`, and current-version copies under `downloads/`. The CRX signing key stays in `.workbuddy-ai/keys/tab-freezer.pem` and is never committed. Firefox packages target Firefox 142+ with `background.scripts` and `data_collection_permissions: none`; the Firefox ZIP passes Mozilla `web-ext lint` with 0 errors, 0 warnings, and 0 notices.

## Troubleshooting

- **A site didn't suspend / the popup said 0 tabs suspended:** check the feedback banner and the on-page overlay. Common reasons are `active` (the only tab on that site was the current tab in an older version — 2.8.0 now switches away and freezes it when another tab exists), `playing audio` (the tab is producing sound), `Never-suspend` (turn off **Never suspend this site**), `pinned`, or `unsaved form input`.
- **Nothing happens at all:** make sure the extension is enabled on the browser's extensions page and reload it after updating. If you installed the `.crx`, confirm the browser did not disable it for being outside the web store; the unpacked ZIP is the most reliable local install.
- **Firefox:** 2.8.0 uses Firefox's `browser.*` namespace automatically, so the popup and background work in Firefox 142+ without any extra setup. Load the XPI temporarily via `about:debugging` or sign it through AMO for a permanent install.
- **After updating from an older version:** open the extensions page and click **Reload** on Tab Freezer. Your saved settings are kept.

## Credits

Created and maintained by **[Farouk Serkini](https://ko-fi.com/faroukserkini)** · [Support this project on Ko-Fi](https://ko-fi.com/faroukserkini).
