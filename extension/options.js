'use strict';

// Cross-browser API alias (Firefox `browser.*` vs Chromium `chrome.*`).
var chrome = globalThis.browser || globalThis.chrome;

const fields = {
  enabled: document.getElementById('enabled'),
  timeoutMinutes: document.getElementById('timeout-minutes'),
  whitelist: document.getElementById('whitelist'),
  autoCloseEnabled: document.getElementById('auto-close-enabled'),
  autoCloseMinutes: document.getElementById('auto-close-minutes'),
  maxTabs: document.getElementById('max-tabs'),
  ignoreGroupedTabs: document.getElementById('ignore-grouped'),
};
const saveStatus = document.getElementById('save-status');
const pauseStatus = document.getElementById('pause-status');
const pauseButton = document.getElementById('pause-btn');
const resumeButton = document.getElementById('resume-btn');
const shortcutsButton = document.getElementById('shortcuts-btn');
const resetButton = document.getElementById('reset-btn');
const siteRulesList = document.getElementById('site-rules-list');
const siteRuleDomain = document.getElementById('site-rule-domain');
const siteRuleMinutes = document.getElementById('site-rule-minutes');
const siteRuleAdd = document.getElementById('site-rule-add');

let saveStatusTimer = null;
let currentSiteRules = [];

function flashSaved(message = 'Saved') {
  saveStatus.textContent = message;
  clearTimeout(saveStatusTimer);
  saveStatusTimer = setTimeout(() => { saveStatus.textContent = ''; }, 1800);
}

function fill(settings) {
  fields.enabled.checked = settings.enabled;
  fields.timeoutMinutes.value = settings.timeoutMinutes;
  fields.whitelist.value = settings.whitelist;
  fields.autoCloseEnabled.checked = settings.autoCloseEnabled;
  fields.autoCloseMinutes.value = settings.autoCloseMinutes;
  fields.maxTabs.value = settings.maxTabs;
  fields.ignoreGroupedTabs.checked = settings.ignoreGroupedTabs;
  currentSiteRules = normalizeSiteRules(settings.siteRules);
  renderSiteRules();
  updateAutoCloseFields();
}

function renderSiteRules() {
  siteRulesList.replaceChildren();
  if (!currentSiteRules.length) {
    const empty = document.createElement('p');
    empty.className = 'help';
    empty.textContent = 'No site rules yet. Add one below or use “Disable this site” in the popup.';
    siteRulesList.appendChild(empty);
    return;
  }

  for (const rule of currentSiteRules) {
    const row = document.createElement('div');
    row.className = 'site-rule';

    const name = document.createElement('span');
    name.className = 'site-rule-name';
    name.textContent = rule.domain;

    const field = document.createElement('span');
    field.className = 'field';
    const minutes = document.createElement('input');
    minutes.type = 'number';
    minutes.min = '1';
    minutes.max = '1440';
    minutes.step = '1';
    minutes.inputMode = 'numeric';
    minutes.value = String(rule.timeoutMinutes);
    minutes.dataset.siteTimeout = rule.domain;
    minutes.setAttribute('aria-label', `Suspend ${rule.domain} after minutes`);
    const unit = document.createElement('span');
    unit.className = 'unit';
    unit.textContent = 'min';
    field.append(minutes, unit);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'danger';
    remove.textContent = 'Remove';
    remove.dataset.siteRemove = rule.domain;

    row.append(name, field, remove);
    siteRulesList.appendChild(row);
  }
}

function updateAutoCloseFields() {
  const disabled = !fields.autoCloseEnabled.checked;
  fields.autoCloseMinutes.disabled = disabled;
  fields.maxTabs.disabled = disabled;
}

async function savePatch(patch, message = 'Saved') {
  try {
    const settings = await saveSettings(patch);
    fill(settings);
    flashSaved(message);
  } catch (error) {
    console.error(error);
    flashSaved('Could not save settings');
  }
}

