'use strict';

// Cross-browser API alias (Firefox `browser.*` vs Chromium `chrome.*`).
var chrome = globalThis.browser || globalThis.chrome;

importScripts('shared.js');

const ALARM_NAME = 'tab-freezer-check';
const LEGACY_ALARM_NAME = 'tab-suspender-check';
const ALARM_PERIOD_MINUTES = 1;
const DEFAULT_ACTION_TITLE = 'Tab Freezer';
const MENU = {
  root: 'ts-root',
  tab: 'ts-tab',
  suspendSite: 'ts-suspend-site',
  suspend: 'ts-suspend',
  site: 'ts-site',
  ignore: 'ts-ignore',
  options: 'ts-options',
};

// In-memory working copy of chrome.storage.session state. Rebuilt on every service-worker wake.
const state = {
  lastActive: {},        // tabId -> timestamp (ms) when the tab was last active / became inactive
  ignoredTabs: {},       // tabId -> true
  activeTabByWindow: {}, // windowId -> tabId
};
let stateReady = null;
let writeTimer = null;
let checking = false;
let activeJob = null; // { label } while a manual job is running
let badgeTimer = null;
let flashTimer = null;
let flashText = '';

function schedulePersist(delay = 750) {
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    persistState().catch(console.error);
  }, delay);
}

async function persistState() {
  await chrome.storage.session.set({
    [SESSION_KEYS.lastActive]: state.lastActive,
    [SESSION_KEYS.ignoredTabs]: state.ignoredTabs,
    [SESSION_KEYS.activeTabByWindow]: state.activeTabByWindow,
  });
}

async function loadState() {
  const stored = await chrome.storage.session.get(Object.values(SESSION_KEYS));
  state.lastActive = stored[SESSION_KEYS.lastActive] || {};
  state.ignoredTabs = stored[SESSION_KEYS.ignoredTabs] || {};
  state.activeTabByWindow = stored[SESSION_KEYS.activeTabByWindow] || {};

  const tabs = await chrome.tabs.query({});
  const now = Date.now();
  const liveIds = new Set(tabs.map((tab) => tab.id));
  let changed = false;

  for (const tab of tabs) {
    if (typeof state.lastActive[tab.id] !== 'number') {
      state.lastActive[tab.id] = now;
      changed = true;
    }
    if (tab.active) {
      if (state.activeTabByWindow[tab.windowId] !== tab.id) {
        state.activeTabByWindow[tab.windowId] = tab.id;
        changed = true;
      }
      if (now - state.lastActive[tab.id] > 5000) {
        state.lastActive[tab.id] = now;
        changed = true;
      }
    }
  }
  for (const key of Object.keys(state.lastActive)) {
    if (!liveIds.has(Number(key))) { delete state.lastActive[key]; changed = true; }
  }
  for (const key of Object.keys(state.ignoredTabs)) {
    if (!liveIds.has(Number(key))) { delete state.ignoredTabs[key]; changed = true; }
  }
  for (const [windowId, tabId] of Object.entries(state.activeTabByWindow)) {
    if (!liveIds.has(tabId)) { delete state.activeTabByWindow[windowId]; changed = true; }
  }
  if (changed) await persistState();
}

stateReady = loadState().catch((error) => {
  console.error('Failed to load session state:', error);
});

/* ---------- Toolbar badge feedback (no notifications or popups) ---------- */

async function refreshBadge() {
  if (activeJob) {
    await chrome.action.setBadgeBackgroundColor({ color: '#1a73e8' });
    await chrome.action.setBadgeText({ text: '…' });
    await chrome.action.setTitle({ title: `Tab Freezer — suspending ${activeJob.label}…` });
    return;
  }
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const count = tabs.filter((tab) => tab.discarded).length;
  await chrome.action.setBadgeBackgroundColor({ color: flashText ? '#188038' : '#1a73e8' });
  await chrome.action.setBadgeText({ text: flashText || (count > 0 ? String(count) : '') });
  const baseTitle = count
    ? `Tab Freezer — ${count} tab${count === 1 ? '' : 's'} suspended`
    : DEFAULT_ACTION_TITLE;
  await chrome.action.setTitle({ title: flashText ? `Tab Freezer — just suspended ${flashText.slice(1)} tab(s)` : baseTitle });
}

function scheduleBadgeRefresh() {
  if (badgeTimer) clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => {
    badgeTimer = null;
    refreshBadge().catch(() => {});
  }, 250);
}

function flashSuspendedBadge(suspendedCount) {
  if (flashTimer) clearTimeout(flashTimer);
  flashText = suspendedCount > 0 ? `+${suspendedCount}` : '';
  if (flashText) {
    flashTimer = setTimeout(() => {
      flashText = '';
      refreshBadge().catch(() => {});
    }, 3000);
  }
  refreshBadge().catch(() => {});
}

/* ---------- On-page overlay layer (injected on demand, no content scripts) ---------- */

const RECEIPTS_KEY = 'tabFreezerReceipts';
const RECEIPT_TTL_MS = 15 * 60 * 1000;
const OVERLAY_DURATION_MS = 7500;
const restoringTabs = new Set();

