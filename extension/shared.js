'use strict';

// Firefox exposes the promise-based `browser` namespace; Chromium exposes `chrome`.
// This global alias lets every script use `await chrome.*` in both browsers.
var chrome = globalThis.browser || globalThis.chrome;

/*
 * Shared settings and whitelist helpers for Tab Freezer.
 * Loaded by the service worker (importScripts) and by the popup/options pages.
 */

const SETTINGS_KEY = 'settings';
const PAUSED_UNTIL_KEY = 'pausedUntil';
const SESSION_KEYS = {
  lastActive: 'lastActive',
  ignoredTabs: 'ignoredTabs',
  activeTabByWindow: 'activeTabByWindow',
};

// A new site rule starts at 10 minutes; edit it in the popup or in Settings at any time.
const SITE_RULE_DEFAULT_MINUTES = 10;
const MULTI_PART_TLDS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'net.nz', 'org.nz',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp',
  'co.kr', 'or.kr',
  'com.br', 'com.cn', 'com.mx', 'com.sg', 'com.tr', 'com.tw',
  'co.in', 'co.za', 'co.il',
]);

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  timeoutMinutes: 30,
  whitelist: [
    '*mail.google.com*',
    '*outlook.live.com*',
    '*mail.yahoo.com*',
    '*mail.aol.com*',
    '*icloud.com/mail*',
  ].join('\n'),
  siteRules: [],
  autoCloseEnabled: false,
  autoCloseMinutes: 60,
  maxTabs: 20,
  ignoreGroupedTabs: false,
});

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

/* ---------- Per-site suspend rules ---------- */

function normalizeSiteDomain(input) {
  let text = String(input || '').trim().toLowerCase();
  if (!text) return '';
  text = text.replace(/^\*+\.?/, '').replace(/^\/+/, '');
  if (!text) return '';

  let hostname;
  try {
    if (text.includes('://') || text.startsWith('//')) {
      const parsed = new URL(text.startsWith('//') ? `https:${text}` : text);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      hostname = parsed.hostname;
    } else {
      hostname = new URL(`https://${text}`).hostname;
    }
  } catch {
    return '';
  }

  hostname = hostname.replace(/\.$/, '');
  while (hostname.startsWith('www.')) hostname = hostname.slice(4);
  if (!hostname || hostname.startsWith('[') || hostname === 'localhost') return hostname;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return hostname;

  const parts = hostname.split('.').filter(Boolean);
  if (parts.length < 2) return hostname;
  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_TLDS.has(lastTwo)) {
    return parts.length >= 3 ? parts.slice(-3).join('.') : hostname;
  }
  return lastTwo;
}

function normalizeSiteRules(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const rules = [];
  for (const item of raw) {
    const domain = normalizeSiteDomain(item?.domain);
    if (!domain || seen.has(domain)) continue;
    seen.add(domain);
    rules.push({
      domain,
      timeoutMinutes: clampNumber(item.timeoutMinutes, SITE_RULE_DEFAULT_MINUTES, 1, 1440),
    });
  }
  return rules;
}

function findSiteRule(rules, url) {
  const domain = normalizeSiteDomain(url);
  if (!domain) return null;
  return (Array.isArray(rules) ? rules : []).find((rule) => rule.domain === domain) || null;
}

function upsertSiteRule(rules, input, timeoutMinutes) {
  const domain = normalizeSiteDomain(input);
  if (!domain) return normalizeSiteRules(rules);
  const next = normalizeSiteRules(rules).filter((rule) => rule.domain !== domain);
  next.push({ domain, timeoutMinutes: clampNumber(timeoutMinutes, SITE_RULE_DEFAULT_MINUTES, 1, 1440) });
  return next.sort((a, b) => a.domain.localeCompare(b.domain));
}

function removeSiteRule(rules, input) {
  const domain = normalizeSiteDomain(input);
  if (!domain) return normalizeSiteRules(rules);
  return normalizeSiteRules(rules).filter((rule) => rule.domain !== domain);
}

function effectiveTimeoutMinutes(settings, url) {
  return findSiteRule(settings?.siteRules, url)?.timeoutMinutes ?? settings?.timeoutMinutes ?? DEFAULT_SETTINGS.timeoutMinutes;
}

