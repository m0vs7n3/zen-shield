"use strict";

const CONFIG_KEY = "config";
const CONFIG_SCHEMA = 3;
const IDLE_ALARM = "zen-slim-idle-tick";
const IDLE_PERIOD_MINUTES = 5;
const MIN_IDLE_MINUTES = 15;
const MAX_IDLE_MINUTES = 720;

const DEFAULT_CONFIG = {
  schema: CONFIG_SCHEMA,
  enabled: true,
  autoDiscardHidden: true,
  idleHiddenMinutes: 60,
  protectPinned: true,
  protectAudible: true,
  allowlistHosts: [],
};

let config = { ...DEFAULT_CONFIG, allowlistHosts: [] };
let lastAction = null;

function ok(data) {
  return { ok: true, data };
}

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function clampMinutes(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_CONFIG.idleHiddenMinutes;
  }
  return Math.min(MAX_IDLE_MINUTES, Math.max(MIN_IDLE_MINUTES, Math.round(value)));
}

function normalizeHostEntry(entry) {
  if (typeof entry !== "string") return null;
  let s = entry.trim().toLowerCase();
  if (!s) return null;
  if (s.includes("://")) {
    try {
      s = new URL(s).hostname.toLowerCase();
    } catch (_e) {
      return null;
    }
  } else {
    s = s.split("/")[0];
    if (s.startsWith("*.")) s = s.slice(2);
    while (s.startsWith(".")) s = s.slice(1);
    s = s.replace(/\.$/, "");
    const colons = (s.match(/:/g) || []).length;
    if (colons === 1) {
      s = s.split(":")[0];
    }
  }
  if (!s || s.length > 253 || s.includes("..")) return null;
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(s)) return null;
  return s;
}

function sanitizeAllowlist(raw) {
  let entries = [];
  if (Array.isArray(raw)) {
    entries = raw;
  } else if (typeof raw === "string") {
    entries = raw.split(/[\n,]/);
  }
  const out = [];
  const seen = new Set();
  for (const entry of entries) {
    const host = normalizeHostEntry(entry);
    if (host && !seen.has(host)) {
      seen.add(host);
      out.push(host);
    }
    if (out.length >= 500) break;
  }
  return out;
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};

  const enabled = typeof src.enabled === "boolean" ? src.enabled : true;
  const autoDiscardHidden =
    typeof src.autoDiscardHidden === "boolean" ? src.autoDiscardHidden : true;

  let minutes = DEFAULT_CONFIG.idleHiddenMinutes;
  if (src.idleHiddenMinutes !== undefined) {
    minutes = clampMinutes(src.idleHiddenMinutes);
  } else if (typeof src.hidden_ws_idle_secs === "number") {
    // Migrate the old schema-1 idle-seconds field.
    minutes = clampMinutes(src.hidden_ws_idle_secs / 60);
  }

  const protectPinned =
    typeof src.protectPinned === "boolean"
      ? src.protectPinned
      : typeof src.protect_pinned === "boolean"
        ? src.protect_pinned
        : true;
  const protectAudible =
    typeof src.protectAudible === "boolean" ? src.protectAudible : true;

  let allowlistSource = [];
  if (Array.isArray(src.allowlistHosts)) {
    allowlistSource = src.allowlistHosts;
  } else if (Array.isArray(src.allowlist_hosts)) {
    allowlistSource = src.allowlist_hosts;
  } else if (typeof src.allowlistHosts === "string") {
    allowlistSource = src.allowlistHosts;
  }

  return {
    schema: CONFIG_SCHEMA,
    enabled,
    autoDiscardHidden,
    idleHiddenMinutes: minutes,
    protectPinned,
    protectAudible,
    allowlistHosts: sanitizeAllowlist(allowlistSource),
  };
}

function configSnapshot() {
  return { ...config, allowlistHosts: config.allowlistHosts.slice() };
}

function isHttpUrl(url) {
  const lower = String(url || "").toLowerCase();
  return lower.startsWith("http://") || lower.startsWith("https://");
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch (_e) {
    return "";
  }
}

function isAllowlisted(url, allowlist) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) return false;
  const host = hostOf(url);
  if (!host) return false;
  return allowlist.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

function isEligibleTab(tab, cfg) {
  if (!tab || typeof tab.id !== "number") return false;
  if (tab.active === true) return false;
  if (tab.discarded === true) return false;
  if (cfg.protectPinned && tab.pinned === true) return false;
  if (cfg.protectAudible && tab.audible === true) return false;
  if (!isHttpUrl(tab.url)) return false;
  if (isAllowlisted(tab.url, cfg.allowlistHosts)) return false;
  return true;
}

async function discardTabs(ids) {
  const unique = [];
  for (const id of ids) {
    if (Number.isInteger(id) && !unique.includes(id)) unique.push(id);
  }
  let freed = 0;
  for (const id of unique) {
    try {
      await browser.tabs.discard(id);
      freed += 1;
    } catch (_e) {
      // Tab may have become active or closed concurrently.
    }
  }
  return freed;
}

async function updateBadge() {
  let tabs = [];
  try {
    tabs = await browser.tabs.query({});
  } catch (_e) {
    tabs = [];
  }
  const list = Array.isArray(tabs) ? tabs : [];
  const sleeping = list.filter((t) => t && t.discarded === true).length;
  try {
    await browser.browserAction.setBadgeText({
      text: sleeping > 0 ? String(sleeping) : "",
    });
    if (
      browser.browserAction.setBadgeBackgroundColor &&
      typeof browser.browserAction.setBadgeBackgroundColor === "function"
    ) {
      await browser.browserAction.setBadgeBackgroundColor({ color: "#047857" });
    }
  } catch (_e) {
    // Badge API is best-effort.
  }
}

