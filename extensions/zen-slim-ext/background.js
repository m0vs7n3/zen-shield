"use strict";

const CONFIG_KEY = "config";
const CONFIG_SCHEMA = 2;
const IDLE_ALARM = "zen-slim-idle-tick";
const IDLE_PERIOD_MINUTES = 5;
const POWER_EXT_ID = "zen-slim-power@neonbrowser.org";
const POWER_TIMEOUT_MS = 400;
const POWER_COMPACT_TIMEOUT_MS = 15000;
const MIN_IDLE_MINUTES = 15;
const MAX_IDLE_MINUTES = 720;

const DEFAULT_CONFIG = {
  schema: CONFIG_SCHEMA,
  enabled: true,
  autoDiscardHidden: false,
  idleHiddenMinutes: 60,
  protectPinned: true,
  protectAudible: true,
  allowlistHosts: [],
};

let config = { ...DEFAULT_CONFIG, allowlistHosts: [] };
let powerStatus = {
  available: false,
  connected: false,
  error: null,
  memory: null,
};
let lastAction = null;
let compactInFlight = false;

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
    typeof src.autoDiscardHidden === "boolean" ? src.autoDiscardHidden : false;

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

function validatePowerMemory(mem) {
  if (!mem || typeof mem !== "object") return null;
  const pss = mem.browserPssMib;
  const avail = mem.availMib;
  const total = mem.totalMib;
  const processes = mem.processes;
  if (
    typeof pss !== "number" ||
    !Number.isFinite(pss) ||
    pss < 0 ||
    typeof avail !== "number" ||
    !Number.isFinite(avail) ||
    avail < 0 ||
    typeof total !== "number" ||
    !Number.isFinite(total) ||
    total < 0 ||
    typeof processes !== "number" ||
    !Number.isInteger(processes) ||
    processes < 0
  ) {
    return null;
  }
  return {
    browserPssMib: pss,
    availMib: avail,
    totalMib: total,
    processes,
  };
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("timeout"));
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function powerCall(message, timeoutMs = POWER_TIMEOUT_MS) {
  if (
    !browser.runtime ||
    typeof browser.runtime.sendMessage !== "function"
  ) {
    return null;
  }
  try {
    const resp = await withTimeout(
      browser.runtime.sendMessage(POWER_EXT_ID, message),
      timeoutMs
    );
    if (!resp || typeof resp !== "object" || resp.ok !== true) {
      return null;
    }
    return resp;
  } catch (_e) {
    return null;
  }
}

async function pushPowerPolicy() {
  await powerCall(
    { type: "powerPolicy", config: configSnapshot() },
    POWER_TIMEOUT_MS
  );
}

async function probePower() {
  const resp = await powerCall({ type: "powerState" });
  if (!resp || !resp.data || typeof resp.data !== "object") {
    powerStatus = {
      available: false,
      connected: false,
      error: null,
      memory: null,
    };
    return powerStatus;
  }
  const data = resp.data;
  if (data.error === "engine_unavailable") {
    powerStatus = {
      available: false,
      connected: false,
      error: "engine_unavailable",
      memory: null,
    };
    return powerStatus;
  }
  const memory = validatePowerMemory(data.memory);
  const connected = data.connected === true && memory !== null;
  const error =
    connected
      ? null
      : typeof data.error === "string" && data.error
        ? data.error
        : "Engine offline";
  powerStatus = {
    available: true,
    connected,
    error,
    memory: connected ? memory : null,
  };
  return powerStatus;
}

function powerPublic() {
  return {
    available: powerStatus.available,
    connected: powerStatus.connected,
    error: powerStatus.connected ? null : powerStatus.error,
    memory: powerStatus.connected ? { ...powerStatus.memory } : null,
  };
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
  const mode = powerStatus.available ? "power" : "basic";
  return {
    mode,
    config: configSnapshot(),
    tabs: { total, sleeping, eligible },
    power: powerPublic(),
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
  return ok({ freed, mode: powerStatus.available ? "power" : "basic" });
}

async function compactAction() {
  if (compactInFlight) {
    return fail("busy", "Memory compaction is already running");
  }
  compactInFlight = true;
  try {
    const status = await probePower();
    if (!status.available) {
      if (status.error === "engine_unavailable") {
        return fail("engine_unavailable", "Zen engine interface is unavailable");
      }
      return fail("power_unavailable", "Power companion is not installed");
    }
    if (!status.connected) {
      return fail("power_unavailable", "Native memory engine is offline");
    }
    const resp = await powerCall(
      { type: "powerCompact" },
      POWER_COMPACT_TIMEOUT_MS
    );
    if (
      !resp ||
      !resp.data ||
      typeof resp.data.freed !== "number" ||
      !Number.isFinite(resp.data.freed)
    ) {
      return fail("power_unavailable", "Native memory engine did not respond");
    }
    const freed = resp.data.freed;
    lastAction = { kind: "compact", freed, at: Date.now() };
    return ok({ freed, mode: "power" });
  } finally {
    compactInFlight = false;
  }
}

async function updateConfig(patch) {
  const merged =
    patch && typeof patch === "object" ? { ...config, ...patch } : config;
  const next = normalizeConfig(merged);
  try {
    await browser.storage.local.set({ [CONFIG_KEY]: { ...next, allowlistHosts: next.allowlistHosts.slice() } });
  } catch (_e) {
    return fail("storage_failed", "Could not save settings");
  }
  config = next;
  await syncAlarm();
  await updateBadge();
  pushPowerPolicy().catch(() => {
    // Companion may not be installed.
  });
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
      await browser.storage.local.set({
        [CONFIG_KEY]: configSnapshot(),
      });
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
      await probePower();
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
      if (msg.action === "compact") {
        return compactAction();
      }
      return fail("unknown_action", "Unknown action");
    }
    case "retry": {
      await probePower();
      return ok(await buildState());
    }
    default:
      return fail("unknown_message", "Unknown message type");
  }
}

async function handleExternalMessage(msg, sender) {
  if (!sender || sender.id !== POWER_EXT_ID) {
    return fail("forbidden", "Unauthorized sender");
  }
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
    return fail("bad_request", "Invalid request");
  }
  if (msg.type === "powerPolicyRequest") {
    return ok({ config: configSnapshot() });
  }
  return fail("unknown_message", "Unknown message type");
}

async function init() {
  await loadConfig();
  await syncAlarm();
  await probePower();
  await updateBadge();
  pushPowerPolicy().catch(() => {
    // Companion may not be installed.
  });
}

browser.runtime.onMessage.addListener((msg) =>
  handleMessage(msg).catch(() => fail("internal_error", "Request failed"))
);

if (browser.runtime.onMessageExternal?.addListener) {
  browser.runtime.onMessageExternal.addListener((msg, sender) =>
    handleExternalMessage(msg, sender).catch(() =>
      fail("internal_error", "Request failed")
    )
  );
}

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

init().catch(() => {
  powerStatus = {
    available: false,
    connected: false,
    error: null,
    memory: null,
  };
});
