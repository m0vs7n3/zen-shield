"use strict";

const HOST_NAME = "zen_slim_host";
const POWER_ALARM = "zen-slim-power-tick";
const POWER_CONFIG_KEY = "powerConfig";
const POWER_CONFIG_SCHEMA = 1;
const HOST_TIMEOUT_MS = 2000;
const MAX_PRESSURE_DISCARDS_PER_TICK = 4;
const TICK_PERIOD_MINUTES = 1;

const DEFAULT_POWER_CONFIG = {
  schema: POWER_CONFIG_SCHEMA,
  enabled: true,
  pssCeilingMib: 1200,
  minAvailRamMib: 2048,
};

let powerConfig = { ...DEFAULT_POWER_CONFIG };
let lastPressurePolicy = {
  protectPinned: true,
  protectAudible: true,
  allowlistHosts: [],
};

let port = null;
let pendingRequests = [];
let state = { connected: false, error: null, memory: null };

function ok(data) {
  return { ok: true, data };
}

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  return Math.min(max, Math.max(min, rounded));
}

function normalizePowerConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    schema: POWER_CONFIG_SCHEMA,
    enabled: typeof src.enabled === "boolean" ? src.enabled : true,
    pssCeilingMib: clampNumber(src.pssCeilingMib, 1200, 0, 1024 * 1024),
    minAvailRamMib: clampNumber(src.minAvailRamMib, 2048, 0, 1024 * 1024),
  };
}

function normalizeHostEntry(entry) {
  let s = String(entry || "").trim().toLowerCase();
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

function normalizePressureConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    pssCeilingMib: clampNumber(src.pssCeilingMib, powerConfig.pssCeilingMib, 0, 1024 * 1024),
    minAvailRamMib: clampNumber(src.minAvailRamMib, powerConfig.minAvailRamMib, 0, 1024 * 1024),
    protectPinned:
      typeof src.protectPinned === "boolean" ? src.protectPinned : lastPressurePolicy.protectPinned,
    protectAudible:
      typeof src.protectAudible === "boolean"
        ? src.protectAudible
        : lastPressurePolicy.protectAudible,
    allowlistHosts: Array.isArray(src.allowlistHosts)
      ? sanitizeAllowlist(src.allowlistHosts)
      : lastPressurePolicy.allowlistHosts.slice(),
  };
}

function tickPolicy() {
  return {
    pssCeilingMib: powerConfig.pssCeilingMib,
    minAvailRamMib: powerConfig.minAvailRamMib,
    protectPinned: lastPressurePolicy.protectPinned,
    protectAudible: lastPressurePolicy.protectAudible,
    allowlistHosts: lastPressurePolicy.allowlistHosts.slice(),
  };
}

