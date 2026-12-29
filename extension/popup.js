'use strict';

// Cross-browser API alias (Firefox `browser.*` vs Chromium `chrome.*`).
var chrome = globalThis.browser || globalThis.chrome;

const statusEl = document.getElementById('status');
const detailEl = document.getElementById('detail');
const dotEl = document.getElementById('status-dot');
const feedbackEl = document.getElementById('feedback');
const autoSwitch = document.getElementById('auto-enabled');
const autoLabel = document.getElementById('auto-label');
const resumeButton = document.getElementById('resume-auto');
const suspendButton = document.getElementById('suspend-now');
const tabSuspendButton = document.getElementById('tab-suspend');
const siteSuspendButton = document.getElementById('site-suspend');
const groupSuspendButton = document.getElementById('group-suspend');
const otherSitesButton = document.getElementById('other-sites-suspend');
const siteRulesSection = document.getElementById('site-rules-section');
const domainBadge = document.getElementById('site-domain-badge');
const siteRuleSummary = document.getElementById('site-rule-summary');
const protectRow = document.getElementById('protect-row');
const siteButton = document.getElementById('site-toggle'); // Never-suspend switch
const protectSub = document.getElementById('protect-sub');
const timerRow = document.getElementById('timer-row');
const siteDisableButton = document.getElementById('site-disable'); // Custom timer switch
const timerSub = document.getElementById('timer-sub');
const timerEditor = document.getElementById('site-timer-editor');
const timerInput = document.getElementById('site-timer-minutes');
const timerSaveButton = document.getElementById('site-timer-save');
const whitelistOverrideNote = document.getElementById('whitelist-override-note');
const settingsButton = document.getElementById('open-settings');
const tabsPanel = document.getElementById('tabs-panel');
const panelSummary = document.getElementById('panel-summary');
const panelContainer = document.getElementById('panel-container');

const REASON_LABELS = {
  active: 'active',
  pinned: 'pinned',
  audible: 'playing audio',
  whitelisted: 'on Never-suspend list',
  ignored: 'ignored',
  form: 'unsaved form input',
  loading: 'still loading',
  restricted: 'protected page',
  grouped: 'in a protected group',
  notIdle: 'not idle yet',
  unavailable: 'unavailable',
};

const SHORT_REASON = {
  active: 'Active',
  pinned: 'Pinned',
  audible: 'Audio',
  whitelisted: 'Never-suspend',
  ignored: 'Ignored',
  form: 'Form input',
  loading: 'Loading',
  restricted: 'Protected',
  grouped: 'Group rule',
  notIdle: 'Idle wait',
  unavailable: 'Unavailable',
};

const GROUP_COLORS = {
  grey: '#5f6368',
  blue: '#1a73e8',
  red: '#d93025',
  yellow: '#e37400',
  green: '#188038',
  pink: '#d01884',
  purple: '#a142f4',
  cyan: '#007b83',
  orange: '#fa903e',
};

let currentTab = null; // top-level binding; also kept for automation hooks
let lastStatus = null;
let windowTabs = [];
let busy = false;
let busyButton = null;
let panelBuilt = false;
let filterText = '';
let selectedIds = new Set();
let itemStates = new Map(); // tabId -> { outcome, reason }
let refreshTimer = null;

async function send(message) {
  return chrome.runtime.sendMessage(message);
}

function setFeedback(cls, text) {
  feedbackEl.hidden = false;
  feedbackEl.className = `feedback ${cls || ''}`.trim();
  feedbackEl.textContent = text;
}

