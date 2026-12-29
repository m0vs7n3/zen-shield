"use strict";

const CONFIG_SCHEMA = 3;
const BOOLEAN_CONFIG_KEYS = [
  "enabled",
  "url_cleaner_enabled",
  "url_strip_params",
  "url_unwrap_redirects",
  "heuristic_enabled",
  "heuristic_learn_cookies",
  "heuristic_learn_query_ids",
  "heuristic_learn_etags",
  "heuristic_learn_cname",
  "strict_block_learned",
  "cookie_protection_enabled",
  "lan_guard_enabled",
  "lan_block_private_ips",
  "lan_block_dns_rebinding",
  "lan_block_cname_cloaking",
  "gpc_enabled",
  "referer_trim_enabled",
];
const NUMBER_CONFIG_KEYS = ["tracking_threshold", "dns_timeout_ms"];
const NUMBER_CONFIG_SPEC = {
  tracking_threshold: { min: 2, max: 5, fallback: 3 },
  dns_timeout_ms: { min: 10, max: 250, fallback: 25 },
};
const LIST_CONFIG_KEYS = ["allowlist_hosts", "burn_on_close_hosts"];
const DEFAULT_CONFIG_VALUES = {
  enabled: true,
  url_cleaner_enabled: true,
  url_strip_params: true,
  url_unwrap_redirects: true,
  heuristic_enabled: true,
  heuristic_learn_cookies: true,
  heuristic_learn_query_ids: true,
  heuristic_learn_etags: true,
  heuristic_learn_cname: true,
  tracking_threshold: 3,
  strict_block_learned: false,
  cookie_protection_enabled: true,
  lan_guard_enabled: true,
  lan_block_private_ips: true,
  lan_block_dns_rebinding: true,
  lan_block_cname_cloaking: true,
  gpc_enabled: true,
  referer_trim_enabled: true,
  allowlist_hosts: [],
  burn_on_close_hosts: [],
  dns_timeout_ms: 25,
};

const INIT_TIMEOUT_MS = 2000;
const DNS_SUCCESS_TTL_MS = 5 * 60 * 1000;
const DNS_NEGATIVE_TTL_MS = 60 * 1000;
const DNS_MAX_ENTRIES = 2048;
const MAX_KNOWN_DOMAINS = 1000;

let config = buildConfig(DEFAULT_CONFIG_VALUES, {});
let wasmReady = false;
let wasmError = null;
let lastStats = null;

let configLoadedPromise = Promise.resolve();
let storedSnapshot = null;

let initPromise = null;
let initAttempt = 0;
let initTimer = null;
let initResolve = null;

let persistInFlight = null;
let persistQueued = false;

// host -> { ips, cname, negative, expiresAt }
const dnsCache = new Map();
// host -> Promise<info> (single-flight)
const dnsInflight = new Map();

// tabId -> current top-level URL / host
const tabUrls = new Map();
const tabHosts = new Map();
// tabId -> Set<thirdPartyEtld>
const tabThirdParties = new Map();
// tabId -> count of actions taken on this tab
const tabActionCount = new Map();
// third-party domains observed in this session (for popup overrides)
const seenDomains = new Set();

function safeAsync(fn) {
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      result.then(undefined, () => {});
    }
  } catch (_e) {
    // Best-effort browser UI / API call.
  }
}

function addEventListenerSafe(event, listener) {
  if (event && typeof event.addListener === "function") {
    event.addListener(listener);
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.$/, "");
  } catch (_e) {
    return "";
  }
}

function isHttpUrl(url) {
  return typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"));
}

function isNetworkUrl(url) {
  return (
    typeof url === "string" &&
    (url.startsWith("http://") ||
      url.startsWith("https://") ||
      url.startsWith("ws://") ||
      url.startsWith("wss://"))
  );
}

function normalizeHostname(raw) {
  if (typeof raw !== "string") return "";
  let value = raw.trim().toLowerCase();
  if (!value) return "";
  if (value.includes("://")) {
    try {
      value = new URL(value).hostname;
    } catch (_e) {
      return "";
    }
  }
  value = value.replace(/^\*\./, "").replace(/^\.+/, "").replace(/\.+$/, "");
  if (!value) return "";
  if (value.startsWith("[") && value.endsWith("]")) {
    value = value.slice(1, -1);
  }
  if (value.includes(":")) {
    if (!/^[0-9a-f:.]+$/i.test(value)) return "";
    if ((value.match(/:/g) || []).length < 2) return "";
    return value;
  }
  if (value.length > 253) return "";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) {
    return value
      .split(".")
      .every((part) => Number(part) >= 0 && Number(part) <= 255)
      ? value
      : "";
  }
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(
      value
    )
  ) {
    return "";
  }
  return value;
}

function normalizeHostList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of value) {
    const host = normalizeHostname(raw);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    out.push(host);
  }
  return out;
}

function clampConfigNumber(key, value) {
  const spec = NUMBER_CONFIG_SPEC[key];
  if (!spec) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const intVal = Math.trunc(value);
  return Math.min(spec.max, Math.max(spec.min, intVal));
}

function buildConfig(base, clean) {
  const source = base && typeof base === "object" ? base : {};
  const patch = clean && typeof clean === "object" ? clean : {};
  const out = { schema: CONFIG_SCHEMA };
  for (const key of BOOLEAN_CONFIG_KEYS) {
    if (typeof patch[key] === "boolean") {
      out[key] = patch[key];
    } else if (typeof source[key] === "boolean") {
      out[key] = source[key];
    } else {
      out[key] = Boolean(DEFAULT_CONFIG_VALUES[key]);
    }
  }
  for (const key of NUMBER_CONFIG_KEYS) {
    const patched = clampConfigNumber(key, patch[key]);
    if (patched !== undefined) {
      out[key] = patched;
    } else {
      const sourced = clampConfigNumber(key, source[key]);
      out[key] =
        sourced !== undefined ? sourced : NUMBER_CONFIG_SPEC[key].fallback;
    }
  }
  for (const key of LIST_CONFIG_KEYS) {
    if (Array.isArray(patch[key])) {
      out[key] = patch[key].slice();
    } else if (Array.isArray(source[key])) {
      out[key] = source[key].slice();
    } else {
      out[key] = [];
    }
  }
  return out;
}