async function refreshPauseStatus() {
  const pausedUntil = await getPausedUntil();
  if (pausedUntil) {
    pauseStatus.textContent = `Paused until ${formatClock(pausedUntil)} (${formatDuration(pausedUntil - Date.now())} left).`;
    pauseButton.hidden = true;
    resumeButton.hidden = false;
  } else {
    pauseStatus.textContent = 'Not paused.';
    pauseButton.hidden = false;
    resumeButton.hidden = true;
  }
}

async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (response?.error) throw new Error(response.error);
  return response;
}

fields.enabled.addEventListener('change', () => savePatch({ enabled: fields.enabled.checked }));
fields.timeoutMinutes.addEventListener('change', () => savePatch({ timeoutMinutes: Number(fields.timeoutMinutes.value) }));
fields.whitelist.addEventListener('change', () => savePatch({ whitelist: fields.whitelist.value }));
fields.autoCloseEnabled.addEventListener('change', () => savePatch({ autoCloseEnabled: fields.autoCloseEnabled.checked }));
fields.autoCloseMinutes.addEventListener('change', () => savePatch({ autoCloseMinutes: Number(fields.autoCloseMinutes.value) }));
fields.maxTabs.addEventListener('change', () => savePatch({ maxTabs: Number(fields.maxTabs.value) }));
fields.ignoreGroupedTabs.addEventListener('change', () => savePatch({ ignoreGroupedTabs: fields.ignoreGroupedTabs.checked }));

siteRulesList.addEventListener('change', (event) => {
  const domain = event.target.dataset.siteTimeout;
  if (!domain) return;
  const timeoutMinutes = clampNumber(event.target.value, SITE_RULE_DEFAULT_MINUTES, 1, 1440);
  const siteRules = upsertSiteRule(currentSiteRules, domain, timeoutMinutes);
  void savePatch({ siteRules }, `${domain}: ${timeoutMinutes} min`);
});

siteRulesList.addEventListener('click', (event) => {
  const domain = event.target.dataset.siteRemove;
  if (!domain) return;
  void savePatch({ siteRules: removeSiteRule(currentSiteRules, domain) }, `${domain} removed`);
});

siteRuleAdd.addEventListener('click', () => {
  const domain = normalizeSiteDomain(siteRuleDomain.value);
  if (!domain) {
    flashSaved('Enter a valid site or URL');
    return;
  }
  const timeoutMinutes = clampNumber(siteRuleMinutes.value, SITE_RULE_DEFAULT_MINUTES, 1, 1440);
  const siteRules = upsertSiteRule(currentSiteRules, domain, timeoutMinutes);
  siteRuleDomain.value = '';
  siteRuleMinutes.value = String(SITE_RULE_DEFAULT_MINUTES);
  void savePatch({ siteRules }, `${domain} added`);
});

pauseButton.addEventListener('click', async () => {
  try {
    await send({ type: 'pause', minutes: 60 });
    await refreshPauseStatus();
    flashSaved('Auto-suspend paused for 1 hour');
  } catch (error) {
    console.error(error);
    flashSaved('Could not pause auto-suspend');
  }
});

resumeButton.addEventListener('click', async () => {
  try {
    await send({ type: 'resume' });
    await refreshPauseStatus();
    flashSaved('Auto-suspend resumed');
  } catch (error) {
    console.error(error);
    flashSaved('Could not resume auto-suspend');
  }
});

shortcutsButton.addEventListener('click', () => {
  send({ type: 'openShortcuts' }).catch(console.error);
});

resetButton.addEventListener('click', async () => {
  if (!window.confirm('Reset all Tab Freezer settings to their defaults?')) return;
  try {
    const response = await send({ type: 'resetSettings' });
    fill(normalizeSettings(response.settings));
    await refreshPauseStatus();
    flashSaved('Settings reset to defaults');
  } catch (error) {
    console.error(error);
    flashSaved('Could not reset settings');
  }
});

(async () => {
  fill(await getSettings());
  await refreshPauseStatus();
})().catch((error) => {
  console.error(error);
  flashSaved('Could not load settings');
});