async function buildState() {
  let tabs = [];
  try {
    tabs = await browser.tabs.query({});
  } catch (_e) {
    tabs = [];
  }
  const list = Array.isArray(tabs) ? tabs : [];
  const total = list.length;
  const sleeping = list.filter((t) => t && t.discarded === true).length;
  const eligible = list.filter((t) => isEligibleTab(t, config)).length;
  return {
    mode: "basic",
    enabled: config.enabled,
    config: configSnapshot(),
    tabs: { total, sleeping, eligible },
    lastAction: lastAction ? { ...lastAction } : null,
  };
}

async function syncAlarm() {
  try {
    if (config.enabled && config.autoDiscardHidden) {
      await browser.alarms.create(IDLE_ALARM, {
        periodInMinutes: IDLE_PERIOD_MINUTES,
      });
    } else {
      await browser.alarms.clear(IDLE_ALARM);
    }
  } catch (_e) {
    // Alarms are best-effort.
  }
}

async function runIdleTick() {
  if (!(config.enabled && config.autoDiscardHidden)) {
    return 0;
  }
  let tabs = [];
  try {
    tabs = await browser.tabs.query({});
  } catch (_e) {
    return 0;
  }
  const now = Date.now();
  const thresholdMs = config.idleHiddenMinutes * 60000;
  const ids = [];
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    if (!isEligibleTab(tab, config)) continue;
    const lastAccessed = Number(tab.lastAccessed);
    if (!Number.isFinite(lastAccessed) || lastAccessed <= 0) continue;
    if (now - lastAccessed >= thresholdMs) {
      ids.push(tab.id);
    }
  }
  const freed = await discardTabs(ids);
  if (freed > 0) {
    lastAction = { kind: "idle", freed, at: now };
  }
  await updateBadge();
  return freed;
}

async function freezeTabs(kind) {
  let tabs = [];
  try {
    tabs = await browser.tabs.query({});
  } catch (_e) {
    return fail("tabs_unavailable", "Could not read open tabs");
  }
  const ids = [];
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    if (!isEligibleTab(tab, config)) continue;
    ids.push(tab.id);
  }
  const freed = await discardTabs(ids);
  lastAction = {
    kind,
    freed,
    at: Date.now(),
  };
  await updateBadge();
  return ok({ freed, mode: "basic" });
}

async function updateConfig(patch) {
  const merged =
    patch && typeof patch === "object" ? { ...config, ...patch } : config;
  const next = normalizeConfig(merged);
  try {
    await browser.storage.local.set({
      [CONFIG_KEY]: { ...next, allowlistHosts: next.allowlistHosts.slice() },
    });
  } catch (_e) {
    return fail("storage_failed", "Could not save settings");
  }
  config = next;
  await syncAlarm();
  await updateBadge();
  return ok({ config: configSnapshot() });
}

async function loadConfig() {
  let raw;
  try {
    const stored = await browser.storage.local.get(CONFIG_KEY);
    raw = stored ? stored[CONFIG_KEY] : undefined;
  } catch (_e) {
    config = normalizeConfig({});
    return;
  }
  const normalized = normalizeConfig(raw);
  config = normalized;
  if (raw !== undefined && JSON.stringify(raw) !== JSON.stringify(normalized)) {
    try {
      await browser.storage.local.set({ [CONFIG_KEY]: configSnapshot() });
    } catch (_e) {
      // Keep the validated in-memory config even if migration persistence fails.
    }
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
    return fail("bad_request", "Invalid request");
  }
  switch (msg.type) {
    case "getState": {
      return ok(await buildState());
    }
    case "updateConfig": {
      return updateConfig(msg.patch);
    }
    case "action": {
      if (msg.action === "freezeHidden") {
        return freezeTabs("freezeHidden");
      }
      if (msg.action === "freezeOther") {
        // Legacy wire alias: same background-tab eligibility.
        return freezeTabs("freezeOther");
      }
      return fail("unknown_action", "Unknown action");
    }
    case "retry": {
      return ok(await buildState());
    }
    default:
      return fail("unknown_message", "Unknown message type");
  }
}

async function init() {
  await loadConfig();
  await syncAlarm();
  await updateBadge();
}

browser.runtime.onMessage.addListener((msg) =>
  handleMessage(msg).catch(() => fail("internal_error", "Request failed"))
);

if (browser.alarms?.onAlarm?.addListener) {
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === IDLE_ALARM) {
      runIdleTick().catch(() => {
        // Ignore tick failures; state is refreshed on next alarm or popup open.
      });
    }
  });
}

function scheduleBadgeRefresh() {
  updateBadge().catch(() => {
    // Best-effort.
  });
}

if (browser.tabs?.onActivated?.addListener) {
  browser.tabs.onActivated.addListener(scheduleBadgeRefresh);
}
if (browser.tabs?.onCreated?.addListener) {
  browser.tabs.onCreated.addListener(scheduleBadgeRefresh);
}
if (browser.tabs?.onRemoved?.addListener) {
  browser.tabs.onRemoved.addListener(scheduleBadgeRefresh);
}
if (browser.tabs?.onUpdated?.addListener) {
  browser.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (
      changeInfo &&
      (changeInfo.discarded !== undefined || changeInfo.status === "complete")
    ) {
      scheduleBadgeRefresh();
    }
  });
}

if (typeof globalThis !== "undefined") {
  globalThis.__zenSlimBackground = {
    normalizeConfig,
    sanitizeAllowlist,
    isEligibleTab,
    buildState,
  };
}

init().catch(() => {
  // Keep defaults; the next popup open reports the failure cleanly.
});
