'use strict';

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

chrome.runtime.onStartup.addListener(() => {
  void ensureAlarm();
  void createMenus();
});

chrome.runtime.onSuspend.addListener(() => {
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
      const discarded = await chrome.tabs.discard(tab.id);
      if (discarded?.discarded) {
        result.suspended += 1;
        if (discarded.id !== tab.id) delete state.lastActive[tab.id];
        state.lastActive[discarded.id ?? tab.id] = Date.now();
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

  if (result.suspended) schedulePersist(0);
  return result;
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
    const tabs = await chrome.tabs.query({});
    syncActiveState(tabs, Date.now());
    const targets = await resolver(tabs);
    result = await processCandidates(targets, settings, {
      manual: true,
      allowActive: false,
      respectGroupIgnore: false, // manual group / selected-tab choices override the auto-suspend group preference
      emitLiveProgress: true,
      ...options,
    }, makeResultShell(label, targets.length));
    return result;
  } finally {
    activeJob = null;
    flashSuspendedBadge(result.suspended || 0);
  }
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
  await processCandidates(candidates, settings, { manual: false, allowActive: false, respectGroupIgnore: true }, result);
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
    const others = allTabs.filter((candidate) => candidate.windowId === target.windowId && candidate.id !== target.id && !candidate.discarded);
    others.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? 1 : -1;
      return Math.abs(a.index - target.index) - Math.abs(b.index - target.index);
    });
    if (!others[0]) {
      shell.skipped.active = 1;
      shell.primaryReason = 'active';
      shell.items.push({ tabId, outcome: 'skipped', reason: 'active' });
      shell.switched = false;
      return shell;
    }
    await chrome.tabs.update(others[0].id, { active: true });
    switched = true;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }

  try {
    const discarded = await chrome.tabs.discard(target.id);
    if (discarded?.discarded) {
      shell.suspended = 1;
      state.lastActive[target.id] = Date.now();
      schedulePersist(0);
      shell.items.push({ tabId, outcome: 'suspended' });
      shell.switched = switched;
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
  return { whitelisted: !wasWhitelisted };
}

async function saveSiteTimer(url, timeoutMinutes) {
  const domain = normalizeSiteDomain(url);
  if (!domain) return { error: 'This page cannot be used as a site timer.' };
  const settings = await getSettings();
  const siteRules = upsertSiteRule(settings.siteRules, domain, timeoutMinutes);
  await saveSettings({ siteRules });
  const rule = findSiteRule(siteRules, url);
  return { domain, timeoutMinutes: rule?.timeoutMinutes || null, siteRuleSet: true };
}

async function removeSiteTimer(url) {
  const domain = normalizeSiteDomain(url);
  if (!domain) return { error: 'This page cannot be used as a site timer.' };
  const settings = await getSettings();
  const siteRules = removeSiteRule(settings.siteRules, domain);
  await saveSettings({ siteRules });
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
          const result = await runTrackedJob(domain, (tabs) => tabs.filter((item) => normalizeSiteDomain(item.url) === domain));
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
        const result = await runTrackedJob('other sites', (tabs) => tabs.filter((item) => normalizeSiteDomain(item.url) !== domain));
        notifyActionResult(result, 'other sites');
        return { ...result, keptDomain: domain };
      }
      case 'suspendSite': {
        const url = await resolveMessageUrl(message);
        const domain = normalizeSiteDomain(url);
        if (!domain) return { error: 'This page cannot be used as a site.' };
        const result = await runTrackedJob(domain, (tabs) => tabs.filter((item) => normalizeSiteDomain(item.url) === domain));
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
        const result = await runTrackedJob(label, (tabs) => tabs.filter((item) => item.groupId === groupId));
        notifyActionResult(result, label);
        return { ...result, groupId, groupTitle };
      }
      case 'suspendSelected': {
        const ids = Array.isArray(message.tabIds) ? [...new Set(message.tabIds.map(Number).filter(Number.isFinite))] : [];
        if (!ids.length) return { suspended: 0, checked: 0, skipped: emptySkipCounts(), items: [], error: 'No tabs selected.' };
        const idSet = new Set(ids);
        const result = await runTrackedJob(`${ids.length} selected`, (tabs) => tabs.filter((item) => idSet.has(item.id)));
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
      case 'openShortcuts':
        await chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
        return { ok: true };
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