function sanitizeConfigPatch(patch) {
  const out = {};
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return out;
  for (const key of BOOLEAN_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, key) && typeof patch[key] === "boolean") {
      out[key] = patch[key];
    }
  }
  for (const key of NUMBER_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      const value = clampConfigNumber(key, patch[key]);
      if (value !== undefined) out[key] = value;
    }
  }
  for (const key of LIST_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, key) && Array.isArray(patch[key])) {
      out[key] = normalizeHostList(patch[key]);
    }
  }
  return out;
}

function migrateConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return buildConfig(DEFAULT_CONFIG_VALUES, {});
  }
  // Only whitelisted keys survive: legacy keys and unknown keys are stripped,
  // wrong types fall back to defaults, numbers are clamped, schema becomes 3.
  const clean = sanitizeConfigPatch(raw);
  return buildConfig(DEFAULT_CONFIG_VALUES, clean);
}

function publicConfig() {
  return buildConfig(config, {});
}

function coreConfig() {
  return publicConfig();
}

function isHostMatchList(host, list) {
  if (!host || !Array.isArray(list)) return false;
  const hl = String(host)
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (!hl) return false;
  return list.some((entry) => {
    const e = String(entry || "")
      .trim()
      .toLowerCase()
      .replace(/^\*\./, "")
      .replace(/^\.+/, "")
      .replace(/\.$/, "");
    return e.length > 0 && (hl === e || hl.endsWith(`.${e}`));
  });
}

function isPrivateHost(host) {
  if (!host) return true;
  const h = String(host)
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h === "localhost.localdomain") {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const o = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (o.some((n) => n > 255)) return true;
    if (o[0] === 0 || o[0] === 10 || o[0] === 127) return true;
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true;
    if (o[0] === 169 && o[1] === 254) return true;
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
    if (o[0] === 192 && o[1] === 168) return true;
    if (o[0] === 198 && (o[1] === 18 || o[1] === 19)) return true;
    if (o[0] >= 224) return true;
    return false;
  }
  if (h.includes(":")) {
    if (h === "::" || h === "::1") return true;
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(h);
    if (mapped) return isPrivateHost(mapped[1]);
    const head = h.split(":")[0] || "";
    if (head) {
      const first = parseInt(head, 16);
      if (!Number.isNaN(first)) {
        if ((first & 0xfe00) === 0xfc00) return true;
        if ((first & 0xffc0) === 0xfe80) return true;
        if ((first & 0xffc0) === 0xfec0) return true;
        if ((first & 0xff00) === 0xff00) return true;
      }
    }
    return false;
  }
  return false;
}

function isPublicHttpUrl(url) {
  if (!isHttpUrl(url)) return false;
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch (_e) {
    return false;
  }
  host = host.replace(/^\[|\]$/g, "");
  return Boolean(host) && !isPrivateHost(host);
}

function isLiteralHost(host) {
  if (!host) return false;
  const h = String(host)
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost") || h === "localhost.localdomain") {
    return true;
  }
  if (h.includes(":")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true;
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){1,3}$/i.test(h)) return true;
  return false;
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function isValidSnapshotShape(value) {
  if (!isPlainObject(value)) return false;
  if (
    Object.prototype.hasOwnProperty.call(value, "domains") &&
    value.domains !== undefined &&
    !isPlainObject(value.domains)
  ) {
    return false;
  }
  return true;
}

async function clearStoredSnapshot() {
  storedSnapshot = null;
  try {
    if (browser.storage && browser.storage.local) {
      if (typeof browser.storage.local.remove === "function") {
        await browser.storage.local.remove("heuristicSnapshot");
      } else if (typeof browser.storage.local.set === "function") {
        await browser.storage.local.set({ heuristicSnapshot: null });
      }
    }
  } catch (_e) {
    // Snapshot cleanup must never block init.
  }
}

async function loadStoredConfig() {
  let stored = null;
  try {
    stored = await browser.storage.local.get(["config", "heuristicSnapshot"]);
  } catch (_e) {
    stored = null;
  }
  if (stored && typeof stored === "object" && !Array.isArray(stored)) {
    const rawSnapshot = stored.heuristicSnapshot;
    if (rawSnapshot == null) {
      storedSnapshot = null;
    } else if (isValidSnapshotShape(rawSnapshot)) {
      storedSnapshot = rawSnapshot;
      if (isPlainObject(rawSnapshot.domains)) {
        for (const domain of Object.keys(rawSnapshot.domains).slice(0, MAX_KNOWN_DOMAINS)) {
          addSeenDomain(domain);
        }
      }
    } else {
      await clearStoredSnapshot();
    }
    const raw = stored.config;
    const migrated = migrateConfig(raw);
    config = migrated;
    if (!raw || JSON.stringify(raw) !== JSON.stringify(migrated)) {
      try {
        await browser.storage.local.set({ config: migrated });
      } catch (_e) {
        // Best-effort migration persistence.
      }
    }
  } else {
    storedSnapshot = null;
    config = migrateConfig(null);
  }
}