function formatResultFeedback(result, targetLabel, { allowSwitch = false } = {}) {
  if (!result) return { cls: 'warn', text: 'No response from the extension background.' };
  if (result.busy) return { cls: 'warn', text: result.error || 'Another suspend action is still running.' };
  if (result.error && !result.items?.length) return { cls: 'warn', text: result.error };

  const skippedEntries = Object.entries(result.skipped || {}).filter(([key, count]) => key !== 'notIdle' && count > 0);
  const skippedTotal = skippedEntries.reduce((sum, [, count]) => sum + count, 0);
  const skippedText = skippedEntries.map(([key, count]) => `${count} ${REASON_LABELS[key] || key}`).join(', ');

  if (result.suspended === 0) {
    if (result.alreadySuspended > 0 && skippedTotal === 0) {
      const n = result.alreadySuspended;
      return { cls: 'ok', text: `Already suspended — ${n} tab${n === 1 ? ' is' : 's are'} already sleeping.` };
    }
    if (skippedTotal === 0) return { cls: 'warn', text: `0 tabs suspended for ${targetLabel} — no matching tabs.` };
    let hint = '';
    if ((result.skipped?.whitelisted || 0) > 0) hint = ' Turn off “Never suspend this site” above to allow suspension.';
    else if (allowSwitch && (result.skipped?.active || 0) > 0) hint = ' Open another tab first — the browser cannot freeze the only active tab.';
    return { cls: 'warn', text: `0 tabs suspended (${targetLabel}) · skipped: ${skippedText}.${hint}` };
  }

  const parts = [`Suspended ${result.suspended} tab${result.suspended === 1 ? '' : 's'} (${targetLabel})`];
  if (result.switched) parts.push('switched to another tab first');
  if (skippedText) parts.push(`skipped ${skippedText}`);
  if (result.alreadySuspended > 0) parts.push(`${result.alreadySuspended} already suspended`);
  return { cls: 'ok', text: `${parts.join(' · ')}.` };
}

function applyResultItems(result) {
  for (const item of result?.items || []) {
    itemStates.set(item.tabId, item);
    const cached = windowTabs.find((tab) => tab.id === item.tabId);
    if (cached && item.outcome === 'suspended') cached.discarded = true;
  }
}

function setActionContent(button, label, sub) {
  const labelEl = button.querySelector('.btn-label');
  const subEl = button.querySelector('.btn-sub');
  if (labelEl) labelEl.textContent = label;
  if (subEl) subEl.textContent = sub || '';
}

function setBusyButtons() {
  const controls = [
    autoSwitch, resumeButton, suspendButton, tabSuspendButton, siteSuspendButton,
    groupSuspendButton, otherSitesButton, siteButton, siteDisableButton,
    timerInput, timerSaveButton, settingsButton,
  ];
  for (const control of controls) control.disabled = busy;

  for (const id of ['select-shown', 'clear-selection', 'suspend-selected']) {
    const el = document.getElementById(id);
    if (el) el.disabled = busy || (id === 'suspend-selected' && selectedIds.size === 0);
  }

  if (busy && busyButton && !busyButton.hidden) {
    setActionContent(busyButton, 'Suspending…', 'Working…');
  }
}

async function runSuspendAction(button, progressText, targetLabel, pendingIds, message, options = {}) {
  if (busy) return;
  busy = true;
  busyButton = button;
  setBusyButtons();
  for (const id of pendingIds || []) itemStates.set(id, { tabId: id, outcome: 'pending' });
  setFeedback('busy', progressText);
  renderRows();

  try {
    const result = await send(message);
    applyResultItems(result);
    const formatted = formatResultFeedback(result, targetLabel, options);
    setFeedback(formatted.cls, formatted.text);
  } catch (error) {
    setFeedback('warn', `Could not suspend: ${error.message || error}`);
  } finally {
    busy = false;
    busyButton = null;
    for (const id of pendingIds || []) {
      if (itemStates.get(id)?.outcome === 'pending') itemStates.delete(id);
    }
    await refresh();
  }
}

async function runRuleAction(action, onSuccess, afterRefresh) {
  if (busy) return;
  busy = true;
  busyButton = null;
  setBusyButtons();
  let succeeded = false;
  let lastResult = null;
  try {
    const result = await action();
    if (result?.error) throw new Error(result.error);
    lastResult = result;
    if (onSuccess) onSuccess(result);
    succeeded = true;
  } catch (error) {
    setFeedback('warn', error.message || String(error));
  } finally {
    busy = false;
    await refresh();
  }
  if (succeeded && afterRefresh) afterRefresh(lastResult);
}