function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: source.enabled !== false,
    timeoutMinutes: clampNumber(source.timeoutMinutes, DEFAULT_SETTINGS.timeoutMinutes, 1, 1440),
    whitelist: typeof source.whitelist === 'string' ? source.whitelist : DEFAULT_SETTINGS.whitelist,
    siteRules: normalizeSiteRules(source.siteRules),
    autoCloseEnabled: source.autoCloseEnabled === true,
    autoCloseMinutes: clampNumber(source.autoCloseMinutes, DEFAULT_SETTINGS.autoCloseMinutes, 1, 10080),
    maxTabs: clampNumber(source.maxTabs, DEFAULT_SETTINGS.maxTabs, 1, 500),
    ignoreGroupedTabs: source.ignoreGroupedTabs === true,
  };
}

function cleanLegacyWhitelist(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.includes('examplesite.com') && !line.includes('examplesitesecond.com'))
    .join('\n');
}

async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  if (stored[SETTINGS_KEY]) return normalizeSettings(stored[SETTINGS_KEY]);

  // One-time migration from legacy per-key settings (read-only; keys stay for compatibility).
  const legacyKeys = [
    'store.tabSuspenderSettings.timeout',
    'store.tabSuspenderSettings.exceptionPatternsV2',
    'store.tabSuspenderSettings.active',
  ];
  const legacy = await chrome.storage.local.get(legacyKeys);
  const migrated = { ...DEFAULT_SETTINGS };
  const legacyTimeout = legacy['store.tabSuspenderSettings.timeout'];
  const legacyWhitelist = legacy['store.tabSuspenderSettings.exceptionPatternsV2'];
  const legacyActive = legacy['store.tabSuspenderSettings.active'];
  if (typeof legacyTimeout === 'number' && legacyTimeout > 0) {
    migrated.timeoutMinutes = clampNumber(legacyTimeout / 60, DEFAULT_SETTINGS.timeoutMinutes, 1, 1440);
  }
  if (typeof legacyWhitelist === 'string') migrated.whitelist = cleanLegacyWhitelist(legacyWhitelist);
  if (typeof legacyActive === 'boolean') migrated.enabled = legacyActive;

  const settings = normalizeSettings(migrated);
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  return settings;
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = normalizeSettings({ ...current, ...patch });
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

async function resetSettings() {
  const settings = { ...DEFAULT_SETTINGS };
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  await chrome.storage.local.remove(PAUSED_UNTIL_KEY);
  return settings;
}

async function getPausedUntil() {
  const stored = await chrome.storage.local.get(PAUSED_UNTIL_KEY);
  const value = Number(stored[PAUSED_UNTIL_KEY]);
  return Number.isFinite(value) && value > Date.now() ? value : 0;
}

/* ---------- Whitelist patterns ---------- */

function splitPatterns(text) {
  return String(text || '')
    .split(/[\n,]+/)
    .map((pattern) => pattern.trim())
    .filter(Boolean);
}

function patternToRegExp(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

function urlWithoutScheme(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.host + parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return '';
  }
}

function isWhitelisted(url, whitelist) {
  const target = urlWithoutScheme(url);
  if (!target) return false;
  return splitPatterns(whitelist).some((pattern) => {
    try {
      return patternToRegExp(pattern).test(target);
    } catch {
      return false;
    }
  });
}

function hostnameOf(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.hostname : '';
  } catch {
    return '';
  }
}

function addSiteToWhitelist(whitelist, url) {
  if (isWhitelisted(url, whitelist)) return whitelist;
  const hostname = hostnameOf(url);
  if (!hostname) return whitelist;
  return [...splitPatterns(whitelist), `*${hostname}*`].join('\n');
}

function removeSiteFromWhitelist(whitelist, url) {
  const target = urlWithoutScheme(url);
  if (!target) return whitelist;
  return splitPatterns(whitelist)
    .filter((pattern) => {
      try {
        return !patternToRegExp(pattern).test(target);
      } catch {
        return true;
      }
    })
    .join('\n');
}

/* ---------- Small formatting helpers ---------- */

function formatDuration(ms) {
  const minutes = Math.max(0, Math.ceil(ms / 60000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function formatClock(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

if (typeof module !== 'undefined') {
  module.exports = {
    DEFAULT_SETTINGS,
    SITE_RULE_DEFAULT_MINUTES,
    normalizeSettings,
    normalizeSiteDomain,
    normalizeSiteRules,
    findSiteRule,
    upsertSiteRule,
    removeSiteRule,
    effectiveTimeoutMinutes,
    patternToRegExp,
    splitPatterns,
    isWhitelisted,
    addSiteToWhitelist,
    removeSiteFromWhitelist,
    formatDuration,
  };
}