function beginInit() {
  initAttempt += 1;
  const gen = initAttempt;
  if (initTimer !== null) {
    clearTimeout(initTimer);
    initTimer = null;
  }
  if (initResolve) {
    const previousResolve = initResolve;
    initResolve = null;
    try {
      previousResolve();
    } catch (_e) {
      // Ignore stale waiter resolution errors.
    }
  }
  wasmReady = false;
  wasmError = null;

  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  initResolve = resolveDone;
  let closed = false;

  initTimer = setTimeout(() => {
    initTimer = null;
    if (gen !== initAttempt || closed) return;
    closed = true;
    wasmReady = false;
    wasmError = "init_timeout";
    resolveDone();
  }, INIT_TIMEOUT_MS);

  (async () => {
    try {
      await configLoadedPromise;
      await initShieldWasm();
      if (gen !== initAttempt || closed) return;
      let snapshot = null;
      if (storedSnapshot != null) {
        if (isValidSnapshotShape(storedSnapshot)) {
          snapshot = storedSnapshot;
        } else {
          await clearStoredSnapshot();
          if (gen !== initAttempt || closed) return;
        }
      }
      let res = shieldCallSync({
        cmd: "init",
        config: coreConfig(),
        snapshot: snapshot || null,
      });
      if (gen !== initAttempt || closed) return;
      if ((!res || res.ok !== true) && snapshot) {
        // A bad/incompatible snapshot must never brick Shield: clear it and
        // retry once without any snapshot.
        await clearStoredSnapshot();
        if (gen !== initAttempt || closed) return;
        res = shieldCallSync({
          cmd: "init",
          config: coreConfig(),
          snapshot: null,
        });
        if (gen !== initAttempt || closed) return;
      }
      if (res && res.ok === true) {
        wasmReady = true;
        wasmError = null;
        updateLastStats(res.stats);
      } else {
        wasmReady = false;
        wasmError = res && res.error ? String(res.error) : "init_failed";
      }
    } catch (err) {
      if (gen === initAttempt && !closed) {
        wasmReady = false;
        wasmError = err && err.message ? String(err.message) : String(err);
      }
    } finally {
      if (gen === initAttempt && !closed) {
        closed = true;
        if (initTimer !== null) {
          clearTimeout(initTimer);
          initTimer = null;
        }
        resolveDone();
      }
    }
  })();

  initPromise = done;
  return done;
}

function updateLastStats(stats) {
  if (stats && typeof stats === "object") lastStats = stats;
}

function formatStats(stats) {
  const s = stats && typeof stats === "object" ? stats : {};
  const blocked =
    (Number(s.blocked_lan) || 0) +
    (Number(s.blocked_dns_rebind) || 0) +
    (Number(s.blocked_cname) || 0) +
    (Number(s.blocked_trackers) || 0);
  return {
    blocked,
    cookieblocked: Number(s.cookieblocked) || 0,
    urlsCleaned: Number(s.urls_cleaned) || 0,
    learnedTrackers: Number(s.learned_trackers) || 0,
  };
}

function addSeenDomain(domain) {
  if (typeof domain !== "string") return;
  const d = domain.trim().toLowerCase().replace(/\.$/, "");
  if (!d) return;
  if (seenDomains.has(d)) {
    seenDomains.delete(d);
    seenDomains.add(d);
    return;
  }
  if (seenDomains.size >= MAX_KNOWN_DOMAINS) {
    const oldest = seenDomains.values().next().value;
    if (oldest !== undefined) seenDomains.delete(oldest);
  }
  seenDomains.add(d);
}

function collectKnownDomains() {
  const set = new Set();
  for (const d of seenDomains) {
    if (d) set.add(d);
  }
  for (const tpSet of tabThirdParties.values()) {
    for (const d of tpSet) {
      if (d) set.add(d);
    }
  }
  const all = Array.from(set);
  return all.length > 500 ? all.slice(all.length - 500) : all;
}

function recordThirdParty(tabId, domain) {
  if (!domain || typeof domain !== "string") return;
  const d = domain.trim().toLowerCase().replace(/\.$/, "");
  if (!d) return;
  addSeenDomain(d);
  if (typeof tabId !== "number" || tabId < 0) return;
  let set = tabThirdParties.get(tabId);
  if (!set) {
    set = new Set();
    tabThirdParties.set(tabId, set);
  }
  set.add(d);
}

function getInitiatorUrl(details) {
  const originUrl = typeof details.originUrl === "string" ? details.originUrl : "";
  const documentUrl = typeof details.documentUrl === "string" ? details.documentUrl : "";
  if (details.type === "main_frame") {
    return originUrl || documentUrl || "";
  }
  if (originUrl) return originUrl;
  const tabId = details.tabId;
  if (typeof tabId === "number" && tabId >= 0) {
    const tabUrl = tabUrls.get(tabId);
    if (tabUrl) return tabUrl;
  }
  return "";
}

function dnsCacheGet(host) {
  const entry = dnsCache.get(host);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    dnsCache.delete(host);
    return null;
  }
  dnsCache.delete(host);
  dnsCache.set(host, entry);
  return entry;
}

function dnsCacheSet(host, entry) {
  if (dnsCache.has(host)) dnsCache.delete(host);
  if (dnsCache.size >= DNS_MAX_ENTRIES) {
    const oldest = dnsCache.keys().next().value;
    if (oldest !== undefined) dnsCache.delete(oldest);
  }
  dnsCache.set(host, entry);
}