function render(status) {
  lastStatus = status;
  dotEl.className = 'dot';
  autoSwitch.setAttribute('aria-checked', String(Boolean(status.enabled)));

  const suspendedCount = status.suspendedTabs;
  const totalCount = status.totalTabs;

  if (!status.enabled) {
    statusEl.textContent = 'Auto-suspend is off';
    detailEl.textContent = `${suspendedCount} of ${totalCount} tabs suspended · use the buttons below to suspend manually.`;
    dotEl.classList.add('warn');
  } else if (status.paused) {
    statusEl.textContent = `Paused until ${formatClock(status.pausedUntil)}`;
    detailEl.textContent = `${suspendedCount} of ${totalCount} tabs suspended · auto-suspend resumes later or click Resume.`;
    dotEl.classList.add('warn');
  } else {
    statusEl.textContent = 'Auto-suspend is on';
    dotEl.classList.add('ok');
    let timerText = `default timer ${status.timeoutMinutes} min`;
    if (status.currentWhitelisted) timerText = 'this site: Never-suspend';
    else if (status.currentSiteTimeoutMinutes) timerText = `this site timer: ${status.currentSiteTimeoutMinutes} min`;
    detailEl.textContent = `${suspendedCount} of ${totalCount} tabs suspended · ${timerText}`;
  }
  resumeButton.hidden = !(status.enabled && status.paused);

  const currentUrl = currentTab?.url || status.currentUrl || '';
  const domain = normalizeSiteDomain(currentUrl);
  const hasHttpCurrent = /^https?:\/\//i.test(currentUrl) && Boolean(domain);
  const hasSite = Boolean(domain);

  setActionContent(suspendButton, 'Suspend all inactive tabs', 'All windows · shortcut Alt+S');
  suspendButton.title = 'Immediately suspend every inactive tab in all windows that is safe to suspend. Does not change timers. Shortcut: Alt+S.';
  suspendButton.dataset.enabled = 'true';

  tabSuspendButton.hidden = false;
  tabSuspendButton.dataset.enabled = String(hasHttpCurrent);
  setActionContent(
    tabSuspendButton,
    'Suspend this tab',
    hasHttpCurrent ? 'Switches to another tab first' : 'Browser pages cannot be suspended',
  );
  tabSuspendButton.title = hasHttpCurrent
    ? 'Suspend only the tab you are viewing right now. Tab Freezer switches to another open tab first so this one can be suspended.'
    : 'Browser internal pages cannot be suspended by extensions.';

  siteSuspendButton.hidden = !hasSite;
  siteSuspendButton.dataset.enabled = String(hasSite);
  setActionContent(
    siteSuspendButton,
    'Suspend this site',
    hasSite ? `${domain} · ${status.currentSiteTabCount} open` : 'Not a website',
  );
  siteSuspendButton.title = hasSite
    ? `Suspend every tab on ${domain} (and subdomains) right now, including the tab you are viewing — Tab Freezer switches to another tab first. One-time action; does not change timers.`
    : 'Current page is not a website.';

  const hasGroup = status.currentGroupId != null;
  const groupTitle = status.currentGroupTitle || 'Tab group';
  groupSuspendButton.hidden = !hasGroup;
  groupSuspendButton.dataset.enabled = String(hasGroup);
  setActionContent(
    groupSuspendButton,
    'Suspend this group',
    `${groupTitle} · ${status.currentGroupTabCount} tabs`,
  );
  groupSuspendButton.title = hasGroup
    ? `Group “${groupTitle}” — suspend every tab in this group right now, including the tab you are viewing (switches to another tab first). Does not change any settings.`
    : 'Current tab is not in a tab group.';

  otherSitesButton.hidden = !hasSite;
  otherSitesButton.dataset.enabled = String(hasSite);
  setActionContent(
    otherSitesButton,
    'Suspend other sites',
    hasSite ? `Keeps only ${domain}` : 'Not a website',
  );
  otherSitesButton.title = hasSite
    ? `Suspend inactive tabs everywhere EXCEPT ${domain}, leaving your current website alone.`
    : 'Current page is not a website.';

  const visibleTargets = [tabSuspendButton, siteSuspendButton, groupSuspendButton, otherSitesButton].filter((b) => !b.hidden);
  for (const btn of [tabSuspendButton, siteSuspendButton, groupSuspendButton, otherSitesButton]) btn.classList.remove('span-full');
  if (visibleTargets.length % 2 === 1) visibleTargets[visibleTargets.length - 1].classList.add('span-full');

  siteRulesSection.hidden = !hasSite;
  if (hasSite) {
    const hasRule = Boolean(status.currentSiteTimeoutMinutes);
    const ruleMinutes = status.currentSiteTimeoutMinutes || SITE_RULE_DEFAULT_MINUTES;
    domainBadge.textContent = domain;
    domainBadge.title = domain;

    if (status.currentWhitelisted) {
      siteRuleSummary.textContent = 'Protected by Never-suspend — Tab Freezer will never suspend tabs on this site.';
    } else if (hasRule) {
      siteRuleSummary.textContent = `Custom timer: suspends after ${ruleMinutes} min idle (default is ${status.timeoutMinutes} min).`;
    } else {
      siteRuleSummary.textContent = `Uses the default timer (${status.timeoutMinutes} min idle).`;
    }

    siteButton.setAttribute('aria-checked', String(Boolean(status.currentWhitelisted)));
    protectRow.classList.toggle('is-on', Boolean(status.currentWhitelisted));
    protectSub.textContent = status.currentWhitelisted
      ? 'On · in the Never-suspend list'
      : 'Off · can be suspended';

    siteDisableButton.setAttribute('aria-checked', String(hasRule));
    timerRow.classList.toggle('is-on', hasRule);
    timerSub.textContent = hasRule
      ? `On · ${ruleMinutes} min idle instead of ${status.timeoutMinutes} min`
      : `Off · uses default ${status.timeoutMinutes} min`;

    timerEditor.hidden = !hasRule;
    if (hasRule && timerInput.dataset.dirty !== 'true') timerInput.value = String(ruleMinutes);
    if (!hasRule) delete timerInput.dataset.dirty;
    whitelistOverrideNote.hidden = !(status.currentWhitelisted && hasRule);
  }

  panelSummary.textContent = `${suspendedCount} suspended`;
  setBusyButtons();
}