function mapHostMemory(msg) {
  if (!msg || typeof msg !== "object") return null;
  const {
    browser_pss_mib: pss,
    avail_mib: avail,
    total_mib: total,
    processes,
  } = msg;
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

function clearMemory(errorMessage) {
  state = {
    connected: false,
    error: errorMessage || null,
    memory: null,
  };
}

function publicState() {
  const connected = Boolean(state.connected && state.memory);
  return {
    connected,
    error: state.error || null,
    memory: connected && state.memory ? { ...state.memory } : null,
  };
}

function rejectAllPending(message) {
  const entries = pendingRequests;
  pendingRequests = [];
  for (const entry of entries) {
    clearTimeout(entry.timer);
    entry.reject(new Error(message));
  }
}

function dropPort(message, disconnect) {
  const old = port;
  port = null;
  if (disconnect && old) {
    try {
      old.disconnect();
    } catch (_e) {
      // Ignore disconnect failures.
    }
  }
  rejectAllPending(message || "Native host unavailable");
  clearMemory(message || "Native host unavailable");
}

function handleHostMessage(msg) {
  const entry = pendingRequests.shift();
  if (!entry) {
    return;
  }
  clearTimeout(entry.timer);

  if (!msg || typeof msg !== "object" || msg.ok !== true) {
    entry.reject(new Error("Native host returned an invalid response"));
    dropPort("Native host returned an invalid response", true);
    return;
  }

  if (entry.kind === "ping") {
    if (msg.pong !== true) {
      entry.reject(new Error("Native host returned an invalid response"));
      dropPort("Native host returned an invalid response", true);
      return;
    }
    entry.resolve(true);
    return;
  }

  if (entry.kind === "memory") {
    const mem = mapHostMemory(msg);
    if (!mem) {
      entry.reject(new Error("Native host returned an invalid response"));
      dropPort("Native host returned an invalid response", true);
      return;
    }
    entry.resolve(mem);
    return;
  }

  entry.reject(new Error("Native host returned an invalid response"));
}

function ensurePort() {
  if (port) return port;
  let p = null;
  try {
    p = browser.runtime.connectNative(HOST_NAME);
  } catch (_e) {
    clearMemory("Native host unavailable");
    return null;
  }
  if (!p || typeof p.postMessage !== "function") {
    clearMemory("Native host unavailable");
    return null;
  }
  port = p;
  if (p.onMessage && typeof p.onMessage.addListener === "function") {
    p.onMessage.addListener(handleHostMessage);
  }
  if (p.onDisconnect && typeof p.onDisconnect.addListener === "function") {
    p.onDisconnect.addListener(() => {
      if (port === p) {
        dropPort("Native host disconnected", false);
      }
    });
  }
  return p;
}

function requestHost(kind, payload) {
  const p = ensurePort();
  if (!p) {
    return Promise.reject(new Error(state.error || "Native host unavailable"));
  }
  return new Promise((resolve, reject) => {
    const entry = { kind, resolve, reject, timer: null };
    entry.timer = setTimeout(() => {
      const idx = pendingRequests.indexOf(entry);
      if (idx >= 0) pendingRequests.splice(idx, 1);
      if (port === p) {
        dropPort("Native host did not respond", true);
      }
      reject(new Error("Native host did not respond"));
    }, HOST_TIMEOUT_MS);
    pendingRequests.push(entry);
    try {
      p.postMessage(payload);
    } catch (_e) {
      const idx = pendingRequests.indexOf(entry);
      if (idx >= 0) pendingRequests.splice(idx, 1);
      clearTimeout(entry.timer);
      if (port === p) {
        dropPort("Native host unavailable", true);
      }
      reject(new Error("Native host unavailable"));
    }
  });
}

function friendlyHostError(err) {
  if (state.error) return state.error;
  const msg = err && typeof err.message === "string" ? err.message : "";
  if (msg.includes("invalid")) return "Native host returned an invalid response";
  if (msg.includes("timed out") || msg.includes("did not respond")) {
    return "Native host did not respond";
  }
  if (msg.includes("disconnected")) return "Native host disconnected";
  return "Native host unavailable";
}

async function probeHost() {
  try {
    await requestHost("ping", { cmd: "ping" });
    const memory = await requestHost("memory", { cmd: "memory" });
    state = { connected: true, error: null, memory };
  } catch (err) {
    const friendly = friendlyHostError(err);
    if (port) {
      dropPort(friendly, true);
    } else {
      clearMemory(friendly);
    }
  }
  return publicState();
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

async function getNativeDetails() {
  if (
    !browser.zenSlimEngine ||
    typeof browser.zenSlimEngine.getTabDetails !== "function"
  ) {
    return null;
  }
  try {
    const details = await browser.zenSlimEngine.getTabDetails();
    if (!Array.isArray(details)) return null;
    const map = new Map();
    for (const item of details) {
      if (item && Number.isInteger(item.id)) {
        map.set(item.id, item);
      }
    }
    return map;
  } catch (_e) {
    return null;
  }
}

async function collectEligibleTabs(policy) {
  const details = await getNativeDetails();
  // Fail closed: without the experiment API we cannot verify split/glance/PiP
  // or beforeunload protections, so we never discard.
  if (!details) return [];
  let tabs = [];
  try {
    tabs = await browser.tabs.query({});
  } catch (_e) {
    return [];
  }
  if (!Array.isArray(tabs)) return [];

  const out = [];
  for (const tab of tabs) {
    if (!tab || !Number.isInteger(tab.id)) continue;
    const nat = details.get(tab.id);
    if (!nat) continue;

    if (tab.active === true) continue;
    if (tab.discarded === true || nat.is_discarded === true) continue;
    if (nat.is_split || nat.is_glance || nat.is_empty_tab || nat.is_pip) continue;
    if (nat.has_webrtc || nat.has_before_unload) continue;
    if (nat.is_essential) continue;
    if (policy.protectPinned && tab.pinned === true) continue;
    if (policy.protectAudible && tab.audible === true) continue;
    if (!isHttpUrl(tab.url)) continue;
    if (isAllowlisted(tab.url, policy.allowlistHosts)) continue;

    out.push({
      id: tab.id,
      hidden: Boolean(tab.hidden || nat.in_active_workspace === false),
      lastAccessed: Number(tab.lastAccessed) || 0,
    });
  }

  out.sort((a, b) => {
    if (a.hidden !== b.hidden) return a.hidden ? -1 : 1;
    if (a.lastAccessed !== b.lastAccessed) return a.lastAccessed - b.lastAccessed;
    return a.id - b.id;
  });
  return out;
}

async function discardTabIds(ids, cap) {
  const unique = [];
  for (const id of ids) {
    if (Number.isInteger(id) && !unique.includes(id)) unique.push(id);
    if (unique.length >= cap) break;
  }
  let freed = 0;
  for (const id of unique) {
    try {
      await browser.tabs.discard(id);
      freed += 1;
    } catch (_e) {
      // Tab may have become active/closed concurrently.
    }
  }
  return freed;
}

function isUnderPressure(memory, cfg) {
  if (!memory) return false;
  const pssCeil = Number(cfg.pssCeilingMib) || 0;
  const minAvail = Number(cfg.minAvailRamMib) || 0;
  const pssOver = pssCeil > 0 && memory.browserPssMib > pssCeil;
  const lowRam = minAvail > 0 && memory.availMib < minAvail;
  return pssOver || lowRam;
}

async function pressureDiscard(policy) {
  const status = await probeHost();
  if (!status.memory || !isUnderPressure(status.memory, policy)) {
    return { freed: 0, memory: status.memory };
  }
  const candidates = await collectEligibleTabs(policy);
  if (candidates.length === 0) {
    return { freed: 0, memory: status.memory };
  }
  const freed = await discardTabIds(
    candidates.map((t) => t.id),
    MAX_PRESSURE_DISCARDS_PER_TICK
  );
  return { freed, memory: status.memory };
}

async function compactMemory() {
  const status = await probeHost();
  if (!status.connected) {
    return fail("host_unavailable", "Native memory host is unavailable");
  }
  if (
    !browser.zenSlimEngine ||
    typeof browser.zenSlimEngine.minimizeMemory !== "function"
  ) {
    return fail("engine_unavailable", "Zen engine interface is unavailable");
  }
  const before = status.memory;
  let res = null;
  try {
    res = await browser.zenSlimEngine.minimizeMemory();
  } catch (_e) {
    return fail("compact_failed", "Memory compaction failed");
  }
  if (res && res.ok === false) {
    return fail("compact_failed", "Memory compaction is unavailable");
  }
  const after = await probeHost();
  let freed = 0;
  if (before && after.memory) {
    const delta = before.browserPssMib - after.memory.browserPssMib;
    if (Number.isFinite(delta) && delta > 0) {
      freed = Math.round(delta);
    }
  }
  return ok({ freed });
}

async function runPowerTick() {
  if (!powerConfig.enabled) {
    await probeHost();
    return;
  }
  await pressureDiscard(tickPolicy());
}

async function handleExternalMessage(msg) {
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
    return fail("bad_request", "Invalid request");
  }
  switch (msg.type) {
    case "powerState": {
      const fresh = await probeHost();
      return ok(fresh);
    }
    case "powerCompact": {
      return compactMemory();
    }
    case "powerPressureDiscard": {
      const policy = normalizePressureConfig(msg.config);
      lastPressurePolicy = {
        protectPinned: policy.protectPinned,
        protectAudible: policy.protectAudible,
        allowlistHosts: policy.allowlistHosts.slice(),
      };
      const result = await pressureDiscard(policy);
      return ok(result);
    }
    default:
      return fail("unknown_message", "Unknown message type");
  }
}

async function loadPowerConfig() {
  try {
    const stored = await browser.storage.local.get(POWER_CONFIG_KEY);
    powerConfig = normalizePowerConfig(stored && stored[POWER_CONFIG_KEY]);
  } catch (_e) {
    powerConfig = { ...DEFAULT_POWER_CONFIG };
  }
}

async function init() {
  await loadPowerConfig();
  await probeHost();
  try {
    if (browser.alarms && typeof browser.alarms.create === "function") {
      browser.alarms.create(POWER_ALARM, {
        periodInMinutes: TICK_PERIOD_MINUTES,
      });
    }
  } catch (_e) {
    // Alarms are best-effort.
  }
}

if (browser.runtime.onMessageExternal?.addListener) {
  browser.runtime.onMessageExternal.addListener((msg) =>
    handleExternalMessage(msg).catch(() =>
      fail("internal_error", "Power companion request failed")
    )
  );
}

if (browser.alarms?.onAlarm?.addListener) {
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === POWER_ALARM) {
      runPowerTick().catch(() => {
        // Never surface tab URLs/titles or raw errors; state is updated by probe.
      });
    }
  });
}

if (browser.storage?.onChanged?.addListener) {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes && changes[POWER_CONFIG_KEY]) {
      powerConfig = normalizePowerConfig(changes[POWER_CONFIG_KEY].newValue);
    }
  });
}

init().catch(() => {
  clearMemory("Native host unavailable");
});