function resolveDnsSingleFlight(host) {
  const existing = dnsInflight.get(host);
  if (existing) return existing;

  const task = (async () => {
    let info;
    let ttl = DNS_SUCCESS_TTL_MS;
    try {
      const res = await browser.dns.resolve(host, ["canonical_name"]);
      const ips =
        Array.isArray(res && res.addresses) && res.addresses
          ? res.addresses.filter((addr) => typeof addr === "string")
          : [];
      const cname =
        res && typeof res.canonicalName === "string" && res.canonicalName
          ? res.canonicalName
          : null;
      const negative = ips.length === 0 && !cname;
      info = { ips, cname, negative };
      if (negative) ttl = DNS_NEGATIVE_TTL_MS;
    } catch (_e) {
      info = { ips: [], cname: null, negative: true };
      ttl = DNS_NEGATIVE_TTL_MS;
    }
    dnsCacheSet(host, {
      ips: info.ips,
      cname: info.cname,
      negative: info.negative,
      expiresAt: Date.now() + ttl,
    });
    return info;
  })();

  const tracked = task.finally(() => {
    if (dnsInflight.get(host) === tracked) dnsInflight.delete(host);
  });
  dnsInflight.set(host, tracked);
  return tracked;
}

function waitForDns(host, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true, info: null });
    }, timeoutMs);
    resolveDnsSingleFlight(host).then(
      (info) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, info });
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          timedOut: false,
          info: { ips: [], cname: null, negative: true },
        });
      }
    );
  });
}

function shouldRunDnsGuard(details, initiatorUrl) {
  const lanDnsActive =
    config.lan_guard_enabled &&
    (config.lan_block_dns_rebinding || config.lan_block_cname_cloaking);
  const cnameLearnActive =
    config.heuristic_enabled && config.heuristic_learn_cname;
  if (!config.enabled || (!lanDnsActive && !cnameLearnActive)) return false;
  if (!initiatorUrl || !isPublicHttpUrl(initiatorUrl)) return false;
  const targetHost = hostOf(details.url);
  if (!targetHost || isLiteralHost(targetHost)) return false;
  const initiatorHost = hostOf(initiatorUrl);
  if (!initiatorHost) return false;
  if (isHostMatchList(initiatorHost, config.allowlist_hosts)) return false;
  if (details.type === "main_frame" && isHostMatchList(targetHost, config.allowlist_hosts)) {
    return false;
  }
  return true;
}

function applyDnsGuard(details, initiatorUrl, info) {
  const res = shieldCallSync({
    cmd: "on_dns_resolved",
    url: details.url,
    initiator_url: initiatorUrl,
    is_main_frame: details.type === "main_frame",
    resolved_ips: Array.isArray(info && info.ips) ? info.ips : [],
    cname: info && info.cname ? info.cname : null,
    persist: false,
    now_ms: Date.now(),
  });
  if (!res || res.ok !== true) return {};
  if (res.stats) updateLastStats(res.stats);
  if (res.promoted === true) persistSnapshot();
  const dec = res.before_request;
  if (!dec) return {};
  if (dec.third_party_domain) {
    recordThirdParty(details.tabId, dec.third_party_domain);
  }
  if (dec.cancel) {
    bumpTabBadge(details.tabId);
    return { cancel: true };
  }
  return {};
}

async function persistSnapshot() {
  if (!wasmReady) return;
  if (persistInFlight) {
    persistQueued = true;
    return persistInFlight;
  }
  const run = async () => {
    if (!wasmReady) return;
    try {
      const res = shieldCallSync({ cmd: "export_state", now_ms: Date.now() });
      if (res && res.ok === true && res.snapshot) {
        if (res.stats) updateLastStats(res.stats);
        storedSnapshot = res.snapshot;
        try {
          await browser.storage.local.set({ heuristicSnapshot: res.snapshot });
        } catch (_e) {
          // Best-effort snapshot persistence.
        }
      }
    } catch (_e) {
      // Best-effort snapshot persistence.
    }
  };
  persistInFlight = run().finally(() => {
    persistInFlight = null;
    if (persistQueued) {
      persistQueued = false;
      persistSnapshot();
    }
  });
  return persistInFlight;
}

function refreshTabBadge(tabId, urlOverride) {
  if (typeof tabId !== "number" || tabId < 0) return;
  if (!browser.browserAction) return;
  const url = urlOverride || tabUrls.get(tabId) || "";
  const host = isHttpUrl(url) ? hostOf(url) : "";
  const paused = !config.enabled || isHostMatchList(host, config.allowlist_hosts);
  if (paused) {
    safeAsync(() => browser.browserAction.setBadgeText({ tabId, text: "OFF" }));
    safeAsync(() =>
      browser.browserAction.setBadgeBackgroundColor({ tabId, color: "#64748b" })
    );
    return;
  }
  const count = tabActionCount.get(tabId) || 0;
  safeAsync(() =>
    browser.browserAction.setBadgeText({ tabId, text: count > 0 ? String(count) : "" })
  );
  if (count > 0) {
    safeAsync(() =>
      browser.browserAction.setBadgeBackgroundColor({ tabId, color: "#2563eb" })
    );
  }
}

function bumpTabBadge(tabId, delta = 1) {
  if (typeof tabId !== "number" || tabId < 0 || delta <= 0) return;
  const next = (tabActionCount.get(tabId) || 0) + delta;
  tabActionCount.set(tabId, next);
  refreshTabBadge(tabId);
}

async function refreshAllBadges() {
  let tabs = [];
  try {
    tabs = await browser.tabs.query({});
  } catch (_e) {
    tabs = [];
  }
  if (!Array.isArray(tabs)) return;
  for (const tab of tabs) {
    if (!tab || typeof tab.id !== "number" || tab.id < 0) continue;
    const url = typeof tab.url === "string" ? tab.url : tabUrls.get(tab.id) || "";
    if (isHttpUrl(url)) {
      tabUrls.set(tab.id, url);
      tabHosts.set(tab.id, hostOf(url));
    }
    refreshTabBadge(tab.id, url);
  }
}