async function refresh() {
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    windowTabs = tabs;
    const ownUrl = chrome.runtime.getURL('popup.html');
    const active = tabs.find((tab) => tab.active);
    if (active && active.url !== ownUrl) {
      currentTab = active;
    } else {
      // Popup page opened directly as a tab (headless tests): use most recent content tab.
      const candidates = tabs.filter((tab) => tab.id !== active?.id && /^https?:\/\//i.test(tab.url || ''));
      candidates.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
      currentTab = candidates[0] || null;
    }

    const status = await send({ type: 'getStatus', tabId: currentTab?.id });
    render(status);
    renderRows();
  } catch (error) {
    console.error(error);
    statusEl.textContent = 'Could not load status';
    detailEl.textContent = 'Reload the extension in chrome://extensions.';
    dotEl.className = 'dot warn';
    busy = true;
    setBusyButtons();
  }
}

/* ---------- Lazy-built tab & group picker ---------- */

const GROUP_COLOR_FALLBACK = '#5f6368';

function buildPanel() {
  if (panelBuilt) return;
  panelBuilt = true;
  panelContainer.innerHTML = `
    <div class="panel-inner">
      <input id="tab-filter" class="panel-search" type="search" placeholder="Filter by website, title, or group…" aria-label="Filter tabs">
      <div id="chips-caption" class="picker-caption">Select a whole group:</div>
      <div id="group-chips" class="chips"></div>
      <div id="tabs-list" class="tabs-list" role="group" aria-label="Open tabs"></div>
      <div class="panel-actions">
        <button id="select-shown" class="mini-btn" type="button">Select shown</button>
        <button id="clear-selection" class="mini-btn" type="button">Clear</button>
        <button id="suspend-selected" type="button" disabled>Suspend selected</button>
      </div>
    </div>`;

  document.getElementById('tab-filter').addEventListener('input', (event) => {
    filterText = event.target.value.trim().toLowerCase();
    renderRows();
  });
  document.getElementById('select-shown').addEventListener('click', () => {
    const shown = getFilteredTabs();
    for (const tab of shown) selectedIds.add(tab.id);
    renderChips();
    renderRows();
    updateSelectedControls();
  });
  document.getElementById('clear-selection').addEventListener('click', () => {
    selectedIds.clear();
    renderChips();
    renderRows();
    updateSelectedControls();
  });
  document.getElementById('suspend-selected').addEventListener('click', () => {
    const ids = [...selectedIds];
    if (!ids.length) return;
    const label = `${ids.length} selected tab${ids.length === 1 ? '' : 's'}`;
    runSuspendAction(
      document.getElementById('suspend-selected'),
      `Suspending ${label}…`,
      label,
      ids,
      { type: 'suspendSelected', tabIds: ids },
      { allowSwitch: true },
    );
  });

  renderChips();
  renderRows();
  updateSelectedControls();
}

