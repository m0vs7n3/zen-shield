"use strict";

const CONFIG_SCHEMA = 3;
const BACKUP_SCHEMA = 1;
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
const MAX_SNAPSHOT_DOMAINS = 500;
const MAX_SNAPSHOT_FIRST_PARTIES = 100;
const MAX_LIST_ENTRIES = 256;
const TRACKER_STATES = ["allow", "cookieblock", "block"];
const TRACKER_STATE_SET = new Set(TRACKER_STATES);
const ENGINE_NAME = "zen-shield-wasm";
const PAGE_WIPE_CODE = `(function () {
  try { globalThis.localStorage.clear(); } catch (_e) {}
  try { globalThis.sessionStorage.clear(); } catch (_e) {}
  try {
    var cachesApi = globalThis.caches;
    if (cachesApi && typeof cachesApi.keys === "function") {
      cachesApi.keys().then(function (keys) {
        return Promise.all((keys || []).map(function (key) { return cachesApi.delete(key); }));
      }).catch(function () {});
    }
  } catch (_e) {}
  try {
    var idb = globalThis.indexedDB;
    if (idb && typeof idb.databases === "function") {
      idb.databases().then(function (dbs) {
        (dbs || []).forEach(function (db) {
          try { if (db && db.name) idb.deleteDatabase(db.name); } catch (_e) {}
        });
      }).catch(function () {});
    }
  } catch (_e) {}
  return true;
})()`;

let config = buildConfig(DEFAULT_CONFIG_VALUES, {});
let revision = 0;
let wasmReady = false;
let wasmError = null;
let lastStats = null;

let configLoadedPromise = Promise.resolve();
let storedSnapshot = null;

let initPromise = null;
let initAttempt = 0;
let initTimer = null;
let initResolve = null;

let mutationQueue = Promise.resolve();
let storageWriteDepth = 0;

// host -> { ips, cname, negative, expiresAt }
const dnsCache = new Map();
// host -> Promise<info> (single-flight while pending)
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