function rollbackWasmConfig() {
  if (!wasmReady) return;
  try {
    shieldCallSync({ cmd: "update_config", config: coreConfig() });
  } catch (_err) {
    // Ignore rollback sync failure.
  }
}

async function saveConfig() {
  if (wasmReady) {
    const res = shieldCallSync({ cmd: "update_config", config: coreConfig() });
    if (!res || res.ok !== true) {
      throw new Error((res && res.error) || "Failed to update WASM config");
    }
    if (res.stats) updateLastStats(res.stats);
  }
  await browser.storage.local.set({ config: publicConfig() });
  await refreshAllBadges();
}

function applyHeaderMutations(headers, mutations) {
  const source = Array.isArray(headers) ? headers : [];
  if (!Array.isArray(mutations) || mutations.length === 0) return source.slice();
  let out = source.slice();
  for (const m of mutations) {
    if (!m || typeof m !== "object") continue;
    const nameLower = String(m.name || "").toLowerCase();
    if (!nameLower) continue;
    if (m.value === null || m.value === undefined) {
      out = out.filter((h) => String((h && h.name) || "").toLowerCase() !== nameLower);
    } else {
      const idx = out.findIndex(
        (h) => String((h && h.name) || "").toLowerCase() === nameLower
      );
      if (idx >= 0) {
        out[idx] = { name: out[idx].name, value: m.value };
      } else {
        out.push({ name: m.name, value: m.value });
      }
    }
  }
  return out;
}

function hasHeader(headers, nameLower) {
  return (
    Array.isArray(headers) &&
    headers.some((h) => h && String(h.name || "").toLowerCase() === nameLower)
  );
}

function mutationRemovesHeader(mutations, nameLower) {
  return (
    Array.isArray(mutations) &&
    mutations.some(
      (m) =>
        m &&
        String(m.name || "").toLowerCase() === nameLower &&
        (m.value === null || m.value === undefined)
    )
  );
}

function recordMainFrameNavigation(details) {
  if (details.type !== "main_frame") return;
  if (typeof details.tabId !== "number" || details.tabId < 0) return;
  tabUrls.set(details.tabId, details.url);
  tabHosts.set(details.tabId, hostOf(details.url));
  tabThirdParties.delete(details.tabId);
  tabActionCount.set(details.tabId, 0);
  refreshTabBadge(details.tabId, details.url);
}

function handleBeforeRequest(details) {
  if (!isNetworkUrl(details.url)) return {};
  if (details.type === "main_frame") recordMainFrameNavigation(details);
  if (!wasmReady) {
    if (wasmError || !initPromise) return {};
    return initPromise.then(
      () => (wasmReady ? handleBeforeRequestReady(details) : {}),
      () => ({})
    );
  }
  return handleBeforeRequestReady(details);
}

function handleBeforeRequestReady(details) {
  const isMain = details.type === "main_frame";
  const initiatorUrl = getInitiatorUrl(details);
  const res = shieldCallSync({
    cmd: "on_before_request",
    url: details.url,
    initiator_url: initiatorUrl,
    is_main_frame: isMain,
    now_ms: Date.now(),
  });
  if (!res || res.ok !== true) return {};
  if (res.stats) updateLastStats(res.stats);
  if (res.promoted === true) persistSnapshot();
  const dec = res.before_request;
  if (dec) {
    if (dec.third_party_domain) {
      recordThirdParty(details.tabId, dec.third_party_domain);
    }
    if (dec.cancel) {
      bumpTabBadge(details.tabId);
      return { cancel: true };
    }
    if (dec.redirect_url && dec.redirect_url !== details.url) {
      if (isMain && typeof details.tabId === "number" && details.tabId >= 0) {
        tabUrls.set(details.tabId, dec.redirect_url);
        tabHosts.set(details.tabId, hostOf(dec.redirect_url));
      }
      bumpTabBadge(details.tabId);
      return { redirectUrl: dec.redirect_url };
    }
  }

  if (shouldRunDnsGuard(details, initiatorUrl)) {
    const targetHost = hostOf(details.url);
    const cached = dnsCacheGet(targetHost);
    if (cached) {
      return applyDnsGuard(details, initiatorUrl, cached);
    }
    return waitForDns(targetHost, config.dns_timeout_ms).then((outcome) => {
      if (outcome.timedOut || !outcome.info) return {};
      const lanDnsActive =
        config.lan_guard_enabled &&
        (config.lan_block_dns_rebinding || config.lan_block_cname_cloaking);
      const cnameLearnActive =
        config.heuristic_enabled && config.heuristic_learn_cname;
      if (!config.enabled || (!lanDnsActive && !cnameLearnActive)) return {};
      return applyDnsGuard(details, initiatorUrl, outcome.info);
    });
  }
  return {};
}

function handleBeforeSendHeaders(details) {
  if (!isHttpUrl(details.url)) return {};
  if (!wasmReady) {
    if (wasmError || !initPromise) return {};
    return initPromise.then(
      () => (wasmReady ? handleBeforeSendHeadersReady(details) : {}),
      () => ({})
    );
  }
  return handleBeforeSendHeadersReady(details);
}