function getFilteredTabs() {
  const groupsById = new Map((lastStatus?.groups || []).map((group) => [group.id, group.title]));
  return windowTabs
    .filter((tab) => {
      if (!filterText) return true;
      const groupTitle = groupsById.get(tab.groupId) || '';
      return `${tab.title || ''} ${tab.url || ''} ${groupTitle}`.toLowerCase().includes(filterText);
    })
    .sort((a, b) => {
      const aGroup = a.groupId != null && a.groupId >= 0 ? a.groupId : 1e9;
      const bGroup = b.groupId != null && b.groupId >= 0 ? b.groupId : 1e9;
      if (aGroup !== bGroup) return aGroup - bGroup;
      return a.index - b.index;
    });
}

function renderChips() {
  const container = document.getElementById('group-chips');
  if (!container || !lastStatus?.groups) return;
  container.replaceChildren();
  const caption = document.getElementById('chips-caption');
  if (caption) caption.hidden = lastStatus.groups.length === 0;

  for (const group of lastStatus.groups) {
    const ids = group.tabIds || [];
    const allSelected = ids.length > 0 && ids.every((id) => selectedIds.has(id));
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `chip${allSelected ? ' selected' : ''}`;
    chip.title = `${allSelected ? 'Unselect' : 'Select'} group “${group.title}”`;

    const dot = document.createElement('span');
    dot.className = 'chip-dot';
    dot.style.background = GROUP_COLORS[group.color] || GROUP_COLOR_FALLBACK;
    chip.append(dot, document.createTextNode(`${group.title} (${ids.length})`));

    chip.addEventListener('click', () => {
      if (allSelected) ids.forEach((id) => selectedIds.delete(id));
      else ids.forEach((id) => selectedIds.add(id));
      renderChips();
      renderRows();
      updateSelectedControls();
    });
    container.append(chip);
  }
}

function getRowBadge(tab) {
  const tracked = itemStates.get(tab.id);
  if (tracked) {
    if (tracked.outcome === 'pending') return { text: 'Suspending…', cls: 'busy' };
    if ((tracked.outcome === 'suspended' || tracked.outcome === 'already') && tab.discarded) {
      return { text: 'Suspended', cls: 'ok' };
    }
    if (tracked.outcome === 'skipped' && !tab.discarded) {
      return {
        text: SHORT_REASON[tracked.reason] || 'Skipped',
        cls: 'warn',
        title: `Not suspended: ${REASON_LABELS[tracked.reason] || tracked.reason}`,
      };
    }
    if (!tab.discarded) itemStates.delete(tab.id);
  }
  if (tab.discarded) return { text: 'Suspended', cls: 'ok' };
  if (tab.active) return { text: 'Active', cls: '' };
  if (tab.pinned) return { text: 'Pinned', cls: '' };
  if (tab.audible) return { text: 'Audio', cls: '' };
  return { text: '', cls: '' };
}

function renderRows() {
  if (!panelBuilt) return;
  const list = document.getElementById('tabs-list');
  if (!list) return;
  const scrollTop = list.scrollTop;
  list.replaceChildren();

  const shown = getFilteredTabs();
  const liveIds = new Set(windowTabs.map((tab) => tab.id));
  for (const id of [...selectedIds]) if (!liveIds.has(id)) selectedIds.delete(id);

  if (!shown.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-list';
    empty.textContent = 'No tabs match.';
    list.append(empty);
  }

  for (const tab of shown) {
    const row = document.createElement('label');
    row.className = `tab-row${tab.discarded ? ' is-suspended' : ''}`;
    row.dataset.tabId = String(tab.id);

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.tabId = String(tab.id);
    checkbox.checked = selectedIds.has(tab.id);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedIds.add(tab.id);
      else selectedIds.delete(tab.id);
      renderChips();
      updateSelectedControls();
    });

    const title = document.createElement('span');
    title.className = 'tab-title';
    title.textContent = tab.title || tab.url || 'Untitled';
    title.title = tab.url || '';

    row.append(checkbox, title);
    const badgeInfo = getRowBadge(tab);
    if (badgeInfo.text) {
      const badge = document.createElement('span');
      badge.className = `badge ${badgeInfo.cls}`.trim();
      badge.textContent = badgeInfo.text;
      if (badgeInfo.title) badge.title = badgeInfo.title;
      row.append(badge);
    }
    list.append(row);
  }
  list.scrollTop = scrollTop;
  updateSelectedControls();
}