// Runs in the page's isolated world via chrome.scripting.executeScript.
// Self-contained by design: it cannot reference background.js scope.
function showFreezerOverlay(payload) {
  const data = payload || {};
  const previous = document.getElementById('tab-freezer-overlay-root');
  if (typeof window.__tabFreezerOverlayCleanup === 'function') {
    try { window.__tabFreezerOverlayCleanup(); } catch { /* ignore */ }
  }
  if (previous) previous.remove();

  const host = document.createElement('div');
  host.id = 'tab-freezer-overlay-root';
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial; }
    .tf-layer {
      position: fixed; top: 14px; left: 50%; z-index: 2147483647;
      width: min(460px, calc(100vw - 20px)); pointer-events: none;
      transform: translateX(-50%);
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      animation: tf-in 0.28s cubic-bezier(0.2, 0.8, 0.2, 1);
    }
    .tf-layer.tf-leaving { animation: tf-out 0.2s ease forwards; }
    .tf-card {
      position: relative; display: flex; align-items: flex-start; gap: 11px;
      padding: 12px 38px 14px 12px; border-radius: 14px; overflow: hidden;
      background: linear-gradient(135deg, rgba(15, 23, 42, 0.97), rgba(23, 37, 66, 0.97));
      color: #f1f5f9; border: 1px solid rgba(138, 180, 248, 0.55);
      box-shadow: 0 16px 48px rgba(2, 6, 23, 0.45), 0 2px 8px rgba(2, 6, 23, 0.32);
      backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
      pointer-events: auto;
    }
    .tf-icon {
      flex: 0 0 auto; width: 38px; height: 38px; border-radius: 10px;
      display: flex; align-items: center; justify-content: center;
      color: #0b1220; background: linear-gradient(135deg, #bfdbfe, #8ab4f8);
      box-shadow: 0 4px 14px rgba(138, 180, 248, 0.35);
    }
    .tf-content { min-width: 0; flex: 1; }
    .tf-meta { display: flex; align-items: center; gap: 7px; margin-bottom: 3px; min-width: 0; }
    .tf-pill {
      flex: 0 0 auto; font-size: 10px; font-weight: 800; letter-spacing: 0.55px;
      text-transform: uppercase; padding: 2px 7px; border-radius: 999px;
      background: #8ab4f8; color: #0b1220;
    }
    .tf-domain {
      font-size: 11.5px; font-weight: 600; color: #cbd5e1;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .tf-title { font-size: 14.5px; font-weight: 700; line-height: 1.25; letter-spacing: -0.1px; }
    .tf-sub { margin-top: 2px; font-size: 11.5px; line-height: 1.35; color: #b6c2d4; }
    .tf-close {
      position: absolute; top: 8px; right: 8px; width: 24px; height: 24px;
      border: 0; border-radius: 7px; padding: 0; cursor: pointer;
      background: rgba(148, 163, 184, 0.14); color: #cbd5e1;
      font: 600 17px/1 system-ui, sans-serif;
      display: flex; align-items: center; justify-content: center;
    }
    .tf-close:hover { background: rgba(148, 163, 184, 0.28); color: #ffffff; }
    .tf-close:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 2px; }
    .tf-progress {
      position: absolute; left: 0; bottom: 0; height: 3px; width: 100%;
      background: linear-gradient(90deg, #8ab4f8, #60a5fa);
      transform-origin: left;
      animation: tf-progress var(--tf-duration, 7500ms) linear forwards;
    }
    @keyframes tf-in {
      from { opacity: 0; transform: translate(-50%, -10px) scale(0.985); }
      to { opacity: 1; transform: translate(-50%, 0) scale(1); }
    }
    @keyframes tf-out {
      from { opacity: 1; transform: translate(-50%, 0); }
      to { opacity: 0; transform: translate(-50%, -8px); }
    }
    @keyframes tf-progress { from { transform: scaleX(1); } to { transform: scaleX(0); } }
    @media (prefers-reduced-motion: reduce) {
      .tf-layer, .tf-layer.tf-leaving, .tf-progress { animation: none; }
    }
  `;

  const layer = document.createElement('div');
  layer.className = 'tf-layer';
  layer.setAttribute('role', 'status');
  layer.setAttribute('aria-live', 'polite');

  const card = document.createElement('div');
  card.className = 'tf-card';
  card.innerHTML = `
    <div class="tf-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20M3.34 7l17.32 10M20.66 7L3.34 17M9 4l3 2 3-2M9 20l3-2 3 2M4 10l3-1 1-3M20 14l-3 1-1 3M20 10l-3-1-1-3M4 14l3 1 1 3"/></svg>
    </div>
    <div class="tf-content">
      <div class="tf-meta"><span class="tf-pill"></span><span class="tf-domain"></span></div>
      <div class="tf-title"></div>
      <div class="tf-sub"></div>
    </div>
    <button class="tf-close" type="button" aria-label="Dismiss Tab Freezer notification">&#215;</button>
    <div class="tf-progress" aria-hidden="true"></div>`;

  const pillEl = card.querySelector('.tf-pill');
  const domainEl = card.querySelector('.tf-domain');
  const titleEl = card.querySelector('.tf-title');
  const subEl = card.querySelector('.tf-sub');
  pillEl.textContent = data.pill || 'TAB FREEZER';
  domainEl.textContent = data.domain || '';
  domainEl.hidden = !data.domain;
  titleEl.textContent = data.title || '';
  subEl.textContent = data.sub || '';
  subEl.hidden = !data.sub;

  const duration = Math.max(1200, Number(data.durationMs) || 7500);
  layer.style.setProperty('--tf-duration', `${duration}ms`);
  layer.append(card);
  shadow.append(style, layer);
  (document.documentElement || document.body).appendChild(host);

  let hideTimer = null;
  let removeTimer = null;
  let closed = false;

  const onKeyDown = (event) => {
    if (event.key === 'Escape') dismiss();
  };
  const cleanup = () => {
    if (hideTimer) clearTimeout(hideTimer);
    if (removeTimer) clearTimeout(removeTimer);
    window.removeEventListener('keydown', onKeyDown, true);
    host.remove();
    if (window.__tabFreezerOverlayCleanup === cleanup) delete window.__tabFreezerOverlayCleanup;
  };
  const dismiss = () => {
    if (closed) return;
    closed = true;
    if (hideTimer) clearTimeout(hideTimer);
    layer.classList.add('tf-leaving');
    removeTimer = setTimeout(cleanup, 220);
  };

  card.querySelector('.tf-close').addEventListener('click', dismiss);
  window.addEventListener('keydown', onKeyDown, true);
  hideTimer = setTimeout(dismiss, duration);
  window.__tabFreezerOverlayCleanup = cleanup;
  return true;
}

async function injectOverlay(tabId, payload) {
  if (tabId == null) return false;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: showFreezerOverlay,
      args: [payload],
    });
    return results?.[0]?.result === true;
  } catch {
    return false;
  }
}

async function injectOverlayOnActiveTab(payload, { url = '' } = {}) {
  try {
    // Check every window's active tab: in Firefox the toolbar popup does not
    // count as a tab, and in tests the popup can live in a separate window.
    const activeTabs = await chrome.tabs.query({ active: true });
    const webTabs = activeTabs.filter((tab) => tab?.id != null && /^https?:\/\//i.test(tab.url || ''));
    const domain = url ? normalizeSiteDomain(url) : '';
    const matches = domain ? webTabs.filter((tab) => normalizeSiteDomain(tab.url) === domain) : webTabs;
    if (!matches.length) return false;
    let target = null;
    try {
      const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      target = matches.find((tab) => tab.id === focused?.id) || null;
    } catch {
      // Fall back to the first active web tab below.
    }
    target = target || matches[0];
    return await injectOverlay(target.id, payload);
  } catch {
    return false;
  }
}

/* ---------- Suspension receipts (used to announce restored tabs) ---------- */

async function readReceipts() {
  try {
    const stored = await chrome.storage.session.get(RECEIPTS_KEY);
    const map = stored?.[RECEIPTS_KEY];
    return map && typeof map === 'object' ? map : {};
  } catch {
    return {};
  }
}

async function writeReceipts(map) {
  const now = Date.now();
  const kept = Object.entries(map)
    .filter(([, receipt]) => receipt && now - receipt.at < RECEIPT_TTL_MS)
    .sort((a, b) => a[1].at - b[1].at)
    .slice(-80);
  await chrome.storage.session.set({ [RECEIPTS_KEY]: Object.fromEntries(kept) }).catch(() => {});
}

async function addSuspensionReceipts(receipts) {
  if (!receipts?.length) return;
  const map = await readReceipts();
  for (const receipt of receipts) {
    if (receipt.tabId != null) map[receipt.tabId] = receipt;
    if (receipt.oldTabId != null && receipt.oldTabId !== receipt.tabId) {
      map[receipt.oldTabId] = { ...receipt, tabId: receipt.oldTabId };
    }
  }
  await writeReceipts(map);
}

async function findSuspensionReceipt(tabId) {
  const map = await readReceipts();
  const receipt = map[tabId];
  if (!receipt) return null;
  return Date.now() - receipt.at < RECEIPT_TTL_MS ? receipt : null;
}

async function removeSuspensionReceipt(receipt) {
  if (!receipt) return;
  const map = await readReceipts();
  let changed = false;
  for (const [key, item] of Object.entries(map)) {
    if (!item) continue;
    if (
      key === String(receipt.tabId) ||
      key === String(receipt.oldTabId) ||
      (receipt.url && item.url === receipt.url)
    ) {
      delete map[key];
      changed = true;
    }
  }
  if (changed) await writeReceipts(map);
}

async function removeReceiptForTab(tabId) {
  const map = await readReceipts();
  if (map[tabId]) {
    delete map[tabId];
    await writeReceipts(map);
  }
}

function scopePill(scope) {
  switch (scope) {
    case 'site': return 'SITE SUSPENDED';
    case 'group': return 'GROUP SUSPENDED';
    case 'other-sites': return 'TABS SUSPENDED';
    case 'all-inactive': return 'TABS SUSPENDED';
    case 'selected': return 'TABS SUSPENDED';
    case 'tab': return 'TAB SUSPENDED';
    case 'auto': return 'AUTO-SUSPENDED';
    default: return 'TAB FREEZER';
  }
}

function restoredOverlayPayload(receipt) {
  const domain = receipt.domain || normalizeSiteDomain(receipt.url) || 'this website';
  let sub = 'Reloaded just now';
  if (receipt.scope === 'site') sub = 'Frozen with this site · reloaded just now';
  else if (receipt.scope === 'group') sub = `Frozen with group “${receipt.groupTitle || 'Tab group'}” · reloaded just now`;
  else if (receipt.scope === 'other-sites') sub = 'Frozen with “Suspend other sites” · reloaded just now';
  else if (receipt.scope === 'all-inactive') sub = 'Frozen by “Suspend all inactive tabs” · reloaded just now';
  else if (receipt.scope === 'selected') sub = `Frozen with ${receipt.scopeLabel || 'selected tabs'} · reloaded just now`;
  else if (receipt.scope === 'tab') sub = 'Frozen by “Suspend this tab” · reloaded just now';
  else if (receipt.scope === 'auto') sub = `Auto-suspended after ${receipt.timeoutMinutes || 30} min idle · reloaded just now`;
  return {
    pill: scopePill(receipt.scope),
    domain,
    title: 'This website was suspended',
    sub,
    durationMs: 8000,
  };
}

async function maybeShowRestoredOverlay(tabId) {
  if (tabId == null || restoringTabs.has(tabId)) return;
  restoringTabs.add(tabId);
  try {
    let tab;
    try { tab = await chrome.tabs.get(tabId); } catch { return; }
    if (!tab?.active || !/^https?:\/\//i.test(tab.url || '')) return;
    const receipt = await findSuspensionReceipt(tabId);
    if (!receipt) return;
    const ok = await injectOverlay(tabId, restoredOverlayPayload(receipt));
    if (ok) await removeSuspensionReceipt(receipt);
  } finally {
    restoringTabs.delete(tabId);
  }
}

const SKIP_DESCRIPTIONS = {
  active: 'active tab',
  pinned: 'pinned tab',
  audible: 'playing audio',
  whitelisted: 'Never-suspend site',
  ignored: 'ignored tab',
  form: 'unsaved form input',
  loading: 'still loading',
  restricted: 'protected page',
  grouped: 'protected group',
  unavailable: 'unavailable',
};

function describeSkips(skipped) {
  return Object.entries(skipped || {})
    .filter(([key, count]) => key !== 'notIdle' && count > 0)
    .map(([key, count]) => `${count} ${SKIP_DESCRIPTIONS[key] || key}`)
    .join(', ');
}

async function showJobSummaryOverlay(result, info = {}) {
  if (!result || result.busy || result.error) return;
  const kind = info.kind || 'all-inactive';
  const skippedText = describeSkips(result.skipped);
  const skippedTotal = Object.entries(result.skipped || {})
    .filter(([key, count]) => key !== 'notIdle' && count > 0)
    .reduce((sum, [, count]) => sum + count, 0);

  if (result.suspended > 0) {
    const n = result.suspended;
    const noun = `${n} tab${n === 1 ? '' : 's'}`;
    let payload;
    if (kind === 'site') {
      payload = {
        pill: 'SITE SUSPENDED',
        domain: info.domain || result.domain || '',
        title: 'Website suspended',
        sub: `${noun} frozen${result.switched ? ' (including the tab you were on)' : ''} · click a frozen tab to reload it`,
      };
    } else if (kind === 'group') {
      payload = {
        pill: 'GROUP SUSPENDED',
        domain: info.groupTitle || result.groupTitle || 'Tab group',
        title: 'Group suspended',
        sub: `${noun} frozen${result.switched ? ' (including the tab you were on)' : ''} · click a frozen tab to reload it`,
      };
    } else if (kind === 'other-sites') {
      const kept = info.keptDomain || result.keptDomain || 'this site';
      payload = {
        pill: 'OTHER SITES SUSPENDED',
        domain: `Kept ${kept}`,
        title: 'Other sites suspended',
        sub: `${noun} frozen outside ${kept} · click a frozen tab to reload it`,
      };
    } else if (kind === 'selected') {
      payload = {
        pill: 'TABS SUSPENDED',
        domain: `${noun} frozen`,
        title: 'Selected tabs suspended',
        sub: `${result.switched ? 'Switched away first · ' : ''}click a frozen tab to reload it`,
      };
    } else {
      payload = {
        pill: 'TABS SUSPENDED',
        domain: `${noun} frozen`,
        title: 'Inactive tabs suspended',
        sub: 'Active, pinned, audio, Never-suspend & draft tabs stay open',
      };
    }
    await injectOverlayOnActiveTab(payload);
    return;
  }

  if (kind !== 'site' && kind !== 'group') return;
  if (!skippedTotal) return;

  const onlyActive = (result.skipped?.active || 0) === skippedTotal;
  const domain = kind === 'site'
    ? (info.domain || result.domain || 'This site')
    : (info.groupTitle || result.groupTitle || 'Tab group');
  const payload = {
    pill: 'NOTHING FROZEN',
    domain,
    title: onlyActive ? 'Open another tab first' : 'Nothing was frozen',
    sub: onlyActive
      ? (kind === 'group'
        ? 'The browser cannot freeze the only active tab. Open a tab outside this group, then try again.'
        : 'The browser cannot freeze the only active tab in this window. Open one more tab, then try again.')
      : `Skipped: ${skippedText}.`,
  };
  await injectOverlayOnActiveTab(payload, kind === 'site' ? { url: info.url } : {});
}

/* ---------- Alarms and lifecycle ---------- */

async function ensureAlarm() {
  const legacy = await chrome.alarms.get(LEGACY_ALARM_NAME);
  if (legacy) await chrome.alarms.clear(LEGACY_ALARM_NAME);
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) {
    await chrome.alarms.create(ALARM_NAME, { periodInMinutes: ALARM_PERIOD_MINUTES });
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) void runCheck();
});

chrome.runtime.onInstalled.addListener(() => {
  void ensureAlarm();
  void createMenus();
});

chrome.runtime.onStartup?.addListener(() => {
  void ensureAlarm();
  void createMenus();
});

chrome.runtime.onSuspend?.addListener(() => {
  void persistState().catch(() => {});
});

/* ---------- Tab / window activity tracking ---------- */

chrome.tabs.onCreated.addListener((tab) => {
  scheduleBadgeRefresh();
  void stateReady.then(() => {
    if (tab.id == null) return;
    state.lastActive[tab.id] = Date.now();
    schedulePersist();
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  scheduleBadgeRefresh();
  void removeReceiptForTab(tabId);
  void stateReady.then(() => {
    delete state.lastActive[tabId];
    delete state.ignoredTabs[tabId];
    for (const [windowId, activeTabId] of Object.entries(state.activeTabByWindow)) {
      if (activeTabId === tabId) delete state.activeTabByWindow[windowId];
    }
    schedulePersist(0);
  });
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  void stateReady.then(() => {
    const now = Date.now();
    const previousTabId = state.activeTabByWindow[windowId];
    if (previousTabId && previousTabId !== tabId) state.lastActive[previousTabId] = now;
    state.activeTabByWindow[windowId] = tabId;
    state.lastActive[tabId] = now;
    schedulePersist();
  });
  // A discarded tab reloads when activated; announce that it had been suspended.
  setTimeout(() => { void maybeShowRestoredOverlay(tabId); }, 700);
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  void stateReady.then(async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, windowId });
      if (!tab) return;
      state.activeTabByWindow[windowId] = tab.id;
      state.lastActive[tab.id] = Date.now();
      schedulePersist();
    } catch {
      // Window may have closed between the event and the query.
    }
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.discarded !== undefined) scheduleBadgeRefresh();
  if (!tab.active) return;
  if (changeInfo.url || changeInfo.status === 'complete' || changeInfo.discarded === false) {
    void stateReady.then(() => {
      state.lastActive[tabId] = Date.now();
      schedulePersist();
    });
  }
  if (changeInfo.status === 'complete') {
    void maybeShowRestoredOverlay(tabId);
  }
});

/* ---------- Eligibility and suspension ---------- */

function isSuspendableUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    if (parsed.hostname === 'chromewebstore.google.com') return false;
    if (parsed.hostname === 'chrome.google.com' && parsed.pathname.startsWith('/webstore')) return false;
    return true;
  } catch {
    return false;
  }
}

function syncActiveState(tabs, now) {
  let changed = false;
  for (const tab of tabs) {
    if (tab.active) {
      if (state.lastActive[tab.id] !== now) {
        state.lastActive[tab.id] = now;
        changed = true;
      }
      if (state.activeTabByWindow[tab.windowId] !== tab.id) {
        state.activeTabByWindow[tab.windowId] = tab.id;
        changed = true;
      }
    } else if (typeof state.lastActive[tab.id] !== 'number') {
      state.lastActive[tab.id] = now;
      changed = true;
    }
  }
  if (changed) schedulePersist();
}

// Returns a machine-readable reason when a tab must NOT be suspended, or null.
function getSkipReason(tab, settings, { manual = false, allowActive = false, respectGroupIgnore = !manual } = {}) {
  if (tab.discarded) return 'discarded';
  if (!isSuspendableUrl(tab.url)) return 'restricted';
  if (tab.pinned) return 'pinned';
  if (tab.audible) return 'audible';
  if (state.ignoredTabs[tab.id]) return 'ignored';
  if (isWhitelisted(tab.url, settings.whitelist)) return 'whitelisted';
  if (!allowActive && tab.active) return 'active';
  if (respectGroupIgnore && settings.ignoreGroupedTabs && tab.groupId != null && tab.groupId !== -1) return 'grouped';
  if (tab.status !== 'complete') return 'loading';
  if (!manual) {
    const lastActive = state.lastActive[tab.id] ?? Date.now();
    const timeoutMinutes = effectiveTimeoutMinutes(settings, tab.url);
    if (Date.now() - lastActive < timeoutMinutes * 60000) return 'notIdle';
  }
  return null;
}

// Legacy signature kept for callers that filter without job options.
function isEligibleForSuspend(tab, settings, now, manual) {
  if (tab.active || tab.pinned || tab.audible) return false;
  if (tab.discarded || tab.status !== 'complete' || !isSuspendableUrl(tab.url)) return false;
  if (state.ignoredTabs[tab.id]) return false;
  if (!manual && settings.ignoreGroupedTabs && tab.groupId != null && tab.groupId !== -1) return false;
  if (isWhitelisted(tab.url, settings.whitelist)) return false;
  if (!manual) {
    const lastActive = state.lastActive[tab.id] ?? now;
    const timeoutMinutes = effectiveTimeoutMinutes(settings, tab.url);
    if (now - lastActive < timeoutMinutes * 60000) return false;
  }
  return true;
}

// Injected on demand only for tabs that already passed the static eligibility checks.
// Flags user-edited values (different from the page's initial/default value), but not
// values restored from the page URL or search-navigation boxes (e.g. YouTube's
// `search_query` field, which is populated from ?search_query=... on load).
// Field values never leave the page.
function detectUnsavedFormInput() {
  const isVisible = (element) => {
    if (!(element instanceof Element)) return false;
    if (element.hidden || element.getAttribute('aria-hidden') === 'true') return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const ignoredInputTypes = new Set([
    'hidden', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color',
    'search', 'checkbox', 'radio',
  ]);
  const searchNames = new Set(['q', 'query', 'search', 'search_query', 's', 'k', 'term', 'keyword', 'keywords', 'searchterm']);

  const isSearchNavigationField = (element) => {
    const name = (element.name || '').toLowerCase();
    const placeholder = (element.getAttribute('placeholder') || '').toLowerCase();
    const action = (element.form?.getAttribute('action') || '').toLowerCase();
    const className = typeof element.className === 'string' ? element.className.toLowerCase() : '';
    const id = (element.id || '').toLowerCase();
    if ((element.getAttribute('type') || '').toLowerCase() === 'search') return true;
    if (element.closest('[role="search"]')) return true;
    if (/\bsearch\b|\bresults\b/.test(action) && (name || placeholder || className.includes('search'))) return true;
    if (searchNames.has(name) && (action || placeholder.includes('search') || className.includes('search') || id.includes('search'))) return true;
    return false;
  };

  let urlValues = null;
  const isUrlPrefilled = (value) => {
    if (!value) return false;
    if (!urlValues) {
      try {
        urlValues = new Set([...new URLSearchParams(location.search).values()].filter(Boolean));
      } catch {
        urlValues = new Set();
      }
    }
    return urlValues.has(value);
  };

  for (const element of document.querySelectorAll('input, textarea, select, [contenteditable]')) {
    if (element.disabled || element.readOnly) continue;
    if (!isVisible(element)) continue;
    const isFormField = Boolean(element.name) || Boolean(element.form);

    if (element.tagName === 'INPUT') {
      if (!isFormField) continue; // app controls such as zoom, grid size, or search boxes
      const type = (element.getAttribute('type') || 'text').toLowerCase();
      if (ignoredInputTypes.has(type)) continue;
      if (element.value === (element.defaultValue || '')) continue;
      if (isUrlPrefilled(element.value) || isSearchNavigationField(element)) continue;
      return true;
    } else if (element.tagName === 'TEXTAREA') {
      if (element.value === (element.defaultValue || '')) continue;
      if (isUrlPrefilled(element.value) || isSearchNavigationField(element)) continue;
      return true;
    } else if (element.tagName === 'SELECT') {
      if (isFormField) {
        const options = Array.from(element.options || []);
        if (options.some((option) => option.selected !== option.defaultSelected)) return true;
      }
    } else if (element.isContentEditable) {
      if ((element.textContent || '').trim() !== '') return true;
    }
  }
  return false;
}

async function hasUnsavedFormInput(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: detectUnsavedFormInput,
    });
    return results?.[0]?.result === true;
  } catch {
    // Cannot script this tab (PDF viewer, error page, just-closed tab, etc.).
    // Treat it as protected rather than risking lost input.
    return true;
  }
}

async function mapPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }
  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, run));
  return results;
}

async function discardTabAndVerify(tabId) {
  let returned;
  try {
    returned = await chrome.tabs.discard(tabId);
  } catch {
    return null;
  }
  if (returned?.discarded) return returned;
  // Firefox may resolve tabs.discard() before the returned tab's discarded flag updates,
  // so verify the live tab state before deciding whether the discard succeeded.
  const targetId = returned?.id ?? tabId;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const fresh = await chrome.tabs.get(targetId).catch(() => null);
    if (fresh?.discarded) return fresh;
    if (returned && returned.discarded === false && attempt >= 1) break;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return null;
}

function emptySkipCounts() {
  return {
    active: 0, pinned: 0, audible: 0, whitelisted: 0, ignored: 0,
    form: 0, loading: 0, restricted: 0, grouped: 0, notIdle: 0, unavailable: 0,
  };
}

function makeResultShell(label, checked) {
  return { suspended: 0, alreadySuspended: 0, checked, skipped: emptySkipCounts(), items: [], label };
}

function emitProgress(payload) {
  chrome.runtime.sendMessage({ type: 'jobProgress', ...payload }).catch(() => {});
}

async function processCandidates(candidates, settings, options, result, progressCallback = null) {
  const total = candidates.length;
  let done = 0;
  const notify = (tabId, outcome, reason = null) => {
    done += 1;
    const payload = { tabId, outcome, reason, done, total, suspended: result.suspended, label: result.label };
    if (progressCallback) progressCallback(payload);
    if (options.emitLiveProgress) emitProgress(payload);
  };

  const eligible = [];
  const receipts = [];
  for (const tab of candidates) {
    const reason = getSkipReason(tab, settings, options);
    if (reason === 'discarded') {
      result.alreadySuspended += 1;
      result.items.push({ tabId: tab.id, outcome: 'already' });
      notify(tab.id, 'already');
    } else if (reason) {
      result.skipped[reason] = (result.skipped[reason] || 0) + 1;
      result.items.push({ tabId: tab.id, outcome: 'skipped', reason });
      notify(tab.id, 'skipped', reason);
    } else {
      eligible.push(tab);
    }
  }

  // Bounded concurrency keeps large manual suspends fast instead of one-by-one.
  await mapPool(eligible, 5, async (tab) => {
    if (await hasUnsavedFormInput(tab.id)) {
      result.skipped.form += 1;
      result.items.push({ tabId: tab.id, outcome: 'skipped', reason: 'form' });
      notify(tab.id, 'skipped', 'form');
      return;
    }
    try {
      const discarded = await discardTabAndVerify(tab.id);
      if (discarded) {
        result.suspended += 1;
        if (discarded.id !== tab.id) delete state.lastActive[tab.id];
        state.lastActive[discarded.id ?? tab.id] = Date.now();
        receipts.push({
          tabId: discarded.id ?? tab.id,
          oldTabId: tab.id,
          url: tab.url,
          domain: normalizeSiteDomain(tab.url),
          title: tab.title || '',
          scope: options.receiptScope || (options.manual ? 'all-inactive' : 'auto'),
          scopeLabel: options.receiptLabel || result.label || '',
          groupTitle: options.receiptGroupTitle || '',
          timeoutMinutes: effectiveTimeoutMinutes(settings, tab.url),
          at: Date.now(),
        });
        result.items.push({ tabId: tab.id, outcome: 'suspended' });
        notify(tab.id, 'suspended');
        return;
      }
    } catch {
      // Tab closed or Chrome refused to discard it; fall through to unavailable.
    }
    result.skipped.unavailable += 1;
    result.items.push({ tabId: tab.id, outcome: 'skipped', reason: 'unavailable' });
    notify(tab.id, 'skipped', 'unavailable');
  });

  if (receipts.length) await addSuspensionReceipts(receipts);
  if (result.suspended) schedulePersist(0);
  return result;
}

function pickReplacementTab(tabs, activeTab, excludedIds) {
  const others = tabs.filter((tab) =>
    tab.windowId === activeTab.windowId && !excludedIds.has(tab.id) && !tab.discarded);
  const score = (tab) => (isSuspendableUrl(tab.url) ? 0 : 2) + (tab.pinned ? 1 : 0);
  others.sort((a, b) => {
    const diff = score(a) - score(b);
    if (diff !== 0) return diff;
    return Math.abs(a.index - activeTab.index) - Math.abs(b.index - activeTab.index);
  });
  return others[0] || null;
}

async function runTrackedJob(label, resolver, options = {}) {
  if (activeJob) {
    return { suspended: 0, checked: 0, skipped: emptySkipCounts(), items: [], busy: true, error: 'Another suspend action is still running.' };
  }
  activeJob = { label };
  await refreshBadge().catch(() => {});
  let result = { suspended: 0, error: 'Suspend action did not complete.' };
  try {
    await stateReady;
    const settings = await getSettings();
    let tabs = await chrome.tabs.query({});
    syncActiveState(tabs, Date.now());
    let targets = await resolver(tabs);
    let switched = false;

    // "Suspend this site/group/selection" includes the tab you are viewing:
    // switch to a non-target tab first so the browser can discard it safely.
    if (options.includeActive) {
      const activeTabs = await chrome.tabs.query({ active: true }).catch(() => []);
      const activeTargets = targets.filter((tab) => activeTabs.some((active) => active.id === tab.id));
      if (activeTargets.length) {
        const targetIds = new Set(targets.map((tab) => tab.id));
        for (const activeTarget of activeTargets) {
          const replacement = pickReplacementTab(tabs, activeTarget, targetIds);
          if (replacement) {
            await chrome.tabs.update(replacement.id, { active: true });
            switched = true;
            await new Promise((resolve) => setTimeout(resolve, 80));
          }
        }
        if (switched) {
          tabs = await chrome.tabs.query({});
          syncActiveState(tabs, Date.now());
          targets = await resolver(tabs);
        }
      }
    }

    result = await processCandidates(targets, settings, {
      manual: true,
      allowActive: false,
      respectGroupIgnore: false, // manual group / selected-tab choices override the auto-suspend group preference
      emitLiveProgress: true,
      ...options,
    }, makeResultShell(label, targets.length));
    result.switched = switched;
  } finally {
    activeJob = null;
    flashSuspendedBadge(result.suspended || 0);
  }
  if (!result.error) {
    await showJobSummaryOverlay(result, options.overlay || {});
  }
  return result;
}

async function suspendEligibleTabs({ manual = false } = {}) {
  await stateReady;
  const settings = await getSettings();
  if (!settings.enabled && !manual) return { suspended: 0, checked: 0 };
  if (!manual && (await getPausedUntil())) return { suspended: 0, checked: 0, paused: true };

  if (manual) {
    return runTrackedJob('inactive tabs', (tabs) => tabs.filter((tab) => !tab.active && !tab.discarded), {
      manual: true,
      allowActive: false,
      respectGroupIgnore: false,
      receiptScope: 'all-inactive',
      receiptLabel: 'all inactive tabs',
      overlay: { kind: 'all-inactive' },
    });
  }

  const now = Date.now();
  const tabs = await chrome.tabs.query({});
  syncActiveState(tabs, now);
  const result = makeResultShell('inactive tabs', 0);
  const candidates = tabs
    .filter((tab) => isEligibleForSuspend(tab, settings, now, false))
    .sort((a, b) => (state.lastActive[a.id] ?? 0) - (state.lastActive[b.id] ?? 0));
  result.checked = candidates.length;
  await processCandidates(candidates, settings, {
    manual: false,
    allowActive: false,
    respectGroupIgnore: true,
    receiptScope: 'auto',
    receiptLabel: 'auto-suspend',
  }, result);
  return result;
}

async function suspendSingleTab(tabId) {
  await stateReady;
  const settings = await getSettings();
  const allTabs = await chrome.tabs.query({});
  syncActiveState(allTabs, Date.now());
  const target = allTabs.find((candidate) => candidate.id === tabId);
  const label = target?.title ? target.title.slice(0, 40) : 'this tab';
  const shell = makeResultShell(label, target ? 1 : 0);

  if (!target) {
    shell.skipped.unavailable = 1;
    shell.items.push({ tabId, outcome: 'skipped', reason: 'unavailable' });
    return { ...shell, error: 'That tab is no longer open.' };
  }
  shell.url = target.url;
  shell.domain = normalizeSiteDomain(target.url);
  if (target.discarded) {
    shell.alreadySuspended = 1;
    shell.items.push({ tabId, outcome: 'already' });
    return shell;
  }

  const staticReason = getSkipReason(target, settings, { manual: true, allowActive: true, respectGroupIgnore: false });
  if (staticReason) {
    shell.skipped[staticReason] = (shell.skipped[staticReason] || 0) + 1;
    shell.items.push({ tabId, outcome: 'skipped', reason: staticReason });
    shell.primaryReason = staticReason;
    return shell;
  }
  if (await hasUnsavedFormInput(target.id)) {
    shell.skipped.form = 1;
    shell.items.push({ tabId, outcome: 'skipped', reason: 'form' });
    shell.primaryReason = 'form';
    return shell;
  }

  let switched = false;
  if (target.active) {
    const replacement = pickReplacementTab(allTabs, target, new Set([target.id]));
    if (!replacement) {
      shell.skipped.active = 1;
      shell.primaryReason = 'active';
      shell.items.push({ tabId, outcome: 'skipped', reason: 'active' });
      shell.switched = false;
      return shell;
    }
    await chrome.tabs.update(replacement.id, { active: true });
    switched = true;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }

  try {
    const discarded = await discardTabAndVerify(target.id);
    if (discarded) {
      shell.suspended = 1;
      state.lastActive[target.id] = Date.now();
      schedulePersist(0);
      shell.items.push({ tabId, outcome: 'suspended' });
      shell.switched = switched;
      await addSuspensionReceipts([{
        tabId: discarded.id ?? target.id,
        oldTabId: target.id,
        url: target.url,
        domain: normalizeSiteDomain(target.url),
        title: target.title || '',
        scope: 'tab',
        scopeLabel: 'this tab',
        groupTitle: '',
        timeoutMinutes: effectiveTimeoutMinutes(settings, target.url),
        at: Date.now(),
      }]);
      return shell;
    }
  } catch {
    // Fall through to unavailable.
  }
  shell.skipped.unavailable = 1;
  shell.items.push({ tabId, outcome: 'skipped', reason: 'unavailable' });
  shell.switched = switched;
  return shell;
}

async function autoCloseTabs(settings) {
  if (!settings.autoCloseEnabled) return 0;
  const now = Date.now();
  const tabs = await chrome.tabs.query({});
  const nonActiveCount = tabs.filter((tab) => !tab.active).length;
  const excess = nonActiveCount - settings.maxTabs;
  if (excess <= 0) return 0;

  const closable = tabs
    .filter((tab) => {
      if (!tab.discarded || tab.active || tab.pinned) return false;
      if (state.ignoredTabs[tab.id]) return false;
      if (settings.ignoreGroupedTabs && tab.groupId != null && tab.groupId !== -1) return false;
      if (isWhitelisted(tab.url, settings.whitelist)) return false;
      return now - (state.lastActive[tab.id] ?? now) >= settings.autoCloseMinutes * 60000;
    })
    .sort((a, b) => (state.lastActive[a.id] ?? 0) - (state.lastActive[b.id] ?? 0))
    .slice(0, excess);

  let closed = 0;
  for (const tab of closable) {
    try {
      await chrome.tabs.remove(tab.id);
      delete state.lastActive[tab.id];
      delete state.ignoredTabs[tab.id];
      closed += 1;
    } catch {
      // Already closed.
    }
  }
  if (closed) schedulePersist(0);
  return closed;
}

async function runCheck() {
  if (checking || activeJob) return;
  checking = true;
  try {
    await stateReady;
    const settings = await getSettings();
    if (!settings.enabled) return;
    if (await getPausedUntil()) return;
    await suspendEligibleTabs({ manual: false });
    await autoCloseTabs(settings);
    await persistState();
    scheduleBadgeRefresh();
  } catch (error) {
    console.error('Suspension check failed:', error);
  } finally {
    checking = false;
  }
}

/* ---------- Popup / options actions ---------- */

async function resolveCurrentTab(tabs) {
  if (tabs) return tabs;
  const [focusedActive] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  if (focusedActive) return focusedActive;
  const all = await chrome.tabs.query({});
  return all.find((candidate) => candidate.active) || null;
}

async function getGroupSummary(groupId) {
  if (groupId == null || groupId < 0 || !chrome.tabGroups?.get) return null;
  try {
    const group = await chrome.tabGroups.get(groupId);
    return { id: group.id, title: group.title || 'Tab group', color: group.color || 'grey' };
  } catch {
    return null;
  }
}

async function getStatus(tab) {
  await stateReady;
  const [settings, pausedUntil, tabs] = await Promise.all([
    getSettings(),
    getPausedUntil(),
    chrome.tabs.query({}),
  ]);
  const currentTab = tab || await resolveCurrentTab();
  const suspended = tabs.filter((candidate) => candidate.discarded).length;
  const siteRule = currentTab ? findSiteRule(settings.siteRules, currentTab.url) : null;
  const siteDomain = currentTab ? normalizeSiteDomain(currentTab.url) : '';
  const siteTabs = siteDomain ? tabs.filter((candidate) => normalizeSiteDomain(candidate.url) === siteDomain) : [];
  const currentGroupId = currentTab && currentTab.groupId != null && currentTab.groupId >= 0 ? currentTab.groupId : null;
  const groupInfo = currentGroupId != null ? await getGroupSummary(currentGroupId) : null;
  const groupTabs = currentGroupId != null ? tabs.filter((candidate) => candidate.groupId === currentGroupId) : [];
  const windowId = currentTab?.windowId;

  const groupList = chrome.tabGroups?.query
    ? await chrome.tabGroups.query(windowId != null ? { windowId } : {}).catch(() => [])
    : [];
  const groups = await Promise.all(groupList.map(async (group) => {
    const groupTabList = tabs.filter((candidate) => candidate.groupId === group.id);
    return {
      id: group.id,
      title: group.title || 'Tab group',
      color: group.color || 'grey',
      tabIds: groupTabList.map((tabItem) => tabItem.id),
      suspendedCount: groupTabList.filter((tabItem) => tabItem.discarded).length,
    };
  }));

  return {
    totalTabs: tabs.length,
    suspendedTabs: suspended,
    enabled: settings.enabled,
    paused: pausedUntil > 0,
    pausedUntil,
    busy: Boolean(activeJob),
    currentUrl: currentTab?.url || '',
    currentTitle: currentTab?.title || '',
    currentTabId: currentTab?.id ?? null,
    currentDiscarded: Boolean(currentTab?.discarded),
    currentPinned: Boolean(currentTab?.pinned),
    currentAudible: Boolean(currentTab?.audible),
    currentGroupId,
    currentGroupTitle: groupInfo?.title || '',
    currentGroupColor: groupInfo?.color || '',
    currentGroupTabCount: groupTabs.length,
    currentGroupSuspendableCount: groupTabs.filter((candidate) => !candidate.active && !candidate.discarded && isSuspendableUrl(candidate.url)).length,
    currentWhitelisted: currentTab ? isWhitelisted(currentTab.url, settings.whitelist) : false,
    currentIgnored: currentTab ? Boolean(state.ignoredTabs[currentTab.id]) : false,
    currentSiteDomain: siteRule?.domain || siteDomain,
    currentSiteDisabled: Boolean(siteRule),
    currentSiteTimeoutMinutes: siteRule?.timeoutMinutes || null,
    currentSiteTabCount: siteTabs.length,
    currentSiteSuspendableCount: siteTabs.filter((candidate) => !candidate.active && !candidate.discarded && isSuspendableUrl(candidate.url)).length,
    otherSiteSuspendableCount: siteDomain ? tabs.filter((candidate) => normalizeSiteDomain(candidate.url) !== siteDomain && !candidate.active && !candidate.discarded && isSuspendableUrl(candidate.url)).length : 0,
    effectiveTimeoutMinutes: currentTab ? effectiveTimeoutMinutes(settings, currentTab.url) : settings.timeoutMinutes,
    canSuspendNow: tabs.some((candidate) => !candidate.active && !candidate.discarded && isSuspendableUrl(candidate.url)),
    timeoutMinutes: settings.timeoutMinutes,
    groups,
  };
}

async function toggleSitePause(url) {
  const settings = await getSettings();
  const wasWhitelisted = isWhitelisted(url, settings.whitelist);
  const whitelist = wasWhitelisted
    ? removeSiteFromWhitelist(settings.whitelist, url)
    : addSiteToWhitelist(settings.whitelist, url);
  await saveSettings({ whitelist });
  const whitelisted = !wasWhitelisted;
  const domain = normalizeSiteDomain(url) || hostnameOf(url) || 'this site';
  await injectOverlayOnActiveTab({
    pill: whitelisted ? 'SITE PAUSED' : 'SITE RESUMED',
    domain,
    title: whitelisted ? 'Site paused' : 'Site protection removed',
    sub: whitelisted
      ? `Tabs on ${domain} will not be suspended. Turn off “Never suspend this site” to allow freezing again.`
      : `Tabs on ${domain} can be suspended again.`,
  }, { url });
  return { whitelisted };
}

async function saveSiteTimer(url, timeoutMinutes) {
  const domain = normalizeSiteDomain(url);
  if (!domain) return { error: 'This page cannot be used as a site timer.' };
  const settings = await getSettings();
  const siteRules = upsertSiteRule(settings.siteRules, domain, timeoutMinutes);
  await saveSettings({ siteRules });
  const rule = findSiteRule(siteRules, url);
  const minutes = rule?.timeoutMinutes || null;
  const protectedByWhitelist = isWhitelisted(url, settings.whitelist);
  await injectOverlayOnActiveTab({
    pill: 'CUSTOM TIMER',
    domain,
    title: 'Custom timer on',
    sub: `Tabs on ${domain} suspend after ${minutes} min idle (default ${settings.timeoutMinutes} min).${protectedByWhitelist ? ' Never-suspend still protects this site.' : ''}`,
  }, { url });
  return { domain, timeoutMinutes: minutes, siteRuleSet: true };
}

async function removeSiteTimer(url) {
  const domain = normalizeSiteDomain(url);
  if (!domain) return { error: 'This page cannot be used as a site timer.' };
  const settings = await getSettings();
  const siteRules = removeSiteRule(settings.siteRules, domain);
  await saveSettings({ siteRules });
  await injectOverlayOnActiveTab({
    pill: 'DEFAULT TIMER',
    domain,
    title: 'Custom timer off',
    sub: `Tabs on ${domain} use the default ${settings.timeoutMinutes} min timer again.`,
  }, { url });
  return { domain, removed: true, timeoutMinutes: null };
}

async function toggleSiteDisable(url) {
  const settings = await getSettings();
  const domain = normalizeSiteDomain(url);
  if (!domain) return { error: 'This page cannot be used as a site rule.' };
  const existing = findSiteRule(settings.siteRules, url);
  if (existing) {
    const removed = await removeSiteTimer(url);
    return { domain: removed.domain, disabled: false, timeoutMinutes: null };
  }
  const saved = await saveSiteTimer(url, SITE_RULE_DEFAULT_MINUTES);
  return { domain: saved.domain, disabled: true, timeoutMinutes: saved.timeoutMinutes };
}

async function toggleIgnoreTab(tabId) {
  await stateReady;
  if (state.ignoredTabs[tabId]) delete state.ignoredTabs[tabId];
  else state.ignoredTabs[tabId] = true;
  await persistState();
  return { ignored: Boolean(state.ignoredTabs[tabId]) };
}

async function pauseAutoSuspend(minutes = 60) {
  const duration = clampNumber(minutes, 60, 1, 1440);
  const pausedUntil = Date.now() + duration * 60000;
  await chrome.storage.local.set({ [PAUSED_UNTIL_KEY]: pausedUntil });
  return { pausedUntil };
}

async function resumeAutoSuspend() {
  await chrome.storage.local.remove(PAUSED_UNTIL_KEY);
  return { pausedUntil: 0 };
}

async function resetAllSettings() {
  await stateReady;
  state.lastActive = {};
  state.ignoredTabs = {};
  state.activeTabByWindow = {};
  await persistState();
  await chrome.storage.session.remove(RECEIPTS_KEY).catch(() => {});
  return { settings: await resetSettings() };
}

async function resolveMessageUrl(message) {
  if (message?.url) return message.url;
  const active = await resolveCurrentTab();
  return active?.url || '';
}

/* ---------- Context menu and commands ---------- */

async function createMenus() {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({ id: MENU.root, title: 'Tab Freezer', contexts: ['all'] });
  chrome.contextMenus.create({ id: MENU.tab, parentId: MENU.root, title: 'Suspend this tab', contexts: ['all'] });
  chrome.contextMenus.create({
    id: MENU.suspendSite,
    parentId: MENU.root,
    title: 'Suspend this site',
    contexts: ['all'],
    documentUrlPatterns: ['http://*/*', 'https://*/*'],
  });
  chrome.contextMenus.create({ id: MENU.suspend, parentId: MENU.root, title: 'Suspend all inactive tabs now', contexts: ['all'] });
  chrome.contextMenus.create({
    id: MENU.site,
    parentId: MENU.root,
    title: 'Toggle Never-suspend on this site',
    contexts: ['all'],
    documentUrlPatterns: ['http://*/*', 'https://*/*'],
  });
  chrome.contextMenus.create({
    id: MENU.ignore,
    parentId: MENU.root,
    title: 'Ignore / unignore this tab',
    contexts: ['all'],
    documentUrlPatterns: ['http://*/*', 'https://*/*'],
  });
  chrome.contextMenus.create({ id: 'ts-sep', parentId: MENU.root, type: 'separator', contexts: ['all'] });
  chrome.contextMenus.create({ id: MENU.options, parentId: MENU.root, title: 'Settings…', contexts: ['all'] });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU.tab) {
    const targetId = tab?.id;
    if (targetId != null) {
      void (async () => {
        const result = await runGuardedSingleTab(targetId);
        notifyActionResult(result, 'this tab');
      })();
    }
  } else if (info.menuItemId === MENU.suspendSite) {
    const url = tab?.url;
    if (url) {
      const domain = normalizeSiteDomain(url);
      if (domain) {
        void (async () => {
          const result = await runTrackedJob(domain, (tabs) => tabs.filter((item) => normalizeSiteDomain(item.url) === domain), {
            includeActive: true,
            receiptScope: 'site',
            receiptLabel: domain,
            overlay: { kind: 'site', domain, url },
          });
          notifyActionResult(result, domain);
        })();
      }
    }
  } else if (info.menuItemId === MENU.suspend) {
    void (async () => {
      const result = await suspendEligibleTabs({ manual: true });
      notifyActionResult(result, 'inactive tabs');
    })();
  } else if (info.menuItemId === MENU.site && tab?.url) {
    void toggleSitePause(tab.url);
  } else if (info.menuItemId === MENU.ignore && tab?.id != null) {
    void toggleIgnoreTab(tab.id);
  } else if (info.menuItemId === MENU.options) {
    void chrome.runtime.openOptionsPage();
  }
});

function notifyActionResult(result, label) {
  if (!result || result.busy) return;
  const title = result.suspended > 0
    ? `Tab Freezer — suspended ${result.suspended} tab${result.suspended === 1 ? '' : 's'} (${label})`
    : `Tab Freezer — 0 tabs suspended (${label})`;
  chrome.action.setTitle({ title }).catch(() => {});
}

chrome.commands.onCommand.addListener((command) => {
  if (command === 'suspend-inactive-tabs') {
    void suspendEligibleTabs({ manual: true });
  } else if (command === 'toggle-site-pause') {
    void chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
      if (tab?.url) return toggleSitePause(tab.url);
    });
  }
});

/* ---------- Single-tab job with clean badge lifecycle ---------- */

async function runGuardedSingleTab(tabId) {
  if (activeJob) {
    return { suspended: 0, checked: 0, skipped: emptySkipCounts(), items: [], busy: true, error: 'Another suspend action is still running.' };
  }
  activeJob = { label: 'this tab' };
  await refreshBadge().catch(() => {});
  let result;
  try {
    result = await suspendSingleTab(tabId);
  } finally {
    activeJob = null;
    flashSuspendedBadge(result?.suspended || 0);
  }
  notifyActionResult(result, result.label || 'this tab');
  if (result?.suspended > 0) {
    const domain = result.domain || normalizeSiteDomain(result.url) || 'this tab';
    await injectOverlayOnActiveTab({
      pill: 'TAB SUSPENDED',
      domain,
      title: 'Tab frozen',
      sub: `${result.switched ? 'Switched to this tab first · ' : ''}click the frozen tab to reload it`,
    });
  } else if (result?.primaryReason === 'active') {
    await injectOverlayOnActiveTab({
      pill: 'NOTHING FROZEN',
      domain: result.domain || 'This tab',
      title: 'Open another tab first',
      sub: 'The browser cannot freeze the only active tab in this window.',
    });
  }
  return result;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case 'jobProgress':
        return { ok: true };
      case 'getStatus': {
        const tab = message.tabId != null ? await chrome.tabs.get(message.tabId).catch(() => null) : null;
        return getStatus(tab);
      }
      case 'suspendNow': {
        const result = await suspendEligibleTabs({ manual: true });
        notifyActionResult(result, 'inactive tabs');
        return result;
      }
      case 'suspendTab':
      case 'suspendCurrentTab': {
        let tabId = message.tabId;
        if (tabId == null) {
          const active = await resolveCurrentTab();
          tabId = active?.id;
        }
        if (tabId == null) return { suspended: 0, error: 'No current tab found.' };
        return runGuardedSingleTab(tabId);
      }
      case 'toggleSitePause':
        return toggleSitePause(message.url);
      case 'setEnabled': {
        const settings = await saveSettings({ enabled: Boolean(message.enabled) });
        return { enabled: settings.enabled };
      }
      case 'saveSiteRule': {
        const url = await resolveMessageUrl(message);
        return saveSiteTimer(url, message.timeoutMinutes);
      }
      case 'removeSiteRule': {
        const url = await resolveMessageUrl(message);
        return removeSiteTimer(url);
      }
      case 'suspendOtherSites': {
        const url = await resolveMessageUrl(message);
        const domain = normalizeSiteDomain(url);
        if (!domain) return { error: 'This page cannot be used as a site.' };
        const result = await runTrackedJob('other sites', (tabs) => tabs.filter((item) => normalizeSiteDomain(item.url) !== domain), {
          receiptScope: 'other-sites',
          receiptLabel: 'other sites',
          overlay: { kind: 'other-sites', keptDomain: domain },
        });
        notifyActionResult(result, 'other sites');
        return { ...result, keptDomain: domain };
      }
      case 'suspendSite': {
        const url = await resolveMessageUrl(message);
        const domain = normalizeSiteDomain(url);
        if (!domain) return { error: 'This page cannot be used as a site.' };
        const result = await runTrackedJob(domain, (tabs) => tabs.filter((item) => normalizeSiteDomain(item.url) === domain), {
          includeActive: true,
          receiptScope: 'site',
          receiptLabel: domain,
          overlay: { kind: 'site', domain, url },
        });
        notifyActionResult(result, domain);
        return { ...result, domain };
      }
      case 'suspendGroup': {
        let groupId = message.groupId;
        let groupTitle = '';
        if (groupId == null || groupId < 0) {
          const active = await resolveCurrentTab();
          groupId = active?.groupId;
        }
        if (groupId == null || groupId < 0) return { suspended: 0, error: 'The current tab is not in a tab group.' };
        const groupInfo = await getGroupSummary(groupId);
        groupTitle = groupInfo?.title || 'group';
        const label = groupTitle !== 'group' ? `group "${groupTitle}"` : 'tab group';
        const result = await runTrackedJob(label, (tabs) => tabs.filter((item) => item.groupId === groupId), {
          includeActive: true,
          receiptScope: 'group',
          receiptLabel: label,
          receiptGroupTitle: groupTitle,
          overlay: { kind: 'group', groupTitle },
        });
        notifyActionResult(result, label);
        return { ...result, groupId, groupTitle };
      }
      case 'suspendSelected': {
        const ids = Array.isArray(message.tabIds) ? [...new Set(message.tabIds.map(Number).filter(Number.isFinite))] : [];
        if (!ids.length) return { suspended: 0, checked: 0, skipped: emptySkipCounts(), items: [], error: 'No tabs selected.' };
        const idSet = new Set(ids);
        const result = await runTrackedJob(`${ids.length} selected`, (tabs) => tabs.filter((item) => idSet.has(item.id)), {
          includeActive: true,
          receiptScope: 'selected',
          receiptLabel: `${ids.length} selected tab${ids.length === 1 ? '' : 's'}`,
          overlay: { kind: 'selected' },
        });
        notifyActionResult(result, 'selected tabs');
        return result;
      }
      case 'toggleSiteDisable': {
        const url = await resolveMessageUrl(message);
        return toggleSiteDisable(url);
      }
      case 'toggleIgnore':
        return toggleIgnoreTab(message.tabId);
      case 'pause':
        return pauseAutoSuspend(message.minutes || 60);
      case 'resume':
        return resumeAutoSuspend();
      case 'resetSettings':
        return resetAllSettings();
      case 'openShortcuts': {
        const manifest = chrome.runtime.getManifest();
        const isFirefox = Boolean(manifest.browser_specific_settings?.gecko);
        await chrome.tabs.create({ url: isFirefox ? 'about:addons' : 'chrome://extensions/shortcuts' });
        return { ok: true };
      }
      default:
        return { error: `Unknown message: ${message?.type}` };
    }
  })()
    .then(sendResponse)
    .catch((error) => {
      console.error('Message failed:', error);
      sendResponse({ error: error.message || String(error) });
    });
  return true;
});

void ensureAlarm();
void createMenus();
void stateReady.then(() => refreshBadge()).catch(() => {});