function handleBeforeSendHeadersReady(details) {
  const requestHeaders = Array.isArray(details.requestHeaders) ? details.requestHeaders : [];
  const headers = requestHeaders.map((h) => ({
    name: String((h && h.name) || ""),
    value: typeof (h && h.value) === "string" ? h.value : "",
  }));
  const res = shieldCallSync({
    cmd: "on_before_send_headers",
    url: details.url,
    initiator_url: getInitiatorUrl(details),
    headers,
    now_ms: Date.now(),
  });
  if (!res || res.ok !== true) return {};
  if (res.stats) updateLastStats(res.stats);
  if (res.promoted === true) persistSnapshot();
  const hd = res.header_decision;
  if (!hd) return {};
  if (hd.third_party_domain) {
    recordThirdParty(details.tabId, hd.third_party_domain);
  }
  if (hd.promoted_state) persistSnapshot();
  const mutations = Array.isArray(hd.mutations) ? hd.mutations : [];
  if (
    hd.stripped_cookies === true &&
    hasHeader(requestHeaders, "cookie") &&
    mutationRemovesHeader(mutations, "cookie")
  ) {
    bumpTabBadge(details.tabId);
  }
  if (mutations.length === 0) return {};
  return { requestHeaders: applyHeaderMutations(requestHeaders, mutations) };
}

function handleHeadersReceived(details) {
  if (!isHttpUrl(details.url) || details.type === "main_frame") return {};
  if (!wasmReady) {
    if (wasmError || !initPromise) return {};
    return initPromise.then(
      () => (wasmReady ? handleHeadersReceivedReady(details) : {}),
      () => ({})
    );
  }
  return handleHeadersReceivedReady(details);
}

function handleHeadersReceivedReady(details) {
  const responseHeaders = Array.isArray(details.responseHeaders) ? details.responseHeaders : [];
  const headers = [];
  for (const h of responseHeaders) {
    if (!h) continue;
    const nl = String(h.name || "").toLowerCase();
    if (nl === "set-cookie" || nl === "etag") {
      headers.push({
        name: String(h.name || ""),
        value: typeof h.value === "string" ? h.value : "",
      });
    }
  }
  if (headers.length === 0) return {};
  const res = shieldCallSync({
    cmd: "on_headers_received",
    url: details.url,
    initiator_url: getInitiatorUrl(details),
    headers,
    now_ms: Date.now(),
  });
  if (!res || res.ok !== true) return {};
  if (res.stats) updateLastStats(res.stats);
  if (res.promoted === true) persistSnapshot();
  const hd = res.header_decision;
  if (!hd) return {};
  if (hd.third_party_domain) {
    recordThirdParty(details.tabId, hd.third_party_domain);
  }
  if (hd.promoted_state) persistSnapshot();
  const mutations = Array.isArray(hd.mutations) ? hd.mutations : [];
  if (
    hd.stripped_cookies === true &&
    hasHeader(responseHeaders, "set-cookie") &&
    mutationRemovesHeader(mutations, "set-cookie")
  ) {
    bumpTabBadge(details.tabId);
  }
  if (mutations.length === 0) return {};
  return { responseHeaders: applyHeaderMutations(responseHeaders, mutations) };
}

async function copyTextToClipboard(text) {
  if (!text) return false;
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_e) {
    // Fall back to execCommand below.
  }
  try {
    if (typeof document === "undefined" || !document || !document.body) return false;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch (_e) {
    return false;
  }
}

async function handleContextMenuClick(info, tab) {
  if (!info || info.menuItemId !== "zen-shield-copy-clean-url") return;
  const raw = info.linkUrl || info.pageUrl || (tab && tab.url) || "";
  if (!raw || !isHttpUrl(raw)) return;
  if (!wasmReady) {
    if (wasmError || !initPromise) return;
    try {
      await initPromise;
    } catch (_e) {
      return;
    }
    if (!wasmReady) return;
  }
  let cleaned = raw;
  const res = shieldCallSync({ cmd: "clean_url", url: raw });
  if (res && res.ok === true && typeof res.cleaned_url === "string" && res.cleaned_url) {
    cleaned = res.cleaned_url;
  }
  await copyTextToClipboard(cleaned);
}

async function setupContextMenus() {
  if (!browser.contextMenus) return;
  try {
    await browser.contextMenus.removeAll();
  } catch (_e) {
    // Ignore menu reset errors.
  }
  try {
    await browser.contextMenus.create({
      id: "zen-shield-copy-clean-url",
      title: "Copy Clean URL (zen-shield)",
      contexts: ["link", "page"],
    });
  } catch (_e) {
    // Ignore menu creation errors.
  }
}

async function wipeOriginData(host) {
  await browser.browsingData.remove(
    { hostnames: [host] },
    {
      cookies: true,
      localStorage: true,
      indexedDB: true,
      serviceWorkers: true,
    }
  );
}

async function clearCacheAndReload() {
  await browser.browsingData.remove({ since: 0 }, { cache: true });
  let active = null;
  try {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    if (Array.isArray(tabs) && tabs.length > 0) active = tabs[0];
  } catch (_e) {
    active = null;
  }
  if (active && typeof active.id === "number" && isHttpUrl(active.url)) {
    await browser.tabs.reload(active.id, { bypassCache: true });
  }
}

function okEnvelope(data) {
  return { ok: true, data };
}

function errorEnvelope(code, message) {
  return { ok: false, error: { code: String(code), message: String(message) } };
}

function mapDomainStatuses(res) {
  const statuses = Array.isArray(res && res.domain_statuses) ? res.domain_statuses : [];
  const out = [];
  const dedupe = new Set();
  for (const st of statuses) {
    if (!st || typeof st !== "object") continue;
    const domain = typeof st.domain === "string" ? st.domain.trim().toLowerCase() : "";
    if (!domain || dedupe.has(domain)) continue;
    const overrideRaw =
      st.user_override != null
        ? st.user_override
        : st.override_state != null
          ? st.override_state
          : null;
    let state = "auto";
    if (
      typeof overrideRaw === "string" &&
      (overrideRaw === "block" || overrideRaw === "cookieblock" || overrideRaw === "allow")
    ) {
      state = overrideRaw;
    } else if (st.effective_state === "block" || st.effective_state === "cookieblock") {
      state = st.effective_state;
    }
    const rawSeen = st.seen_sites != null ? st.seen_sites : st.seenSites;
    const seenSites = Number.isFinite(Number(rawSeen))
      ? Math.max(0, Math.trunc(Number(rawSeen)))
      : 0;
    if (seenSites === 0 && state === "auto") continue;
    dedupe.add(domain);
    out.push({ domain, state, seenSites });
  }
  return out;
}