function updateSelectedControls() {
  const button = document.getElementById('suspend-selected');
  if (!button) return;
  button.textContent = selectedIds.size ? `Suspend selected (${selectedIds.size})` : 'Suspend selected';
  button.disabled = busy || selectedIds.size === 0;
}

tabsPanel.addEventListener('toggle', () => {
  if (tabsPanel.open) {
    buildPanel();
    renderRows();
  }
});

/* ---------- Live events while the popup is open ---------- */

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'jobProgress') return;
  itemStates.set(message.tabId, {
    tabId: message.tabId,
    outcome: message.outcome,
    reason: message.reason,
  });
  const cached = windowTabs.find((tab) => tab.id === message.tabId);
  if (cached && message.outcome !== 'skipped') cached.discarded = true;
  if (busy) {
    setFeedback('busy', `Suspending ${message.label}… ${message.done}/${message.total} (${message.suspended} suspended)`);
    renderRows();
  }
});

function scheduleRefresh() {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (!busy) refresh();
  }, 200);
}

chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.discarded !== undefined || changeInfo.url || changeInfo.title || changeInfo.status === 'complete') scheduleRefresh();
});
chrome.tabs.onActivated.addListener(scheduleRefresh);
chrome.tabs.onRemoved.addListener((tabId) => {
  selectedIds.delete(tabId);
  itemStates.delete(tabId);
  scheduleRefresh();
});
chrome.tabGroups?.onUpdated?.addListener(scheduleRefresh);
chrome.tabGroups?.onRemoved?.addListener(scheduleRefresh);
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === 'local' && (changes.settings || changes.pausedUntil)) scheduleRefresh();
});

/* ---------- Button actions ---------- */

autoSwitch.addEventListener('click', () => {
  if (!lastStatus) return;
  const nextEnabled = !lastStatus.enabled;
  runRuleAction(
    () => send({ type: 'setEnabled', enabled: nextEnabled }),
    () => {
      setFeedback(
        'ok',
        nextEnabled
          ? `Auto-suspend turned on. Tabs suspend after ${lastStatus.timeoutMinutes} min idle (unless protected).`
          : 'Auto-suspend turned off. Use “Suspend now” whenever you want to suspend tabs manually.',
      );
    },
  );
});

resumeButton.addEventListener('click', () => {
  runRuleAction(
    () => send({ type: 'resume' }),
    () => setFeedback('ok', 'Auto-suspend resumed.'),
  );
});

suspendButton.addEventListener('click', () => {
  const ids = windowTabs.filter((tab) => !tab.active && !tab.discarded).map((tab) => tab.id);
  runSuspendAction(suspendButton, 'Suspending inactive tabs…', 'all inactive tabs', ids, { type: 'suspendNow' });
});

tabSuspendButton.addEventListener('click', () => {
  const tabId = currentTab?.id || lastStatus?.currentTabId;
  if (!tabId) {
    setFeedback('warn', 'Could not find the current tab to suspend.');
    return;
  }
  runSuspendAction(
    tabSuspendButton,
    'Suspending this tab…',
    'this tab',
    [tabId],
    { type: 'suspendTab', tabId },
    { allowSwitch: true },
  );
});

siteSuspendButton.addEventListener('click', () => {
  const url = currentTab?.url || lastStatus?.currentUrl;
  const domain = normalizeSiteDomain(url);
  if (!domain) return;
  const ids = windowTabs.filter((tab) => normalizeSiteDomain(tab.url) === domain).map((tab) => tab.id);
  runSuspendAction(
    siteSuspendButton,
    `Suspending tabs on ${domain}…`,
    domain,
    ids,
    { type: 'suspendSite', url },
    { allowSwitch: true },
  );
});