function enqueueMutation(task) {
  const run = mutationQueue.then(
    () => task(),
    () => task()
  );
  mutationQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function storageSetSafe(obj) {
  storageWriteDepth += 1;
  try {
    await browser.storage.local.set(obj);
  } finally {
    storageWriteDepth -= 1;
  }
}

async function storageRemoveSafe(keys) {
  storageWriteDepth += 1;
  try {
    if (browser.storage && browser.storage.local) {
      if (typeof browser.storage.local.remove === "function") {
        await browser.storage.local.remove(keys);
      } else if (typeof browser.storage.local.set === "function") {
        const list = Array.isArray(keys) ? keys : [keys];
        const patch = {};
        for (const key of list) patch[key] = null;
        await browser.storage.local.set(patch);
      }
    }
  } finally {
    storageWriteDepth -= 1;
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
      out[key] = normalizeHostList(patch[key]).slice(0, MAX_LIST_ENTRIES);
    } else if (Array.isArray(source[key])) {
      out[key] = normalizeHostList(source[key]).slice(0, MAX_LIST_ENTRIES);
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

function publicConfigOf(cfg) {
  return buildConfig(cfg || config, {});
}

function publicConfig() {
  return publicConfigOf(config);
}

function coreConfigOf(cfg) {
  return publicConfigOf(cfg);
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

function hostMatchesOrSubdomain(host, base) {
  if (!host || !base) return false;
  return host === base || host.endsWith(`.${base}`);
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
  if (!isPlainObject(value.domains)) return false;
  const domains = value.domains;
  const keys = Object.keys(domains);
  if (keys.length > MAX_SNAPSHOT_DOMAINS) return false;
  for (const domain of keys) {
    if (typeof domain !== "string") return false;
    const trimmed = domain.trim();
    if (!trimmed || trimmed.length > 253 || /[\s/?#\\]/.test(trimmed)) return false;
    const record = domains[domain];
    if (!isPlainObject(record)) return false;
    if (Object.prototype.hasOwnProperty.call(record, "first_parties")) {
      const parties = record.first_parties;
      if (!Array.isArray(parties) || parties.length > MAX_SNAPSHOT_FIRST_PARTIES) {
        return false;
      }
      for (const party of parties) {
        if (typeof party !== "string") return false;
        const pt = party.trim();
        if (!pt || pt.length > 253 || /[\s/?#\\]/.test(pt)) return false;
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, "signals") && record.signals !== undefined) {
      if (!isPlainObject(record.signals)) return false;
      for (const signalValue of Object.values(record.signals)) {
        if (typeof signalValue !== "boolean") return false;
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, "learned_state")) {
      if (!TRACKER_STATE_SET.has(record.learned_state)) return false;
    }
    if (Object.prototype.hasOwnProperty.call(record, "user_override")) {
      if (record.user_override !== null && !TRACKER_STATE_SET.has(record.user_override)) {
        return false;
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, "last_seen_ms")) {
      if (
        typeof record.last_seen_ms !== "number" ||
        !Number.isFinite(record.last_seen_ms) ||
        record.last_seen_ms < 0
      ) {
        return false;
      }
    }
  }
  return true;
}

async function clearStoredSnapshot() {
  storedSnapshot = null;
  try {
    await storageRemoveSafe("heuristicSnapshot");
  } catch (_e) {
    // Snapshot cleanup must never block init.
  }
}

async function loadStoredConfig() {
  let stored = null;
  try {
    stored = await browser.storage.local.get(["config", "heuristicSnapshot", "revision"]);
  } catch (_e) {
    stored = null;
  }
  if (stored && typeof stored === "object" && !Array.isArray(stored)) {
    const rawRevision = stored.revision;
    revision =
      typeof rawRevision === "number" && Number.isFinite(rawRevision) && rawRevision >= 0
        ? Math.trunc(rawRevision)
        : 0;
    const rawSnapshot = stored.heuristicSnapshot;
    if (rawSnapshot == null) {
      storedSnapshot = null;
    } else if (isValidSnapshotShape(rawSnapshot)) {
      storedSnapshot = rawSnapshot;
      for (const domain of Object.keys(rawSnapshot.domains).slice(0, MAX_SNAPSHOT_DOMAINS)) {
        addSeenDomain(domain);
      }
    } else {
      await clearStoredSnapshot();
    }
    const raw = stored.config;
    const migrated = migrateConfig(raw);
    config = migrated;
    if (!raw || JSON.stringify(raw) !== JSON.stringify(migrated)) {
      try {
        await storageSetSafe({ config: migrated });
      } catch (_e) {
        // Best-effort migration persistence.
      }
    }
  } else {
    storedSnapshot = null;
    config = migrateConfig(null);
    revision = 0;
  }
}

function resetBridgeGeneration() {
  try {
    if (typeof initShieldWasm === "function" && typeof initShieldWasm.reset === "function") {
      initShieldWasm.reset();
    }
  } catch (_e) {
    // Ignore bridge reset failures; a newer generation still starts below.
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
    // Invalidate the hung instantiation so a later retry is never pinned to it
    // and a late resolution cannot replace newer exports.
    resetBridgeGeneration();
    resolveDone();
  }, INIT_TIMEOUT_MS);

  (async () => {
    try {
      await configLoadedPromise;
      if (gen !== initAttempt || closed) return;
      const exportsAvailable = await initShieldWasm();
      if (gen !== initAttempt || closed) return;
      if (!exportsAvailable) {
        throw new Error("wasm_unavailable");
      }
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
        now_ms: Date.now(),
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
          now_ms: Date.now(),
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

function currentStats() {
  return lastStats || {};
}

function sanitizeDiagError(value) {
  if (value == null) return null;
  let text = String(value);
  const colon = text.indexOf(":");
  if (colon > 0 && /^[a-z0-9_]+$/i.test(text.slice(0, colon))) {
    text = text.slice(0, colon);
  }
  text = text
    .replace(/\bhttps?:\/\/\S+/gi, "[redacted]")
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi, "[redacted]")
    .replace(/\/\S+/g, "[redacted]")
    .trim();
  if (!text) return "error";
  if (text.length > 96) text = text.slice(0, 96);
  return text;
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
  // A top-level navigation is initiated only by what the browser reports
  // (originUrl/documentUrl). Never fall back to the tab's previous URL: a
  // typed address-bar navigation to a private host after visiting a public
  // page must keep an empty initiator and stay allowed.
  if (details.type === "main_frame") {
    return originUrl || documentUrl || "";
  }
  if (originUrl) return originUrl;
  if (documentUrl) return documentUrl;
  const tabId = details.tabId;
  if (typeof tabId === "number" && tabId >= 0) {
    return tabUrls.get(tabId) || "";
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
    const info = { ips, cname, negative };
    // Cache only successful resolutions, and only while this lookup is still
    // the current in-flight entry (a timed-out lookup must not cache late).
    if (dnsInflight.get(host) === tracked) {
      dnsCacheSet(host, {
        ips: info.ips,
        cname: info.cname,
        negative: info.negative,
        expiresAt: Date.now() + (negative ? DNS_NEGATIVE_TTL_MS : DNS_SUCCESS_TTL_MS),
      });
    }
    return info;
  })();

  const tracked = task.finally(() => {
    if (dnsInflight.get(host) === tracked) dnsInflight.delete(host);
  });
  dnsInflight.set(host, tracked);
  return tracked;
}

function waitForDns(host, timeoutMs) {
  const promise = resolveDnsSingleFlight(host);
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (dnsInflight.get(host) === promise) dnsInflight.delete(host);
      resolve({ timedOut: true, error: false, info: null });
    }, timeoutMs);
    promise.then(
      (info) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, error: false, info });
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (dnsInflight.get(host) === promise) dnsInflight.delete(host);
        resolve({ timedOut: false, error: true, info: null });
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
    origin_url: initiatorUrl,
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
  if (dec.redirect_url && dec.redirect_url !== details.url) {
    if (details.type === "main_frame" && typeof details.tabId === "number" && details.tabId >= 0) {
      tabUrls.set(details.tabId, dec.redirect_url);
      tabHosts.set(details.tabId, hostOf(dec.redirect_url));
    }
    bumpTabBadge(details.tabId);
    return { redirectUrl: dec.redirect_url };
  }
  return {};
}

function persistSnapshot() {
  return enqueueMutation(async () => {
    if (!wasmReady) return;
    try {
      const res = shieldCallSync({ cmd: "export_state", now_ms: Date.now() });
      if (!res || res.ok !== true || !res.snapshot) return;
      if (res.stats) updateLastStats(res.stats);
      if (JSON.stringify(res.snapshot) === JSON.stringify(storedSnapshot)) return;
      const nextRevision = revision + 1;
      try {
        await storageSetSafe({ heuristicSnapshot: res.snapshot, revision: nextRevision });
      } catch (_e) {
        return;
      }
      storedSnapshot = res.snapshot;
      revision = nextRevision;
    } catch (_e) {
      // Best-effort snapshot persistence.
    }
  }).catch(() => {});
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

function rollbackWasmConfig(targetConfig) {
  if (!wasmReady) return;
  try {
    shieldCallSync({
      cmd: "update_config",
      config: coreConfigOf(targetConfig || config),
      now_ms: Date.now(),
    });
  } catch (_err) {
    // Ignore rollback sync failure.
  }
}

async function saveConfigCandidate(nextConfig, failureMessage) {
  const previousConfig = config;
  const previousRevision = revision;
  const nextRevision = previousRevision + 1;
  // Persist first; only publish to memory and core once storage succeeded.
  try {
    await storageSetSafe({ config: nextConfig, revision: nextRevision });
  } catch (_e) {
    if (revision === previousRevision) {
      config = previousConfig;
    }
    return errorEnvelope("config_failed", failureMessage || "Failed to save configuration");
  }
  if (wasmReady) {
    const res = shieldCallSync({
      cmd: "update_config",
      config: coreConfigOf(nextConfig),
      now_ms: Date.now(),
    });
    if (!res || res.ok !== true) {
      if (revision === previousRevision) {
        try {
          await storageSetSafe({ config: previousConfig, revision: previousRevision });
        } catch (_e) {
          // Best-effort storage rollback.
        }
        rollbackWasmConfig(previousConfig);
      }
      return errorEnvelope("config_failed", "Failed to update protection engine");
    }
    if (res.stats) updateLastStats(res.stats);
  }
  config = nextConfig;
  revision = nextRevision;
  await refreshAllBadges();
  return okEnvelope({
    config: publicConfig(),
    revision,
    stats: formatStats(currentStats()),
  });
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
  const initiatorUrl = getInitiatorUrl(details);
  if (details.type === "main_frame") recordMainFrameNavigation(details);
  if (!wasmReady) {
    if (wasmError || !initPromise) return {};
    return initPromise.then(
      () => (wasmReady ? handleBeforeRequestReady(details, initiatorUrl) : {}),
      () => ({})
    );
  }
  return handleBeforeRequestReady(details, initiatorUrl);
}

function handleBeforeRequestReady(details, initiatorUrl) {
  const isMain = details.type === "main_frame";
  const method =
    typeof details.method === "string" && details.method.length > 0
      ? details.method
      : "GET";
  const res = shieldCallSync({
    cmd: "on_before_request",
    url: details.url,
    origin_url: initiatorUrl,
    is_main_frame: isMain,
    method,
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
      if (outcome.timedOut || outcome.error || !outcome.info) return {};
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
  const initiatorUrl = getInitiatorUrl(details);
  if (!wasmReady) {
    if (wasmError || !initPromise) return {};
    return initPromise.then(
      () => (wasmReady ? handleBeforeSendHeadersReady(details, initiatorUrl) : {}),
      () => ({})
    );
  }
  return handleBeforeSendHeadersReady(details, initiatorUrl);
}

function handleBeforeSendHeadersReady(details, initiatorUrl) {
  const requestHeaders = Array.isArray(details.requestHeaders) ? details.requestHeaders : [];
  const headers = requestHeaders.map((h) => ({
    name: String((h && h.name) || ""),
    value: typeof (h && h.value) === "string" ? h.value : "",
  }));
  const res = shieldCallSync({
    cmd: "on_before_send_headers",
    url: details.url,
    origin_url: initiatorUrl,
    is_main_frame: details.type === "main_frame",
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
  if (!isHttpUrl(details.url)) return {};
  const initiatorUrl = getInitiatorUrl(details);
  if (!wasmReady) {
    if (wasmError || !initPromise) return {};
    return initPromise.then(
      () => (wasmReady ? handleHeadersReceivedReady(details, initiatorUrl) : {}),
      () => ({})
    );
  }
  return handleHeadersReceivedReady(details, initiatorUrl);
}

function handleHeadersReceivedReady(details, initiatorUrl) {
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
    origin_url: initiatorUrl,
    is_main_frame: details.type === "main_frame",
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

async function collectOpenTabsSafe() {
  try {
    const tabs = await browser.tabs.query({});
    return Array.isArray(tabs) ? tabs : [];
  } catch (_e) {
    return [];
  }
}

function tabHostOf(tab) {
  if (!tab) return "";
  if (typeof tab.url === "string" && tab.url) {
    return isHttpUrl(tab.url) ? hostOf(tab.url) : "";
  }
  if (typeof tab.id === "number" && tab.id >= 0) {
    const url = tabUrls.get(tab.id) || "";
    return isHttpUrl(url) ? hostOf(url) : "";
  }
  return "";
}

function clearPageDataInPage() {
  try {
    globalThis.localStorage.clear();
  } catch (_e) {
    // Ignore inaccessible storage.
  }
  try {
    globalThis.sessionStorage.clear();
  } catch (_e) {
    // Ignore inaccessible storage.
  }
  try {
    const cachesApi = globalThis.caches;
    if (cachesApi && typeof cachesApi.keys === "function") {
      cachesApi
        .keys()
        .then((keys) => Promise.all((keys || []).map((key) => cachesApi.delete(key))))
        .catch(() => {});
    }
  } catch (_e) {
    // Cache API may be unavailable.
  }
  try {
    const idb = globalThis.indexedDB;
    if (idb && typeof idb.databases === "function") {
      idb
        .databases()
        .then((dbs) => {
          for (const db of dbs || []) {
            try {
              if (db && db.name) idb.deleteDatabase(db.name);
            } catch (_e) {
              // Ignore delete failures.
            }
          }
        })
        .catch(() => {});
    }
  } catch (_e) {
    // IndexedDB may be unavailable.
  }
  return true;
}

async function clearTabPageData(tabIds) {
  const results = [];
  for (const tabId of tabIds) {
    if (typeof tabId !== "number" || tabId < 0) continue;
    try {
      if (browser.tabs && typeof browser.tabs.executeScript === "function") {
        const result = await browser.tabs.executeScript(tabId, { code: PAGE_WIPE_CODE });
        results.push({ tabId, ok: true, result });
      } else if (
        browser.scripting &&
        typeof browser.scripting.executeScript === "function"
      ) {
        const result = await browser.scripting.executeScript({
          target: { tabId },
          func: clearPageDataInPage,
        });
        results.push({ tabId, ok: true, result });
      }
    } catch (_e) {
      results.push({ tabId, ok: false });
    }
  }
  return results;
}

async function wipeSiteData(host) {
  const tabs = await collectOpenTabsSafe();
  const hostSet = new Set([host]);
  const tabIds = [];
  for (const tab of tabs) {
    if (!tab || typeof tab.id !== "number" || tab.id < 0) continue;
    const tabHost = tabHostOf(tab);
    if (!tabHost) continue;
    if (hostMatchesOrSubdomain(tabHost, host)) {
      hostSet.add(tabHost);
      tabIds.push(tab.id);
    }
  }
  const hosts = Array.from(hostSet);
  let browseError = null;
  try {
    await browser.browsingData.remove(
      { hostnames: hosts },
      {
        cookies: true,
        localStorage: true,
        indexedDB: true,
        serviceWorkers: true,
      }
    );
  } catch (err) {
    browseError = err;
  }
  const results = await clearTabPageData(tabIds);
  if (browseError) throw browseError;
  return { hosts, results };
}

async function wipeOriginDataHosts(hosts) {
  await browser.browsingData.remove(
    { hostnames: hosts },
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
    const domain = typeof st.domain === "string" ? st.domain.trim().toLowerCase().replace(/\.$/, "") : "";
    if (!domain || dedupe.has(domain)) continue;
    const overrideRaw =
      st.user_override != null
        ? st.user_override
        : st.override_state != null
          ? st.override_state
          : null;
    let state = "auto";
    if (typeof overrideRaw === "string" && TRACKER_STATE_SET.has(overrideRaw)) {
      state = overrideRaw;
    }
    const effectiveRaw =
      st.effective_state != null
        ? st.effective_state
        : st.effectiveState != null
          ? st.effectiveState
          : state !== "auto"
            ? state
            : "allow";
    const effectiveState =
      typeof effectiveRaw === "string" && TRACKER_STATE_SET.has(effectiveRaw)
        ? effectiveRaw
        : "allow";
    const rawSeen = st.seen_sites != null ? st.seen_sites : st.seenSites;
    const seenSites = Number.isFinite(Number(rawSeen))
      ? Math.max(0, Math.trunc(Number(rawSeen)))
      : 0;
    const sig = st.signals && typeof st.signals === "object" ? st.signals : {};
    const signals = {
      cookie_entropy: Boolean(sig.cookie_entropy),
      set_cookie_entropy: Boolean(sig.set_cookie_entropy),
      etag_reid: Boolean(sig.etag_reid),
      query_id_entropy: Boolean(sig.query_id_entropy),
      cname_cloaked: Boolean(sig.cname_cloaked),
    };
    const anySignal =
      signals.cookie_entropy ||
      signals.set_cookie_entropy ||
      signals.etag_reid ||
      signals.query_id_entropy ||
      signals.cname_cloaked;
    if (seenSites === 0 && state === "auto" && effectiveState === "allow" && !anySignal) {
      continue;
    }
    dedupe.add(domain);
    out.push({ domain, state, effectiveState, seenSites, signals });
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
  const stats = formatStats(statsSource);
  const domains = coreState ? mapDomainStatuses(coreState) : [];
  const diagnostics = {
    engine: ENGINE_NAME,
    wasmReady: wasmReady === true,
    schema: CONFIG_SCHEMA,
    learnedDomains: stats.learnedTrackers,
    statsSince: "session",
    lastError: wasmReady ? null : sanitizeDiagError(wasmError),
  };
  return {
    ready: wasmReady === true,
    error: wasmReady ? null : wasmError || null,
    revision,
    host,
    isHttp,
    paused: Boolean(host && isHostMatchList(host, config.allowlist_hosts)),
    burnOnClose: Boolean(host && isHostMatchList(host, config.burn_on_close_hosts)),
    config: publicConfig(),
    stats,
    domains,
    diagnostics,
  };
}

function handleUpdateConfig(msg) {
  return enqueueMutation(async () => {
    const patch = msg && msg.patch;
    if (!isPlainObject(patch)) {
      return errorEnvelope("invalid_config", "patch must be an object");
    }
    if (msg.baseRevision !== undefined && msg.baseRevision !== null) {
      if (typeof msg.baseRevision !== "number" || msg.baseRevision !== revision) {
        return errorEnvelope("stale_revision", "Configuration changed; refresh and try again");
      }
    }
    for (const key of LIST_CONFIG_KEYS) {
      if (
        Object.prototype.hasOwnProperty.call(patch, key) &&
        Array.isArray(patch[key]) &&
        patch[key].length > MAX_LIST_ENTRIES
      ) {
        return errorEnvelope(
          "invalid_config",
          `${key} cannot contain more than ${MAX_LIST_ENTRIES} entries`
        );
      }
    }
    const clean = sanitizeConfigPatch(patch);
    const next = buildConfig(config, clean);
    if (JSON.stringify(next) === JSON.stringify(config)) {
      return okEnvelope({
        config: publicConfig(),
        revision,
        stats: formatStats(currentStats()),
      });
    }
    return saveConfigCandidate(next, "Failed to save configuration");
  });
}

function handleResetConfig(msg) {
  return enqueueMutation(async () => {
    const scope = msg && msg.scope !== undefined ? msg.scope : "settings";
    if (scope !== "settings") {
      return errorEnvelope("invalid_config", "Unsupported reset scope");
    }
    if (msg && msg.baseRevision !== undefined && msg.baseRevision !== null) {
      if (typeof msg.baseRevision !== "number" || msg.baseRevision !== revision) {
        return errorEnvelope("stale_revision", "Configuration changed; refresh and try again");
      }
    }
    const next = buildConfig(DEFAULT_CONFIG_VALUES, {});
    if (JSON.stringify(next) === JSON.stringify(config)) {
      return okEnvelope({
        config: publicConfig(),
        revision,
        stats: formatStats(currentStats()),
      });
    }
    return saveConfigCandidate(next, "Failed to reset configuration");
  });
}

function handleClearLearned() {
  return enqueueMutation(async () => {
    if (!wasmReady) {
      return errorEnvelope("not_ready", wasmError || "Protection engine is not ready");
    }
    const previousRevision = revision;
    const pre = shieldCallSync({ cmd: "export_state", now_ms: Date.now() });
    const preSnapshot = pre && pre.ok === true && pre.snapshot ? pre.snapshot : null;
    const res = shieldCallSync({ cmd: "clear_learned", now_ms: Date.now() });
    if (!res || res.ok !== true) {
      return errorEnvelope("wasm_error", (res && res.error) || "Failed to clear learned trackers");
    }
    if (res.stats) updateLastStats(res.stats);
    const exp = shieldCallSync({ cmd: "export_state", now_ms: Date.now() });
    if (!exp || exp.ok !== true) {
      if (revision === previousRevision && preSnapshot) {
        const restored = shieldCallSync({
          cmd: "import_state",
          snapshot: preSnapshot,
          now_ms: Date.now(),
        });
        if (restored && restored.ok === true && restored.stats) updateLastStats(restored.stats);
      }
      return errorEnvelope("wasm_error", (exp && exp.error) || "Failed to export state");
    }
    if (exp.stats) updateLastStats(exp.stats);
    const snapshot = exp.snapshot || null;
    const nextRevision = previousRevision + 1;
    try {
      if (snapshot) {
        await storageSetSafe({ heuristicSnapshot: snapshot, revision: nextRevision });
      } else {
        await storageRemoveSafe("heuristicSnapshot");
        await storageSetSafe({ revision: nextRevision });
      }
    } catch (_e) {
      // Persisting failed: roll back the core learner so memory and storage
      // never diverge (otherwise cleared state could resurrect on restart).
      if (revision === previousRevision && preSnapshot) {
        const restored = shieldCallSync({
          cmd: "import_state",
          snapshot: preSnapshot,
          now_ms: Date.now(),
        });
        if (restored && restored.ok === true && restored.stats) updateLastStats(restored.stats);
      }
      return errorEnvelope("config_failed", "Failed to save learned state");
    }
    storedSnapshot = snapshot;
    revision = nextRevision;
    return okEnvelope({ stats: formatStats(currentStats()), revision });
  });
}

function handleResetStats() {
  return enqueueMutation(async () => {
    if (!wasmReady) {
      return errorEnvelope("not_ready", wasmError || "Protection engine is not ready");
    }
    const res = shieldCallSync({ cmd: "reset_stats", now_ms: Date.now() });
    if (!res || res.ok !== true) {
      return errorEnvelope("wasm_error", (res && res.error) || "Failed to reset statistics");
    }
    lastStats = res.stats && typeof res.stats === "object" ? res.stats : null;
    return okEnvelope({ stats: formatStats(lastStats), revision });
  });
}

function handleExportSettings() {
  return enqueueMutation(async () => {
    const backup = {
      schema: BACKUP_SCHEMA,
      config: publicConfig(),
      exportedAt: new Date(Date.now()).toISOString(),
    };
    return okEnvelope({ backup, json: JSON.stringify(backup) });
  });
}

function validateImportedBackup(raw) {
  if (!isPlainObject(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (key !== "schema" && key !== "config" && key !== "exportedAt") return null;
  }
  if (raw.schema !== BACKUP_SCHEMA) return null;
  if (!isPlainObject(raw.config)) return null;
  if (
    Object.prototype.hasOwnProperty.call(raw, "exportedAt") &&
    typeof raw.exportedAt !== "string" &&
    typeof raw.exportedAt !== "number"
  ) {
    return null;
  }
  const cfg = raw.config;
  const allowed = new Set(["schema", ...BOOLEAN_CONFIG_KEYS, ...NUMBER_CONFIG_KEYS, ...LIST_CONFIG_KEYS]);
  const clean = {};
  for (const key of Object.keys(cfg)) {
    if (!allowed.has(key)) return null;
    const value = cfg[key];
    if (key === "schema") {
      if (value !== CONFIG_SCHEMA) return null;
      continue;
    }
    if (BOOLEAN_CONFIG_KEYS.includes(key)) {
      if (typeof value !== "boolean") return null;
      clean[key] = value;
      continue;
    }
    if (NUMBER_CONFIG_KEYS.includes(key)) {
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
        return null;
      }
      const spec = NUMBER_CONFIG_SPEC[key];
      if (value < spec.min || value > spec.max) return null;
      clean[key] = value;
      continue;
    }
    if (LIST_CONFIG_KEYS.includes(key)) {
      if (!Array.isArray(value) || value.length > MAX_LIST_ENTRIES) return null;
      for (const entry of value) {
        if (typeof entry !== "string") return null;
        if (!normalizeHostname(entry)) return null;
      }
      clean[key] = normalizeHostList(value);
    }
  }
  return buildConfig(DEFAULT_CONFIG_VALUES, clean);
}

function handleImportSettings(msg) {
  return enqueueMutation(async () => {
    let raw = null;
    if (msg && msg.backup !== undefined) {
      if (isPlainObject(msg.backup)) {
        raw = msg.backup;
      } else if (typeof msg.backup === "string") {
        try {
          raw = JSON.parse(msg.backup);
        } catch (_e) {
          raw = null;
        }
      }
    } else if (msg && typeof msg.json === "string") {
      try {
        raw = JSON.parse(msg.json);
      } catch (_e) {
        raw = null;
      }
    } else if (msg && isPlainObject(msg.json)) {
      raw = msg.json;
    }
    const next = validateImportedBackup(raw);
    if (!next) {
      return errorEnvelope("invalid_backup", "Settings backup is invalid or incompatible");
    }
    if (JSON.stringify(next) === JSON.stringify(config)) {
      return okEnvelope({
        config: publicConfig(),
        revision,
        stats: formatStats(currentStats()),
      });
    }
    return saveConfigCandidate(next, "Failed to import settings");
  });
}

function handleSetDomainOverride(msg) {
  return enqueueMutation(async () => {
    const domain = normalizeHostname(msg && msg.domain);
    if (!domain) return errorEnvelope("invalid_domain", "A valid domain is required");
    const state = msg && msg.state;
    if (
      typeof state !== "string" ||
      (state !== "auto" && !TRACKER_STATE_SET.has(state))
    ) {
      return errorEnvelope("invalid_state", "Invalid override state");
    }
    if (!wasmReady) {
      return errorEnvelope("not_ready", wasmError || "Protection engine is not ready");
    }
    let previousSnapshot = null;
    const before = shieldCallSync({ cmd: "export_state", now_ms: Date.now() });
    if (before && before.ok === true && before.snapshot) {
      previousSnapshot = before.snapshot;
    }
    const res = shieldCallSync({
      cmd: "set_domain_override",
      domain,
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
    addSeenDomain(domain);
    const exp = shieldCallSync({ cmd: "export_state", now_ms: Date.now() });
    if (!exp || exp.ok !== true) {
      if (previousSnapshot) {
        shieldCallSync({ cmd: "import_state", snapshot: previousSnapshot, now_ms: Date.now() });
      }
      return errorEnvelope("wasm_error", (exp && exp.error) || "Failed to export state");
    }
    if (exp.stats) updateLastStats(exp.stats);
    const previousRevision = revision;
    const nextRevision = previousRevision + 1;
    try {
      if (exp.snapshot) {
        await storageSetSafe({ heuristicSnapshot: exp.snapshot, revision: nextRevision });
        storedSnapshot = exp.snapshot;
      } else {
        await storageSetSafe({ revision: nextRevision });
      }
    } catch (_e) {
      if (revision === previousRevision && previousSnapshot) {
        shieldCallSync({ cmd: "import_state", snapshot: previousSnapshot, now_ms: Date.now() });
      }
      return errorEnvelope("config_failed", "Failed to save domain override");
    }
    revision = nextRevision;
    const domains = getDomainsFromCore();
    return okEnvelope({
      domains,
      stats: formatStats(currentStats()),
      revision,
    });
  });
}

function handleSiteAction(msg) {
  const action = typeof (msg && msg.action) === "string" ? msg.action : "";
  if (action === "clearCache") {
    return enqueueMutation(async () => {
      try {
        await clearCacheAndReload();
        return okEnvelope({ ok: true, revision });
      } catch (err) {
        return errorEnvelope(
          "clear_failed",
          err && err.message ? String(err.message) : "Failed to clear cache"
        );
      }
    });
  }
  if (action === "wipe") {
    const host = normalizeHostname(msg && msg.host);
    if (!host) {
      return Promise.resolve(errorEnvelope("invalid_host", "A valid host is required"));
    }
    return enqueueMutation(async () => {
      try {
        const result = await wipeSiteData(host);
        return okEnvelope({
          ok: true,
          hosts: result.hosts.length,
          results: result.results,
          revision,
        });
      } catch (err) {
        return errorEnvelope(
          "wipe_failed",
          err && err.message ? String(err.message) : "Failed to clear site data"
        );
      }
    });
  }
  if (action === "pause" || action === "resume") {
    const host = normalizeHostname(msg && msg.host);
    if (!host) {
      return Promise.resolve(errorEnvelope("invalid_host", "A valid host is required"));
    }
    return enqueueMutation(async () => {
      let next;
      if (action === "pause") {
        const list = normalizeHostList([...config.allowlist_hosts, host]);
        if (list.length > MAX_LIST_ENTRIES) {
          return errorEnvelope("invalid_config", "Paused sites list is full");
        }
        next = buildConfig(config, { allowlist_hosts: list });
      } else {
        const list = config.allowlist_hosts.filter(
          (entry) => !(entry === host || host.endsWith(`.${entry}`))
        );
        next = buildConfig(config, { allowlist_hosts: normalizeHostList(list) });
      }
      if (JSON.stringify(next) === JSON.stringify(config)) {
        return okEnvelope({
          ok: true,
          config: publicConfig(),
          revision,
          stats: formatStats(currentStats()),
        });
      }
      const saved = await saveConfigCandidate(next, "Failed to save configuration");
      if (!saved.ok) return saved;
      return okEnvelope({
        ok: true,
        config: publicConfig(),
        revision,
        stats: formatStats(currentStats()),
      });
    });
  }
  return Promise.resolve(errorEnvelope("site_failed", "Unknown site action"));
}

async function handleRetry() {
  if (wasmReady) {
    // Re-init the live engine in place: keep learner and session stats, never
    // replace it with a fresh zero-stat instance.
    const res = shieldCallSync({
      cmd: "init",
      config: coreConfig(),
      snapshot: null,
      now_ms: Date.now(),
    });
    if (res && res.ok === true) {
      wasmError = null;
      updateLastStats(res.stats);
      return buildState();
    }
    wasmReady = false;
    wasmError = res && res.error ? String(res.error) : "init_failed";
  }
  resetBridgeGeneration();
  initPromise = beginInit();
  await initPromise;
  return buildState();
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
    return errorEnvelope("invalid_message", "Message must be an object with a type");
  }
  switch (msg.type) {
    case "getState":
      return okEnvelope(await buildState());
    case "updateConfig":
      return handleUpdateConfig(msg);
    case "resetConfig":
      return handleResetConfig(msg);
    case "clearLearned":
      return handleClearLearned();
    case "resetStats":
      return handleResetStats();
    case "exportSettings":
      return handleExportSettings();
    case "importSettings":
      return handleImportSettings(msg);
    case "site":
      return handleSiteAction(msg);
    case "setDomainOverride":
      return handleSetDomainOverride(msg);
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

async function handleTabRemoved(tabId) {
  const closedHost = tabHosts.get(tabId) || hostOf(tabUrls.get(tabId) || "");
  tabUrls.delete(tabId);
  tabThirdParties.delete(tabId);
  tabHosts.delete(tabId);
  tabActionCount.delete(tabId);
  if (!closedHost) return;
  const matchingEntries = config.burn_on_close_hosts.filter((entry) =>
    hostMatchesOrSubdomain(closedHost, entry)
  );
  if (matchingEntries.length === 0) return;
  const remainingHosts = [];
  for (const [id, host] of tabHosts.entries()) {
    if (id !== tabId && host) remainingHosts.push(host);
  }
  const entriesToWipe = [];
  for (const entry of matchingEntries) {
    const stillOpen = remainingHosts.some((host) => hostMatchesOrSubdomain(host, entry));
    if (!stillOpen && !entriesToWipe.includes(entry)) entriesToWipe.push(entry);
  }
  if (entriesToWipe.length === 0) return;
  const hosts = [];
  for (const entry of entriesToWipe) {
    if (!hosts.includes(entry)) hosts.push(entry);
  }
  if (!hosts.includes(closedHost)) hosts.push(closedHost);
  try {
    await wipeOriginDataHosts(hosts);
  } catch (_e) {
    // Best-effort burn-on-close wipe.
  }
}

async function bootstrap() {
  await Promise.all([
    restoreOpenTabs().catch(() => {}),
    configLoadedPromise.catch(() => {}),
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

addEventListenerSafe(browser.tabs && browser.tabs.onUpdated, (tabId, changeInfo, tab) => {
  if (typeof tabId !== "number" || !changeInfo) return;
  let url = typeof changeInfo.url === "string" && changeInfo.url ? changeInfo.url : "";
  if (!url && tab && typeof tab.url === "string" && tab.url) {
    url = tab.url;
  }
  if (!url) return;
  if (isHttpUrl(url)) {
    tabUrls.set(tabId, url);
    tabHosts.set(tabId, hostOf(url));
    refreshTabBadge(tabId, url);
  } else {
    tabUrls.delete(tabId);
    tabHosts.delete(tabId);
    tabThirdParties.delete(tabId);
    tabActionCount.delete(tabId);
    refreshTabBadge(tabId, "");
  }
});

addEventListenerSafe(browser.tabs && browser.tabs.onActivated, (activeInfo) => {
  if (!activeInfo || typeof activeInfo.tabId !== "number") return;
  const tabId = activeInfo.tabId;
  const refresh = async () => {
    let url = tabUrls.get(tabId) || "";
    try {
      if (browser.tabs && typeof browser.tabs.get === "function") {
        const tab = await browser.tabs.get(tabId);
        if (tab && typeof tab.url === "string" && tab.url) {
          url = tab.url;
          if (isHttpUrl(url)) {
            tabUrls.set(tabId, url);
            tabHosts.set(tabId, hostOf(url));
          } else {
            tabUrls.delete(tabId);
            tabHosts.delete(tabId);
            tabThirdParties.delete(tabId);
            tabActionCount.delete(tabId);
          }
        }
      }
    } catch (_e) {
      // Tab may have closed before lookup.
    }
    refreshTabBadge(tabId, url);
  };
  refresh().catch(() => {});
});

addEventListenerSafe(browser.tabs && browser.tabs.onRemoved, (tabId) => {
  handleTabRemoved(tabId).catch(() => {});
});

addEventListenerSafe(browser.storage && browser.storage.onChanged, (changes, areaName) => {
  if (areaName && areaName !== "local") return;
  if (storageWriteDepth > 0) return;
  if (!changes || typeof changes !== "object") return;
  if (!changes.config) return;
  const migrated = migrateConfig(changes.config.newValue);
  const storedRev =
    changes.revision &&
    typeof changes.revision.newValue === "number" &&
    Number.isFinite(changes.revision.newValue) &&
    changes.revision.newValue >= 0
      ? Math.trunc(changes.revision.newValue)
      : null;
  enqueueMutation(async () => {
    if (JSON.stringify(migrated) === JSON.stringify(config)) return;
    let nextRevision = revision + 1;
    if (storedRev !== null && storedRev > revision) nextRevision = storedRev;
    if (wasmReady) {
      const res = shieldCallSync({
        cmd: "update_config",
        config: coreConfigOf(migrated),
        now_ms: Date.now(),
      });
      if (res && res.ok === true && res.stats) updateLastStats(res.stats);
    }
    config = migrated;
    revision = nextRevision;
    await refreshAllBadges();
  }).catch(() => {});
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