function getDomainsFromCore() {
  if (!wasmReady) return [];
  const res = shieldCallSync({
    cmd: "get_state",
    page_url: "",
    third_party_domains: collectKnownDomains(),
    now_ms: Date.now(),
  });
  if (!res || res.ok !== true) return [];
  if (res.stats) updateLastStats(res.stats);
  return mapDomainStatuses(res);
}

async function buildState() {
  let tab = null;
  try {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    if (Array.isArray(tabs) && tabs.length > 0) tab = tabs[0];
  } catch (_e) {
    tab = null;
  }
  const tabId = tab && typeof tab.id === "number" ? tab.id : -1;
  let rawUrl = tab && typeof tab.url === "string" && tab.url ? tab.url : "";
  if (!rawUrl && tabId >= 0) rawUrl = tabUrls.get(tabId) || "";
  const isHttp = isHttpUrl(rawUrl);
  const host = isHttp ? hostOf(rawUrl) : "";

  let coreState = null;
  if (wasmReady) {
    const res = shieldCallSync({
      cmd: "get_state",
      page_url: isHttp ? rawUrl : "",
      third_party_domains: collectKnownDomains(),
      now_ms: Date.now(),
    });
    if (res && res.ok === true) {
      coreState = res;
      if (res.stats) updateLastStats(res.stats);
    }
  }
  const statsSource = (coreState && coreState.stats) || lastStats || {};
  return {
    ready: wasmReady === true,
    error: wasmReady ? null : wasmError || null,
    host,
    isHttp,
    paused: Boolean(host && isHostMatchList(host, config.allowlist_hosts)),
    burnOnClose: Boolean(host && isHostMatchList(host, config.burn_on_close_hosts)),
    config: publicConfig(),
    stats: formatStats(statsSource),
    domains: coreState ? mapDomainStatuses(coreState) : [],
  };
}

async function handleUpdateConfig(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return errorEnvelope("invalid_config", "patch must be an object");
  }
  const clean = sanitizeConfigPatch(patch);
  const next = buildConfig(config, clean);
  if (JSON.stringify(next) !== JSON.stringify(config)) {
    const previous = config;
    config = next;
    try {
      await saveConfig();
    } catch (_e) {
      config = previous;
      rollbackWasmConfig();
      return errorEnvelope("config_failed", "Failed to save configuration");
    }
  }
  return okEnvelope({ config: publicConfig() });
}

async function handleResetConfig() {
  const previous = config;
  config = buildConfig(DEFAULT_CONFIG_VALUES, {});
  try {
    await saveConfig();
  } catch (_e) {
    config = previous;
    rollbackWasmConfig();
    return errorEnvelope("config_failed", "Failed to reset configuration");
  }
  return okEnvelope({ config: publicConfig() });
}

async function handleSiteAction(msg) {
  const action = typeof msg.action === "string" ? msg.action : "";
  if (action === "clearCache") {
    try {
      await clearCacheAndReload();
      return okEnvelope({ ok: true });
    } catch (err) {
      return errorEnvelope(
        "clear_failed",
        err && err.message ? String(err.message) : "Failed to clear cache"
      );
    }
  }
  if (action !== "pause" && action !== "resume" && action !== "wipe") {
    return errorEnvelope("site_failed", "Unknown site action");
  }
  const host = normalizeHostname(msg.host);
  if (!host) return errorEnvelope("invalid_host", "A valid host is required");

  if (action === "pause") {
    const list = normalizeHostList([...config.allowlist_hosts, host]);
    const next = buildConfig(config, { allowlist_hosts: list });
    if (JSON.stringify(next) !== JSON.stringify(config)) {
      const previous = config;
      config = next;
      try {
        await saveConfig();
      } catch (_e) {
        config = previous;
        rollbackWasmConfig();
        return errorEnvelope("config_failed", "Failed to save configuration");
      }
    }
    return okEnvelope({ ok: true });
  }

  if (action === "resume") {
    const list = config.allowlist_hosts.filter(
      (entry) => !(entry === host || host.endsWith(`.${entry}`))
    );
    const next = buildConfig(config, { allowlist_hosts: normalizeHostList(list) });
    if (JSON.stringify(next) !== JSON.stringify(config)) {
      const previous = config;
      config = next;
      try {
        await saveConfig();
      } catch (_e) {
        config = previous;
        rollbackWasmConfig();
        return errorEnvelope("config_failed", "Failed to save configuration");
      }
    }
    return okEnvelope({ ok: true });
  }

  try {
    await wipeOriginData(host);
    return okEnvelope({ ok: true });
  } catch (err) {
    return errorEnvelope(
      "wipe_failed",
      err && err.message ? String(err.message) : "Failed to clear site data"
    );
  }
}

async function handleSetDomainOverride(domain, state) {
  const d = normalizeHostname(domain);
  if (!d) return errorEnvelope("invalid_domain", "A valid domain is required");
  if (
    typeof state !== "string" ||
    !["auto", "block", "cookieblock", "allow"].includes(state)
  ) {
    return errorEnvelope("invalid_state", "Invalid override state");
  }
  if (!wasmReady) {
    return errorEnvelope("not_ready", wasmError || "Protection engine is not ready");
  }
  const res = shieldCallSync({
    cmd: "set_domain_override",
    domain: d,
    state: state === "auto" ? null : state,
    now_ms: Date.now(),
  });
  if (!res || res.ok !== true) {
    return errorEnvelope(
      "wasm_error",
      (res && res.error) || "Failed to update domain override"
    );
  }
  if (res.stats) updateLastStats(res.stats);
  addSeenDomain(d);
  persistSnapshot();
  return okEnvelope({ domains: getDomainsFromCore() });
}