groupSuspendButton.addEventListener('click', () => {
  if (lastStatus?.currentGroupId == null) return;
  const groupId = lastStatus.currentGroupId;
  const groupTitle = lastStatus.currentGroupTitle || 'this group';
  const label = groupTitle === 'Tab group' ? 'tab group' : `group “${groupTitle}”`;
  const ids = windowTabs.filter((tab) => tab.groupId === groupId).map((tab) => tab.id);
  runSuspendAction(
    groupSuspendButton,
    `Suspending ${label}…`,
    label,
    ids,
    { type: 'suspendGroup', groupId },
    { allowSwitch: true },
  );
});

otherSitesButton.addEventListener('click', () => {
  const url = currentTab?.url || lastStatus?.currentUrl;
  if (!url) return;
  const domain = normalizeSiteDomain(url);
  const ids = windowTabs
    .filter((tab) => normalizeSiteDomain(tab.url) !== domain && !tab.active && !tab.discarded)
    .map((tab) => tab.id);
  const label = domain ? `other sites (keeping ${domain})` : 'other sites';
  runSuspendAction(otherSitesButton, `Suspending ${label}…`, label, ids, { type: 'suspendOtherSites', url });
});

// Never-suspend switch
siteButton.addEventListener('click', async () => {
  const url = currentTab?.url || lastStatus?.currentUrl;
  if (busy || !url) return;
  await runRuleAction(
    () => send({ type: 'toggleSitePause', url }),
    (result) => {
      const domain = normalizeSiteDomain(url);
      setFeedback(
        'ok',
        result?.whitelisted
          ? `${domain} added to Never-suspend — Tab Freezer will not suspend its tabs.`
          : `${domain} removed from Never-suspend — its tabs can be suspended again.`,
      );
    },
  );
});

// Custom timer switch
siteDisableButton.addEventListener('click', async () => {
  const url = currentTab?.url || lastStatus?.currentUrl;
  if (busy || !url || !lastStatus) return;
  const domain = normalizeSiteDomain(url);
  const hadRule = Boolean(lastStatus.currentSiteTimeoutMinutes);
  delete timerInput.dataset.dirty;

  await runRuleAction(
    () => (hadRule
      ? send({ type: 'removeSiteRule', url })
      : send({ type: 'saveSiteRule', url, timeoutMinutes: SITE_RULE_DEFAULT_MINUTES })),
    () => {
      setFeedback(
        'ok',
        hadRule
          ? `Custom timer turned off for ${domain} — back to the default ${lastStatus.timeoutMinutes} min timer.`
          : `Custom timer turned on for ${domain} (${SITE_RULE_DEFAULT_MINUTES} min). Change the minutes below and click Save to adjust.`,
      );
    },
    () => {
      if (!hadRule) {
        timerInput.focus();
        timerInput.select();
      }
    },
  );
});

async function saveCustomTimer() {
  const url = currentTab?.url || lastStatus?.currentUrl;
  if (busy || !url) return;
  const value = Number(timerInput.value);
  if (!Number.isInteger(value) || value < 1 || value > 1440) {
    setFeedback('warn', 'Enter a whole number of minutes between 1 and 1440.');
    timerInput.focus();
    return;
  }
  delete timerInput.dataset.dirty;
  const domain = normalizeSiteDomain(url);
  await runRuleAction(
    () => send({ type: 'saveSiteRule', url, timeoutMinutes: value }),
    (result) => {
      let note = `Saved: ${domain} suspends after ${result.timeoutMinutes} min idle (includes subdomains).`;
      if (lastStatus?.currentWhitelisted) note += ' Never-suspend is still on, so tabs stay protected for now.';
      setFeedback('ok', note);
    },
  );
}

timerSaveButton.addEventListener('click', saveCustomTimer);
timerInput.addEventListener('input', () => { timerInput.dataset.dirty = 'true'; });
timerInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    saveCustomTimer();
  }
});

settingsButton.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

autoLabel.addEventListener('click', () => {
  if (!autoSwitch.disabled) autoSwitch.click();
});

refresh();