async function handleRetry() {
  if (typeof initShieldWasm === "function" && typeof initShieldWasm.reset === "function") {
    try {
      initShieldWasm.reset();
    } catch (_e) {
      // Ignore reset failures; reload below still retries.
    }
  }
  initPromise = beginInit();
  await initPromise;
  return buildState();
}

async function handleMessage(msg) {
  switch (msg.type) {
    case "getState":
      return okEnvelope(await buildState());
    case "updateConfig":
      return handleUpdateConfig(msg.patch);
    case "resetConfig":
      return handleResetConfig();
    case "site":
      return handleSiteAction(msg);
    case "setDomainOverride":
      return handleSetDomainOverride(msg.domain, msg.state);
    case "retry":
      return okEnvelope(await handleRetry());
    default:
      return errorEnvelope("unsupported_message", `Unsupported message type: ${msg.type}`);
  }
}

async function restoreOpenTabs() {
  let tabs = [];
  try {
    tabs = await browser.tabs.query({});
  } catch (_e) {
    return;
  }
  if (!Array.isArray(tabs)) return;
  for (const tab of tabs) {
    if (!tab || typeof tab.id !== "number" || tab.id < 0) continue;
    const url = typeof tab.url === "string" ? tab.url : "";
    if (isHttpUrl(url)) {
      tabUrls.set(tab.id, url);
      tabHosts.set(tab.id, hostOf(url));
    }
    refreshTabBadge(tab.id, url || tabUrls.get(tab.id) || "");
  }
}

async function bootstrap() {
  try {
    await configLoadedPromise;
  } catch (_e) {
    // Defaults remain usable.
  }
  await Promise.all([
    restoreOpenTabs().catch(() => {}),
    initPromise ? initPromise.catch(() => {}) : Promise.resolve(),
  ]);
  await setupContextMenus().catch(() => {});
}

// Register webRequest listeners synchronously so cold-boot requests never leak past.
browser.webRequest.onBeforeRequest.addListener(
  handleBeforeRequest,
  { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
  ["blocking"]
);
browser.webRequest.onBeforeSendHeaders.addListener(
  handleBeforeSendHeaders,
  { urls: ["http://*/*", "https://*/*"] },
  ["blocking", "requestHeaders"]
);
browser.webRequest.onHeadersReceived.addListener(
  handleHeadersReceived,
  { urls: ["http://*/*", "https://*/*"] },
  ["blocking", "responseHeaders"]
);

addEventListenerSafe(browser.contextMenus && browser.contextMenus.onClicked, (info, tab) => {
  handleContextMenuClick(info, tab).catch(() => {});
});

addEventListenerSafe(browser.commands && browser.commands.onCommand, (command) => {
  if (command === "clear-cache") {
    clearCacheAndReload().catch(() => {});
  }
});

addEventListenerSafe(browser.tabs && browser.tabs.onUpdated, (tabId, changeInfo) => {
  if (typeof tabId !== "number" || !changeInfo) return;
  if (typeof changeInfo.url === "string" && changeInfo.url) {
    if (isHttpUrl(changeInfo.url)) {
      tabUrls.set(tabId, changeInfo.url);
      tabHosts.set(tabId, hostOf(changeInfo.url));
      refreshTabBadge(tabId, changeInfo.url);
    } else {
      tabUrls.delete(tabId);
      tabHosts.delete(tabId);
      tabThirdParties.delete(tabId);
      tabActionCount.delete(tabId);
      refreshTabBadge(tabId, "");
    }
  }
});

addEventListenerSafe(browser.tabs && browser.tabs.onActivated, (activeInfo) => {
  if (!activeInfo || typeof activeInfo.tabId !== "number") return;
  refreshTabBadge(activeInfo.tabId);
});

addEventListenerSafe(browser.tabs && browser.tabs.onRemoved, async (tabId) => {
  const closedHost = tabHosts.get(tabId) || "";
  tabUrls.delete(tabId);
  tabThirdParties.delete(tabId);
  tabHosts.delete(tabId);
  tabActionCount.delete(tabId);
  if (!closedHost) return;
  if (!isHostMatchList(closedHost, config.burn_on_close_hosts)) return;
  let stillOpen = false;
  for (const host of tabHosts.values()) {
    if (host === closedHost) {
      stillOpen = true;
      break;
    }
  }
  if (stillOpen) return;
  try {
    await wipeOriginData(closedHost);
  } catch (_e) {
    // Best-effort burn-on-close wipe.
  }
});

addEventListenerSafe(browser.storage && browser.storage.onChanged, (changes, areaName) => {
  if (areaName && areaName !== "local") return;
  if (!changes || !changes.config || !changes.config.newValue) return;
  const migrated = migrateConfig(changes.config.newValue);
  if (JSON.stringify(migrated) === JSON.stringify(config)) return;
  config = migrated;
  if (wasmReady) {
    const res = shieldCallSync({ cmd: "update_config", config: coreConfig() });
    if (res && res.ok === true) updateLastStats(res.stats);
  }
  refreshAllBadges();
});

browser.runtime.onMessage.addListener((msg) => {
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return undefined;
  return handleMessage(msg).catch((err) =>
    errorEnvelope("internal_error", err && err.message ? String(err.message) : String(err))
  );
});

configLoadedPromise = loadStoredConfig();
initPromise = beginInit();
void bootstrap().catch(() => {});
