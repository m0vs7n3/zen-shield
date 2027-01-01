(function () {
  "use strict";

  const TOAST_DEFAULT = "Changes save automatically.";
  const TOAST_MS = 2800;
  const REFRESH_DEBOUNCE_MS = 80;
  const READY_REASON = "Protection is unavailable. Retry above to change settings.";

  const DOMAIN_STATES = ["auto", "allow", "cookieblock", "block"];
  const DOMAIN_LABELS = {
    auto: "Auto",
    allow: "Allow",
    cookieblock: "Block cookies",
    block: "Block",
  };
  const DOMAIN_TITLES = {
    auto: "Auto: use Shield's default rule",
    allow: "Allow: don't block requests to this domain",
    cookieblock: "Block cookies: strip cookies and referrer for this domain",
    block: "Block: block all requests to this domain",
  };

  const SITE_LIST_KEYS = {
    paused: {
      configKey: "allowlist_hosts",
      inputId: "paused-site-input",
      errorId: "paused-site-error",
      addButtonId: "add-paused-btn",
      listId: "paused-site-list",
      emptyText: "No paused sites.",
      shortLabel: "paused sites",
      addedToast: "Added to paused sites",
      removedToast: "Removed from paused sites",
    },
    burn: {
      configKey: "burn_on_close_hosts",
      inputId: "burn-site-input",
      errorId: "burn-site-error",
      addButtonId: "add-burn-btn",
      listId: "burn-site-list",
      emptyText: "No burn-on-close sites.",
      shortLabel: "burn on close",
      addedToast: "Added to burn on close",
      removedToast: "Removed from burn on close",
    },
  };

  const DEFAULT_CONFIG = {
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
    dns_timeout_ms: 25,
    gpc_enabled: true,
    referer_trim_enabled: true,
    allowlist_hosts: [],
    burn_on_close_hosts: [],
  };

  const GROUPS = {
    protection: { noteId: "note-protection", parentKey: null, parentLabel: "" },
    url: {
      noteId: "note-url",
      parentKey: "url_cleaner_enabled",
      parentLabel: "Clean URLs",
    },
    tracker: {
      noteId: "note-tracker",
      parentKey: "heuristic_enabled",
      parentLabel: "Learn new trackers",
    },
    lan: {
      noteId: "note-lan",
      parentKey: "lan_guard_enabled",
      parentLabel: "LAN & DNS guard",
    },
    headers: { noteId: "note-headers", parentKey: null, parentLabel: "" },
  };

  const CONTROL_DEFS = [
    { key: "enabled", group: "protection", kind: "toggle" },
    { key: "url_cleaner_enabled", group: "url", kind: "toggle" },
    { key: "url_strip_params", group: "url", kind: "toggle", parent: "url_cleaner_enabled" },
    { key: "url_unwrap_redirects", group: "url", kind: "toggle", parent: "url_cleaner_enabled" },
    { key: "heuristic_enabled", group: "tracker", kind: "toggle" },
    { key: "heuristic_learn_cookies", group: "tracker", kind: "toggle", parent: "heuristic_enabled" },
    { key: "heuristic_learn_query_ids", group: "tracker", kind: "toggle", parent: "heuristic_enabled" },
    { key: "heuristic_learn_etags", group: "tracker", kind: "toggle", parent: "heuristic_enabled" },
    { key: "heuristic_learn_cname", group: "tracker", kind: "toggle", parent: "heuristic_enabled" },
    { key: "tracking_threshold", group: "tracker", kind: "select", parent: "heuristic_enabled" },
    { key: "strict_block_learned", group: "tracker", kind: "toggle" },
    { key: "cookie_protection_enabled", group: "tracker", kind: "toggle" },
    { key: "lan_guard_enabled", group: "lan", kind: "toggle" },
    { key: "lan_block_private_ips", group: "lan", kind: "toggle", parent: "lan_guard_enabled" },
    { key: "lan_block_dns_rebinding", group: "lan", kind: "toggle", parent: "lan_guard_enabled" },
    { key: "lan_block_cname_cloaking", group: "lan", kind: "toggle", parent: "lan_guard_enabled" },
    { key: "dns_timeout_ms", group: "lan", kind: "number", parent: "lan_guard_enabled" },
    { key: "gpc_enabled", group: "headers", kind: "toggle" },
    { key: "referer_trim_enabled", group: "headers", kind: "toggle" },
  ];

  const FRIENDLY_ERRORS = {
    not_ready: "Protection is still starting.",
    wasm_not_ready: "Protection is still starting.",
    init_failed: "Protection couldn't start. Try again.",
    invalid_host: "That site address can't be used.",
    invalid_domain: "That domain can't be changed.",
    invalid_state: "That rule can't be applied.",
    invalid_config: "That setting couldn't be saved.",
    invalid_backup: "That backup isn't valid. Nothing changed.",
    storage_failed: "That setting couldn't be saved.",
    config_failed: "That setting couldn't be saved.",
    wipe_failed: "Couldn't clear site data. Try again.",
    clear_failed: "Couldn't clear the cache. Try again.",
    site_failed: "That site action failed. Try again.",
    stale_revision: "Settings changed elsewhere. Refreshed to the latest state.",
    timeout: "Shield took too long to respond. Try again.",
    busy: "Shield is busy. Try again.",
    transport: "Shield isn't responding. Try again.",
    malformed: "Shield sent an unexpected response. Try again.",
  };

  const SAFE_DIAGNOSTIC_ERRORS = new Set([
    ...Object.keys(FRIENDLY_ERRORS),
    "internal_error",
    "unsupported_message",
    "invalid_snapshot",
    "wasm_error",
    "init_timeout",
    "dns_failed",
    "unknown_error",
    "queue_failed",
  ]);

  let state = null;
  let initialized = false;
  let activeTab = "overview";
  let wipeConfirmOpen = false;
  let resetConfirmOpen = false;
  let resetLearnedConfirmOpen = false;
  let pendingRender = false;
  let refreshTimer = null;
  let toastTimer = null;
  let lastSiteKey = "";
  let renderedDomainsKey = "";
  let renderedSitesKey = "";
  let domainFilter = "all";
  let domainQuery = "";
  let exportText = "";
  let diagnosticsText = "";
  let mutationChain = Promise.resolve();

  const domainRefs = new Map();
  const pendingConfig = new Set();
  const pendingDomains = new Set();
  const siteErrors = { paused: "", burn: "" };
  const siteRemoveRefs = { paused: new Map(), burn: new Map() };
  const busy = {
    pause: false,
    wipe: false,
    cache: false,
    retry: false,
    reset: false,
    burn: false,
    resetStats: false,
    clearLearned: false,
    sites: false,
    export: false,
    import: false,
    copyJson: false,
    diagnostics: false,
  };

  function $(id) {
    return typeof document !== "undefined" && document.getElementById
      ? document.getElementById(id)
      : null;
  }

  function clampInt(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  }

  function parseIntegerInRange(raw, min, max) {
    const text = String(raw == null ? "" : raw).trim();
    if (!/^-?\d+$/.test(text)) return null;
    const num = Number(text);
    if (!Number.isInteger(num) || num < min || num > max) return null;
    return num;
  }

  function normalizeStringList(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const value = String(item == null ? "" : item).trim().toLowerCase();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out;
  }

  function normalizeConfig(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
      ...src,
      enabled: src.enabled !== false,
      url_cleaner_enabled: src.url_cleaner_enabled !== false,
      url_strip_params: src.url_strip_params !== false,
      url_unwrap_redirects: src.url_unwrap_redirects !== false,
      heuristic_enabled: src.heuristic_enabled !== false,
      heuristic_learn_cookies: src.heuristic_learn_cookies !== false,
      heuristic_learn_query_ids: src.heuristic_learn_query_ids !== false,
      heuristic_learn_etags: src.heuristic_learn_etags !== false,
      heuristic_learn_cname: src.heuristic_learn_cname !== false,
      tracking_threshold: clampInt(src.tracking_threshold, 2, 5, DEFAULT_CONFIG.tracking_threshold),
      strict_block_learned: src.strict_block_learned === true,
      cookie_protection_enabled: src.cookie_protection_enabled !== false,
      lan_guard_enabled: src.lan_guard_enabled !== false,
      lan_block_private_ips: src.lan_block_private_ips !== false,
      lan_block_dns_rebinding: src.lan_block_dns_rebinding !== false,
      lan_block_cname_cloaking: src.lan_block_cname_cloaking !== false,
      dns_timeout_ms: clampInt(src.dns_timeout_ms, 10, 250, DEFAULT_CONFIG.dns_timeout_ms),
      gpc_enabled: src.gpc_enabled !== false,
      referer_trim_enabled: src.referer_trim_enabled !== false,
      allowlist_hosts: normalizeStringList(src.allowlist_hosts),
      burn_on_close_hosts: normalizeStringList(src.burn_on_close_hosts),
    };
  }

  function safeCount(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.trunc(num);
  }

  function normalizeStats(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
      blocked: safeCount(src.blocked),
      cookieblocked: safeCount(src.cookieblocked),
      urlsCleaned: safeCount(src.urlsCleaned),
      learnedTrackers: safeCount(src.learnedTrackers),
    };
  }

  function normalizeSignals(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
      cookie_entropy: Boolean(src.cookie_entropy || src.cookieEntropy),
      set_cookie_entropy: Boolean(src.set_cookie_entropy || src.setCookieEntropy),
      etag_reid: Boolean(src.etag_reid || src.etagReid),
      query_id_entropy: Boolean(src.query_id_entropy || src.queryIdEntropy),
      cname_cloaked: Boolean(src.cname_cloaked || src.cnameCloaked),
    };
  }

  function normalizeDiagnostics(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
      engine: typeof src.engine === "string" ? src.engine : null,
      wasmReady: src.wasmReady === true,
      schema: safeCount(src.schema) || 3,
      learnedDomains: safeCount(src.learnedDomains),
      statsSince: typeof src.statsSince === "string" ? src.statsSince : "session",
      lastError: typeof src.lastError === "string" && src.lastError ? src.lastError : null,
    };
  }

  function normalizeDomains(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const domain = typeof item.domain === "string" ? item.domain.trim() : "";
      if (!domain) continue;
      const stateName = DOMAIN_STATES.includes(item.state) ? item.state : "auto";
      const seenRaw = item.seenSites != null ? item.seenSites : item.seen_sites;
      const effRaw = item.effectiveState != null ? item.effectiveState : item.effective_state;
      let effectiveState = "allow";
      if (effRaw === "allow" || effRaw === "cookieblock" || effRaw === "block") {
        effectiveState = effRaw;
      } else if (stateName !== "auto") {
        effectiveState = stateName;
      }
      out.push({
        domain,
        state: stateName,
        effectiveState,
        seenSites: safeCount(seenRaw),
        signals: normalizeSignals(item.signals),
      });
    }
    return out;
  }

  function hostMatches(host, list) {
    if (!host || !Array.isArray(list)) return false;
    const h = String(host).trim().toLowerCase();
    if (!h) return false;
    return list.some((entry) => {
      const e = String(entry == null ? "" : entry).trim().toLowerCase();
      return e && (h === e || h.endsWith("." + e));
    });
  }

  function setHostInList(list, host, enabled) {
    const current = normalizeStringList(list);
    const h = String(host == null ? "" : host).trim().toLowerCase();
    if (!h) return current;
    if (enabled) {
      if (hostMatches(h, current)) return current;
      return current.concat(h);
    }
    return current.filter((entry) => !(h === entry || h.endsWith("." + entry)));
  }

  function normalizeHostInput(raw) {
    let text = String(raw == null ? "" : raw).trim().toLowerCase();
    if (!text) return "";
    if (text.endsWith(".")) text = text.slice(0, -1);
    if (text.startsWith("*.")) text = text.slice(2);
    if (!text || text.length > 253) return "";
    if (/[\s\/:@?#\\]/.test(text)) return "";
    if (text.includes("..")) return "";
    const labels = text.split(".");
    for (const label of labels) {
      if (!label || label.length > 63) return "";
      if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return "";
    }
    return text;
  }

  function normalizeState(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const config = normalizeConfig(src.config);
    const host = typeof src.host === "string" ? src.host : "";
    const isHttp = src.isHttp === true;
    const revision =
      Number.isInteger(src.revision) && src.revision >= 0 ? src.revision : 0;
    return {
      hasData: true,
      ready: src.ready === true,
      error:
        typeof src.error === "string" && src.error.trim() ? src.error : null,
      revision,
      host,
      isHttp,
      paused:
        typeof src.paused === "boolean"
          ? src.paused
          : hostMatches(host, config.allowlist_hosts),
      burnOnClose:
        typeof src.burnOnClose === "boolean"
          ? src.burnOnClose
          : hostMatches(host, config.burn_on_close_hosts),
      config,
      stats: normalizeStats(src.stats),
      domains: normalizeDomains(src.domains),
      diagnostics: normalizeDiagnostics(src.diagnostics),
    };
  }

  function fallbackState(detail) {
    return {
      hasData: false,
      ready: false,
      error: detail || "Unknown error",
      revision: 0,
      host: "",
      isHttp: false,
      paused: false,
      burnOnClose: false,
      config: normalizeConfig({}),
      stats: normalizeStats(null),
      domains: [],
      diagnostics: normalizeDiagnostics(null),
    };
  }

  function statusInfo(st) {
    if (!st) return { text: "Starting…", cls: "is-loading" };
    if (st.ready) return { text: "Protected", cls: "is-ok" };
    if (st.error) return { text: "Protection unavailable", cls: "is-error" };
    return { text: "Starting…", cls: "is-loading" };
  }

  function errorDetailFrom(error) {
    if (!error) return "Unknown error";
    if (typeof error === "string") return error;
    if (typeof error.message === "string" && error.message) return error.message;
    if (typeof error.code === "string" && error.code) return error.code;
    return "Unknown error";
  }

  function friendlyError(error) {
    const code =
      error && typeof error === "object" ? String(error.code || "") : "";
    return FRIENDLY_ERRORS[code] || "Something went wrong. Try again.";
  }

  function sortDomains(domains) {
    return (Array.isArray(domains) ? domains.slice() : []).sort((a, b) => {
      const diff =
        (Number(b && b.seenSites) || 0) - (Number(a && a.seenSites) || 0);
      if (diff !== 0) return diff;
      return String((a && a.domain) || "").localeCompare(
        String((b && b.domain) || "")
      );
    });
  }

  function filterDomains(domains, query, filter) {
    const q = String(query == null ? "" : query).trim().toLowerCase();
    const f = filter === "manual" || filter === "blocked" ? filter : "all";
    return (Array.isArray(domains) ? domains : []).filter((d) => {
      if (!d) return false;
      if (q && !String(d.domain || "").toLowerCase().includes(q)) return false;
      if (f === "manual") return d.state !== "auto";
      if (f === "blocked") {
        return d.effectiveState === "block" || d.effectiveState === "cookieblock";
      }
      return true;
    });
  }

  function signalList(signals) {
    const src = signals && typeof signals === "object" ? signals : {};
    const out = [];
    if (src.cookie_entropy || src.set_cookie_entropy) out.push("cookies");
    if (src.query_id_entropy) out.push("query IDs");
    if (src.etag_reid) out.push("ETags");
    if (src.cname_cloaked) out.push("CNAME cloaking");
    return out;
  }

  function domainWhy(d) {
    if (!d) return "";
    if (d.state === "block") return "Manual: block";
    if (d.state === "cookieblock") return "Manual: block cookies";
    if (d.state === "allow") return "Manual: allow";
    const eff = d.effectiveState;
    if (eff === "allow") return "Auto · no tracking signals yet";
    const sigs = signalList(d.signals);
    const reason = sigs.length ? sigs.join(", ") : "tracking signals";
    const word =
      eff === "block"
        ? "blocked"
        : eff === "cookieblock"
          ? "cookie-blocked"
          : "allowed";
    return `Effective: ${word} · learned from ${reason}`;
  }

  function wipeConfirmCopy(host) {
    return `Clear cookies and local storage for ${host}? You'll be signed out.`;
  }

  function controlState(def, cfg, st) {
    if (st && st.ready !== true) {
      return { disabled: true, reason: READY_REASON, noteId: "unavailable-note" };
    }
    if (def.key === "enabled") {
      return { disabled: false, reason: "", noteId: "" };
    }
    if (!cfg.enabled) {
      return {
        disabled: true,
        reason: "Turn on Protection enabled to change this setting.",
        noteId: GROUPS[def.group].noteId,
      };
    }
    if (def.parent && !cfg[def.parent]) {
      return {
        disabled: true,
        reason: `Turn on ${GROUPS[def.group].parentLabel} to change this setting.`,
        noteId: GROUPS[def.group].noteId,
      };
    }
    return { disabled: false, reason: "", noteId: "" };
  }

  function sanitizeDiagnosticToken(value, maxLen) {
    if (typeof value !== "string") return null;
    const token = value.trim();
    if (!token || token.length > (maxLen || 48)) return null;
    if (SAFE_DIAGNOSTIC_ERRORS.has(token)) return token;
    if (/^[a-z][a-z0-9_]{0,47}$/.test(token) && token.includes("_")) {
      return token;
    }
    return null;
  }

  function sanitizeDiagnosticEngine(value) {
    if (typeof value !== "string") return null;
    const token = value.trim();
    if (!token || token.length > 64) return null;
    if (/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(token)) return token;
    return null;
  }

  function buildDiagnostics(st) {
    const src = st && typeof st === "object" ? st : {};
    const stats = normalizeStats(src.stats);
    const diag = normalizeDiagnostics(src.diagnostics);
    const rawError = typeof src.error === "string" && src.error.trim() ? src.error.trim() : null;
    const errorCode = sanitizeDiagnosticToken(rawError, 48);
    const statsSince =
      typeof diag.statsSince === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(diag.statsSince)
        ? diag.statsSince
        : "session";
    return {
      ready: src.ready === true,
      errorPresent: Boolean(rawError),
      error: errorCode,
      errorCode,
      stats: {
        blocked: stats.blocked,
        cookieblocked: stats.cookieblocked,
        urlsCleaned: stats.urlsCleaned,
        learnedTrackers: stats.learnedTrackers,
      },
      diagnostics: {
        engine: sanitizeDiagnosticEngine(diag.engine),
        wasmReady: diag.wasmReady,
        schema: diag.schema,
        learnedDomains: diag.learnedDomains,
        statsSince,
        lastError: sanitizeDiagnosticToken(diag.lastError, 48),
      },
    };
  }

  function buildDiagnosticsJson(st) {
    return JSON.stringify(buildDiagnostics(st), null, 2);
  }

  async function call(msg) {
    try {
      if (
        typeof browser === "undefined" ||
        !browser.runtime ||
        typeof browser.runtime.sendMessage !== "function"
      ) {
        return {
          ok: false,
          error: {
            code: "transport",
            message: "Extension runtime is unavailable",
          },
        };
      }
      const res = await browser.runtime.sendMessage(msg);
      if (res && res.ok === true) {
        return { ok: true, data: res.data };
      }
      if (res && res.ok === false && res.error && typeof res.error === "object") {
        return { ok: false, error: res.error };
      }
      return {
        ok: false,
        error: { code: "malformed", message: "Unexpected response from background" },
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: "transport",
          message: err && err.message ? String(err.message) : String(err),
        },
      };
    }
  }

  function setFooter(text, kind) {
    const el = $("footer-status");
    if (!el) return;
    el.textContent = text;
    if (el.classList) {
      el.classList.remove("is-ok", "is-error");
      if (kind === "ok") el.classList.add("is-ok");
      else if (kind === "error") el.classList.add("is-error");
    }
  }

  function toast(text, kind) {
    const tone = kind || "ok";
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    setFooter(text, tone);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      setFooter(TOAST_DEFAULT, "");
    }, TOAST_MS);
  }

  function captureOpenDetails() {
    if (typeof document === "undefined" || !document.querySelectorAll) return [];
    const out = [];
    const details = document.querySelectorAll("details[id]");
    for (const node of Array.from(details)) {
      if (node.open) out.push(node.id);
    }
    return out;
  }

  function restoreOpenDetails(ids) {
    if (typeof document === "undefined") return;
    for (const id of ids) {
      const node = $(id);
      if (node && "open" in node) node.open = true;
    }
  }

  function captureScroll() {
    let winY = 0;
    let docTop = 0;
    let bodyTop = 0;
    if (typeof window !== "undefined" && typeof window.scrollY === "number") {
      winY = window.scrollY;
    }
    if (
      typeof document !== "undefined" &&
      document.documentElement &&
      typeof document.documentElement.scrollTop === "number"
    ) {
      docTop = document.documentElement.scrollTop;
    }
    if (
      typeof document !== "undefined" &&
      document.body &&
      typeof document.body.scrollTop === "number"
    ) {
      bodyTop = document.body.scrollTop;
    }
    return { winY, docTop, bodyTop };
  }

  function restoreScroll(saved) {
    if (!saved) return;
    if (
      saved.bodyTop &&
      typeof document !== "undefined" &&
      document.body &&
      typeof document.body.scrollTop === "number"
    ) {
      document.body.scrollTop = saved.bodyTop;
    }
    if (saved.winY && typeof window !== "undefined" && typeof window.scrollTo === "function") {
      window.scrollTo(0, saved.winY);
    } else if (
      saved.docTop &&
      typeof document !== "undefined" &&
      document.documentElement
    ) {
      document.documentElement.scrollTop = saved.docTop;
    }
  }

  function findElementByFk(fk) {
    if (!fk || typeof document === "undefined" || !document.querySelectorAll) {
      return null;
    }
    const nodes = document.querySelectorAll("[data-fk]");
    for (const node of Array.from(nodes)) {
      if (node.getAttribute && node.getAttribute("data-fk") === fk) return node;
    }
    return null;
  }

  function focusByKey(fk) {
    const el = findElementByFk(fk);
    if (!el || typeof el.focus !== "function" || el.disabled) return;
    try {
      el.focus({ preventScroll: true });
    } catch (_e) {
      try {
        el.focus();
      } catch (_e2) {}
    }
  }

  function focusElement(el) {
    if (!el || typeof el.focus !== "function" || el.disabled) return;
    try {
      el.focus({ preventScroll: true });
    } catch (_e) {
      try {
        el.focus();
      } catch (_e2) {}
    }
  }

  function setAriaDisabled(el, disabled) {
    if (!el) return;
    if (disabled) el.setAttribute("aria-disabled", "true");
    else el.removeAttribute("aria-disabled");
  }

  function setAriaBusy(el, busyNow) {
    if (!el) return;
    if (busyNow) el.setAttribute("aria-busy", "true");
    else el.removeAttribute("aria-busy");
  }

  function describedBy(ids) {
    const out = [];
    for (const id of ids) {
      if (id && !out.includes(id)) out.push(id);
    }
    return out.join(" ");
  }

  function isReady() {
    return Boolean(state && state.hasData && state.ready);
  }

  function currentRevision() {
    return state && Number.isInteger(state.revision) ? state.revision : 0;
  }

  function enqueueMutation(task) {
    const run = mutationChain.then(task, task);
    mutationChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  function applyConfigResult(data, opts) {
    if (!state || !state.hasData || !data || typeof data !== "object") return;
    const patch = {};
    if (data.config && typeof data.config === "object") {
      let cfg = normalizeConfig(data.config);
      if (opts && opts.keepPending) {
        const overlay = {};
        for (const k of pendingConfig) overlay[k] = state.config[k];
        if (busy.sites) {
          overlay.allowlist_hosts = state.config.allowlist_hosts;
          overlay.burn_on_close_hosts = state.config.burn_on_close_hosts;
        }
        cfg = Object.assign({}, cfg, overlay);
      }
      patch.config = cfg;
      if (state.isHttp && state.host) {
        patch.paused =
          typeof data.paused === "boolean"
            ? data.paused
            : hostMatches(state.host, cfg.allowlist_hosts);
        patch.burnOnClose =
          typeof data.burnOnClose === "boolean"
            ? data.burnOnClose
            : hostMatches(state.host, cfg.burn_on_close_hosts);
      }
    } else {
      if (typeof data.paused === "boolean") patch.paused = data.paused;
      if (typeof data.burnOnClose === "boolean") patch.burnOnClose = data.burnOnClose;
    }
    if (data.stats) patch.stats = normalizeStats(data.stats);
    if (Number.isInteger(data.revision) && data.revision >= 0) {
      patch.revision = data.revision;
    }
    if (data.diagnostics) patch.diagnostics = normalizeDiagnostics(data.diagnostics);
    state = Object.assign({}, state, patch);
  }

  function setConfigListLocally(listKey, nextList) {
    if (!state || !state.hasData) return;
    const cfg = Object.assign({}, state.config, {
      [listKey]: normalizeStringList(nextList),
    });
    const patch = { config: cfg };
    if (state.isHttp && state.host) {
      patch.paused = hostMatches(state.host, cfg.allowlist_hosts);
      patch.burnOnClose = hostMatches(state.host, cfg.burn_on_close_hosts);
    }
    state = Object.assign({}, state, patch);
  }

  function renderStatus(st) {
    const info = statusInfo(st);
    const pill = $("status-pill");
    if (pill) pill.className = "pill " + info.cls;
    const text = $("status-text");
    if (text) text.textContent = info.text;

    const cacheBtn = $("clear-cache-btn");
    if (cacheBtn) {
      const hasData = Boolean(st && st.hasData);
      const disabled = !hasData || busy.cache;
      cacheBtn.disabled = disabled;
      setAriaDisabled(cacheBtn, disabled);
      cacheBtn.setAttribute("aria-label", "Clear cache and reload tab");
      cacheBtn.title = "Clear cache and reload tab";
      setAriaBusy(cacheBtn, busy.cache);
    }
  }

  function renderLoading(st) {
    const loading = !st || (!st.hasData && !st.error);
    const loadingCard = $("loading-card");
    if (loadingCard) loadingCard.hidden = !loading;
    const content = $("content");
    if (content) content.hidden = loading || !st || !st.hasData;
  }

  function renderErrorBanner(st) {
    const unavailable = Boolean(st && !st.ready && st.error);
    const banner = $("error-banner");
    if (banner) banner.hidden = !unavailable;
    const detail = $("error-detail");
    if (detail && unavailable) detail.textContent = st.error;
    const retry = $("retry-btn");
    if (retry) {
      retry.disabled = busy.retry;
      setAriaDisabled(retry, busy.retry);
      setAriaBusy(retry, busy.retry);
    }
  }

  function renderUnavailableNote(st) {
    const note = $("unavailable-note");
    if (!note) return;
    const show = Boolean(st && st.hasData && !st.ready);
    note.hidden = !show;
    if (show) note.textContent = READY_REASON;
  }

  function renderTabs() {
    const tabs = [
      ["overview", "tab-overview", "panel-overview"],
      ["settings", "tab-settings", "panel-settings"],
    ];
    for (const [name, btnId, panelId] of tabs) {
      const selected = activeTab === name;
      const btn = $(btnId);
      const panel = $(panelId);
      if (btn) {
        btn.setAttribute("aria-selected", selected ? "true" : "false");
        btn.tabIndex = selected ? 0 : -1;
      }
      if (panel) panel.hidden = !selected;
    }
  }

  function renderSite(st) {
    const canSite = Boolean(st.isHttp && st.host);
    const siteKey = canSite ? st.host : "internal";
    if (siteKey !== lastSiteKey) {
      lastSiteKey = siteKey;
      wipeConfirmOpen = false;
    }

    const hostEl = $("site-host");
    if (hostEl) {
      hostEl.textContent = canSite ? st.host : "Internal page";
      hostEl.title = canSite
        ? st.host
        : "Open a website to pause protection or clear site data.";
    }

    const note = $("site-note");
    if (note) {
      note.hidden = canSite;
      if (!canSite) note.textContent = "Open a website to pause protection or clear site data.";
    }

    const badge = $("site-paused-badge");
    if (badge) badge.hidden = !(canSite && st.paused);

    const pauseBtn = $("pause-btn");
    if (pauseBtn) {
      pauseBtn.textContent = st.paused
        ? "Resume on this site"
        : "Pause on this site";
      const disabled = !canSite || !st.ready || busy.pause;
      pauseBtn.disabled = disabled;
      setAriaDisabled(pauseBtn, disabled);
      setAriaBusy(pauseBtn, busy.pause);
      if (!canSite) {
        pauseBtn.title = "Open a website to pause protection or clear site data.";
      } else if (!st.ready) {
        pauseBtn.title = READY_REASON;
      } else if (busy.pause) {
        pauseBtn.title = "Saving…";
      } else {
        pauseBtn.title = st.paused
          ? `Resume shield on ${st.host}`
          : `Pause shield on ${st.host}`;
      }
      if (!canSite) pauseBtn.setAttribute("aria-describedby", "site-note");
      else if (!st.ready) pauseBtn.setAttribute("aria-describedby", "unavailable-note");
      else pauseBtn.removeAttribute("aria-describedby");
    }

    const wipeBtn = $("wipe-btn");
    const confirmBox = $("wipe-confirm");
    const showConfirm = Boolean(canSite && wipeConfirmOpen);

    if (wipeBtn) {
      wipeBtn.hidden = showConfirm;
      const disabled = !canSite || !st.ready || busy.wipe;
      wipeBtn.disabled = disabled;
      setAriaDisabled(wipeBtn, disabled);
      setAriaBusy(wipeBtn, busy.wipe);
      if (!canSite) {
        wipeBtn.title = "Open a website to pause protection or clear site data.";
      } else if (!st.ready) {
        wipeBtn.title = READY_REASON;
      } else if (busy.wipe) {
        wipeBtn.title = "Clearing…";
      } else {
        wipeBtn.title = `Clear cookies and local storage for ${st.host}`;
      }
      if (!canSite) wipeBtn.setAttribute("aria-describedby", "site-note");
      else if (!st.ready) wipeBtn.setAttribute("aria-describedby", "unavailable-note");
      else wipeBtn.removeAttribute("aria-describedby");
    }

    if (confirmBox) confirmBox.hidden = !showConfirm;

    const confirmText = $("wipe-confirm-text");
    if (confirmText && showConfirm) {
      confirmText.textContent = wipeConfirmCopy(st.host);
    }

    const cancelBtn = $("wipe-cancel-btn");
    if (cancelBtn) {
      const disabled = !showConfirm || busy.wipe;
      cancelBtn.disabled = disabled;
      setAriaDisabled(cancelBtn, disabled);
    }
    const confirmBtn = $("wipe-confirm-btn");
    if (confirmBtn) {
      const disabled = !showConfirm || busy.wipe || !st.ready;
      confirmBtn.disabled = disabled;
      setAriaDisabled(confirmBtn, disabled);
      setAriaBusy(confirmBtn, busy.wipe);
    }

    const burn = $("burn-toggle");
    const burnRow = $("site-burn-row");
    if (burn) {
      burn.checked = Boolean(canSite && st.burnOnClose);
      const disabled = !canSite || !st.ready || busy.burn;
      burn.disabled = disabled;
      setAriaDisabled(burn, disabled);
      setAriaBusy(burn, busy.burn);
      let reason = "";
      if (!canSite) reason = "Open a website to pause protection or clear site data.";
      else if (!st.ready) reason = READY_REASON;
      else if (busy.burn) reason = "Saving…";
      else if (st.burnOnClose) reason = `Stop clearing data when ${st.host} closes`;
      else reason = `Clear data for ${st.host} when its last tab closes`;
      burn.title = reason;
      const db = !canSite
        ? "site-note"
        : !st.ready
          ? describedBy(["hint-burn", "unavailable-note"])
          : "hint-burn";
      burn.setAttribute("aria-describedby", db);
      if (burnRow) {
        burnRow.hidden = !canSite;
        burnRow.title = reason;
        if (burnRow.classList) burnRow.classList.toggle("is-disabled", disabled);
        setAriaBusy(burnRow, busy.burn);
      }
    }
  }

  function renderStats(st) {
    const map = [
      ["stat-blocked", st.stats.blocked],
      ["stat-cookieblocked", st.stats.cookieblocked],
      ["stat-urls", st.stats.urlsCleaned],
      ["stat-learned", st.stats.learnedTrackers],
    ];
    for (const [id, value] of map) {
      const el = $(id);
      if (el) el.textContent = String(value);
    }
    const caption = $("stats-caption");
    if (caption) caption.textContent = "This session";

    const resetStats = $("reset-stats-btn");
    if (resetStats) {
      const disabled = !st.ready || busy.resetStats || busy.clearLearned;
      resetStats.disabled = disabled;
      setAriaDisabled(resetStats, disabled);
      setAriaBusy(resetStats, busy.resetStats);
      resetStats.title = !st.ready ? READY_REASON : "";
      if (!st.ready) resetStats.setAttribute("aria-describedby", "unavailable-note");
      else resetStats.removeAttribute("aria-describedby");
    }

    const resetLearned = $("reset-learned-btn");
    if (resetLearned) {
      resetLearned.hidden = resetLearnedConfirmOpen;
      const disabled = !st.ready || busy.clearLearned || busy.resetStats;
      resetLearned.disabled = disabled;
      setAriaDisabled(resetLearned, disabled);
      setAriaBusy(resetLearned, busy.clearLearned);
      resetLearned.title = !st.ready ? READY_REASON : "";
      if (!st.ready) resetLearned.setAttribute("aria-describedby", "unavailable-note");
      else resetLearned.removeAttribute("aria-describedby");
    }
    const box = $("reset-learned-confirm");
    if (box) box.hidden = !resetLearnedConfirmOpen;
    const cancel = $("reset-learned-cancel-btn");
    if (cancel) {
      const disabled = !resetLearnedConfirmOpen || busy.clearLearned;
      cancel.disabled = disabled;
      setAriaDisabled(cancel, disabled);
    }
    const confirm = $("reset-learned-confirm-btn");
    if (confirm) {
      const disabled = !resetLearnedConfirmOpen || busy.clearLearned || !st.ready;
      confirm.disabled = disabled;
      setAriaDisabled(confirm, disabled);
      setAriaBusy(confirm, busy.clearLearned);
    }
  }

  function renderGroupNotes(cfg) {
    const notes = [
      [
        "note-protection",
        !cfg.enabled,
        "Protection is off. Other settings are locked until you turn it back on.",
      ],
      [
        "note-url",
        !cfg.enabled || !cfg.url_cleaner_enabled,
        !cfg.enabled
          ? "Turn on Protection enabled to change URL cleaning settings."
          : "Turn on Clean URLs to change these options.",
      ],
      [
        "note-tracker",
        !cfg.enabled || !cfg.heuristic_enabled,
        !cfg.enabled
          ? "Turn on Protection enabled to change tracker settings."
          : "Turn on Learn new trackers to change learning options.",
      ],
      [
        "note-lan",
        !cfg.enabled || !cfg.lan_guard_enabled,
        !cfg.enabled
          ? "Turn on Protection enabled to change LAN & DNS settings."
          : "Turn on LAN & DNS guard to change these options.",
      ],
      [
        "note-headers",
        !cfg.enabled,
        "Turn on Protection enabled to change header settings.",
      ],
    ];
    for (const [id, show, text] of notes) {
      const el = $(id);
      if (!el) continue;
      el.hidden = !show;
      if (show) el.textContent = text;
    }
  }

  function renderSettings(st) {
    const cfg = st.config;
    for (const def of CONTROL_DEFS) {
      const info = controlState(def, cfg, st);
      const hintId = "hint-" + def.key;
      const pending = pendingConfig.has(def.key);
      const disabled = info.disabled || pending;
      const desc = describedBy([hintId, info.disabled ? info.noteId : ""]);
      const reason = info.disabled ? info.reason : pending ? "Saving…" : "";
      if (def.kind === "toggle") {
        const input = $("toggle-" + def.key);
        if (!input) continue;
        const checked = Boolean(cfg[def.key]);
        if (input.checked !== checked) input.checked = checked;
        input.disabled = disabled;
        setAriaDisabled(input, disabled);
        setAriaBusy(input, pending);
        input.setAttribute("aria-describedby", desc);
        input.title = reason;
        const row =
          typeof input.closest === "function"
            ? input.closest(".toggle-row")
            : null;
        if (row) {
          if (row.classList) row.classList.toggle("is-disabled", disabled);
          row.title = reason;
          setAriaBusy(row, pending);
        }
      } else if (def.kind === "select") {
        const sel = $("select-" + def.key);
        if (!sel) continue;
        const val = String(cfg[def.key]);
        if (String(sel.value) !== val) sel.value = val;
        sel.disabled = disabled;
        setAriaDisabled(sel, disabled);
        setAriaBusy(sel, pending);
        sel.title = reason;
        sel.setAttribute("aria-describedby", desc);
        const row =
          typeof sel.closest === "function" ? sel.closest(".field-row") : null;
        if (row) {
          if (row.classList) row.classList.toggle("is-disabled", disabled);
          row.title = reason;
          setAriaBusy(row, pending);
        }
      } else if (def.kind === "number") {
        const input = $("input-" + def.key);
        if (!input) continue;
        const val = String(cfg[def.key]);
        if (String(input.value) !== val) input.value = val;
        input.disabled = disabled;
        setAriaDisabled(input, disabled);
        setAriaBusy(input, pending);
        input.title = reason;
        input.setAttribute("aria-describedby", desc);
        const row =
          typeof input.closest === "function"
            ? input.closest(".field-row")
            : null;
        if (row) {
          if (row.classList) row.classList.toggle("is-disabled", disabled);
          row.title = reason;
          setAriaBusy(row, pending);
        }
      }
    }
    renderGroupNotes(cfg);

    const resetBtn = $("reset-config-btn");
    const resetConfirm = $("reset-confirm");
    if (resetBtn) {
      resetBtn.hidden = resetConfirmOpen;
      const disabled = !st.ready || busy.reset;
      resetBtn.disabled = disabled;
      setAriaDisabled(resetBtn, disabled);
      setAriaBusy(resetBtn, busy.reset);
      resetBtn.title = !st.ready ? READY_REASON : "";
      if (!st.ready) resetBtn.setAttribute("aria-describedby", "unavailable-note");
      else resetBtn.removeAttribute("aria-describedby");
    }
    if (resetConfirm) resetConfirm.hidden = !resetConfirmOpen;
    const resetCancel = $("reset-cancel-btn");
    if (resetCancel) {
      const disabled = !resetConfirmOpen || busy.reset;
      resetCancel.disabled = disabled;
      setAriaDisabled(resetCancel, disabled);
    }
    const resetOk = $("reset-confirm-btn");
    if (resetOk) {
      const disabled = !resetConfirmOpen || busy.reset || !st.ready;
      resetOk.disabled = disabled;
      setAriaDisabled(resetOk, disabled);
      setAriaBusy(resetOk, busy.reset);
    }
  }

  function buildDomainRows(list, visible, emptyMessage) {
    list.textContent = "";
    domainRefs.clear();
    if (visible.length === 0) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = emptyMessage;
      list.appendChild(li);
      return;
    }
    for (const d of visible) {
      const li = document.createElement("li");
      li.className = "domain-item";
      li.setAttribute("data-domain", d.domain);

      const top = document.createElement("div");
      top.className = "dom-top";
      const name = document.createElement("span");
      name.className = "dom-name";
      name.textContent = d.domain;
      name.title = d.domain;
      const sites = document.createElement("span");
      sites.className = "dom-sites";
      top.appendChild(name);
      top.appendChild(sites);

      const seg = document.createElement("div");
      seg.className = "seg";
      seg.setAttribute("role", "group");
      seg.setAttribute("aria-label", "Rule for " + d.domain);
      const buttons = new Map();
      for (const stateName of DOMAIN_STATES) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "seg-btn";
        btn.setAttribute("data-state", stateName);
        btn.setAttribute("data-fk", "domain:" + d.domain + ":" + stateName);
        btn.setAttribute("aria-pressed", "false");
        btn.textContent = DOMAIN_LABELS[stateName];
        btn.title = DOMAIN_TITLES[stateName];
        btn.addEventListener("click", () => {
          onDomainOverride(d.domain, stateName);
        });
        seg.appendChild(btn);
        buttons.set(stateName, btn);
      }

      const why = document.createElement("p");
      why.className = "dom-why";

      li.appendChild(top);
      li.appendChild(seg);
      li.appendChild(why);
      list.appendChild(li);
      domainRefs.set(d.domain, { li, name, sites, seg, buttons, why });
    }
  }

  function renderDomains(st) {
    const list = $("domain-list");
    if (!list) return;
    const sorted = sortDomains(st.domains);
    const total = sorted.length;
    const count = $("domain-count");
    if (count) count.textContent = String(total);

    const search = $("domain-search");
    if (search && typeof search.value === "string" && search.value !== domainQuery) {
      search.value = domainQuery;
    }
    const chipDefs = [
      ["all", "filter-all"],
      ["manual", "filter-manual"],
      ["blocked", "filter-blocked"],
    ];
    for (const [filterName, chipId] of chipDefs) {
      const chip = $(chipId);
      if (!chip) continue;
      chip.setAttribute("aria-pressed", domainFilter === filterName ? "true" : "false");
    }

    const visible = filterDomains(sorted, domainQuery, domainFilter);
    let emptyMessage = "No third-party domains seen yet.";
    if (total > 0 && visible.length === 0) {
      emptyMessage = domainQuery.trim()
        ? "No domains match your search."
        : "No domains match this filter.";
    }
    const namesKey =
      visible.map((d) => d.domain).join("\u0001") +
      "\u0002" +
      domainFilter +
      "\u0002" +
      domainQuery +
      "\u0002" +
      String(total);
    if (namesKey !== renderedDomainsKey) {
      renderedDomainsKey = namesKey;
      buildDomainRows(list, visible, emptyMessage);
    }

    for (const d of visible) {
      const refs = domainRefs.get(d.domain);
      if (!refs) continue;
      refs.li.setAttribute("data-effective", d.effectiveState);
      const n = d.seenSites;
      refs.sites.textContent = `Seen on ${n} site${n === 1 ? "" : "s"}`;
      refs.why.textContent = domainWhy(d);
      const pendingDomain = pendingDomains.has(d.domain);
      setAriaBusy(refs.seg, pendingDomain);
      for (const stateName of DOMAIN_STATES) {
        const btn = refs.buttons.get(stateName);
        if (!btn) continue;
        const pressed = d.state === stateName;
        btn.setAttribute("aria-pressed", pressed ? "true" : "false");
        const disabled = !st.ready || pendingDomain;
        btn.disabled = disabled;
        setAriaDisabled(btn, disabled);
        if (!st.ready) {
          btn.title = READY_REASON;
          btn.setAttribute("aria-describedby", "unavailable-note");
        } else if (pendingDomain) {
          btn.title = "Saving…";
          btn.removeAttribute("aria-describedby");
        } else {
          btn.title = DOMAIN_TITLES[stateName];
          btn.removeAttribute("aria-describedby");
        }
      }
    }
  }

  function buildSiteList(listKey, listEl, entries) {
    if (!listEl) return;
    const meta = SITE_LIST_KEYS[listKey];
    listEl.textContent = "";
    const map = new Map();
    if (entries.length === 0) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = meta.emptyText;
      listEl.appendChild(li);
      siteRemoveRefs[listKey] = map;
      return;
    }
    for (const host of entries) {
      const li = document.createElement("li");
      li.className = "site-list-item";
      const span = document.createElement("span");
      span.className = "site-list-host";
      span.textContent = host;
      span.title = host;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-subtle btn-small";
      btn.textContent = "Remove";
      btn.setAttribute("data-fk", `site-remove:${listKey}:${host}`);
      btn.setAttribute("data-list", listKey);
      btn.setAttribute("data-host", host);
      btn.setAttribute("aria-label", `Remove ${host} from ${meta.shortLabel}`);
      btn.addEventListener("click", () => {
        onRemoveSite(listKey, host);
      });
      li.appendChild(span);
      li.appendChild(btn);
      listEl.appendChild(li);
      map.set(host, btn);
    }
    siteRemoveRefs[listKey] = map;
  }

  function renderSites(st) {
    const cfg = st.config;
    const lists = {
      paused: normalizeStringList(cfg.allowlist_hosts),
      burn: normalizeStringList(cfg.burn_on_close_hosts),
    };
    const key = lists.paused.join("\u0001") + "\u0002" + lists.burn.join("\u0001");
    if (key !== renderedSitesKey) {
      renderedSitesKey = key;
      buildSiteList("paused", $("paused-site-list"), lists.paused);
      buildSiteList("burn", $("burn-site-list"), lists.burn);
    }

    const disabled = !st.ready || busy.sites;
    for (const listKey of ["paused", "burn"]) {
      const meta = SITE_LIST_KEYS[listKey];
      const map = siteRemoveRefs[listKey];
      if (map) {
        for (const [host, btn] of map.entries()) {
          btn.disabled = disabled;
          setAriaDisabled(btn, disabled);
          setAriaBusy(btn, busy.sites);
          btn.title = !st.ready
            ? READY_REASON
            : busy.sites
              ? "Saving…"
              : `Remove ${host} from ${meta.shortLabel}`;
          if (!st.ready) btn.setAttribute("aria-describedby", "unavailable-note");
          else btn.removeAttribute("aria-describedby");
        }
      }
      const input = $(meta.inputId);
      const addBtn = $(meta.addButtonId);
      const errEl = $(meta.errorId);
      const err = siteErrors[listKey] || "";
      if (input) {
        input.disabled = disabled;
        setAriaDisabled(input, disabled);
        setAriaBusy(input, busy.sites);
        input.title = !st.ready ? READY_REASON : busy.sites ? "Saving…" : "";
        const ids = ["hint-sites"];
        if (err) ids.push(meta.errorId);
        if (!st.ready) ids.push("unavailable-note");
        input.setAttribute("aria-describedby", describedBy(ids));
        if (err) input.setAttribute("aria-invalid", "true");
        else input.removeAttribute("aria-invalid");
      }
      if (addBtn) {
        addBtn.disabled = disabled;
        setAriaDisabled(addBtn, disabled);
        setAriaBusy(addBtn, busy.sites);
        addBtn.title = !st.ready ? READY_REASON : busy.sites ? "Saving…" : "";
        if (!st.ready) addBtn.setAttribute("aria-describedby", "unavailable-note");
        else addBtn.removeAttribute("aria-describedby");
      }
      if (errEl) {
        errEl.hidden = !err;
        errEl.textContent = err;
      }
    }
  }

  function renderBackup(st) {
    const exportBtn = $("export-settings-btn");
    if (exportBtn) {
      const disabled = !st.ready || busy.export;
      exportBtn.disabled = disabled;
      setAriaDisabled(exportBtn, disabled);
      setAriaBusy(exportBtn, busy.export);
      exportBtn.title = !st.ready ? READY_REASON : "";
      if (!st.ready) exportBtn.setAttribute("aria-describedby", "unavailable-note");
      else exportBtn.removeAttribute("aria-describedby");
    }
    const exportResult = $("export-result");
    if (exportResult) exportResult.hidden = !exportText;
    const exportOut = $("export-output");
    if (exportOut && exportOut.value !== exportText) exportOut.value = exportText;
    const copyJson = $("copy-json-btn");
    if (copyJson) {
      const disabled = !exportText || busy.copyJson;
      copyJson.disabled = disabled;
      setAriaDisabled(copyJson, disabled);
      setAriaBusy(copyJson, busy.copyJson);
    }

    const diagResult = $("diagnostics-result");
    if (diagResult) diagResult.hidden = !diagnosticsText;
    const diagOut = $("diagnostics-output");
    if (diagOut && diagOut.value !== diagnosticsText) diagOut.value = diagnosticsText;
    const copyDiag = $("copy-diagnostics-btn");
    if (copyDiag) {
      const disabled = busy.diagnostics || !st.hasData;
      copyDiag.disabled = disabled;
      setAriaDisabled(copyDiag, disabled);
      setAriaBusy(copyDiag, busy.diagnostics);
    }

    const importInput = $("import-input");
    if (importInput) {
      const disabled = !st.ready || busy.import;
      importInput.disabled = disabled;
      setAriaDisabled(importInput, disabled);
      setAriaBusy(importInput, busy.import);
      importInput.title = !st.ready ? READY_REASON : "";
      if (!st.ready) {
        importInput.setAttribute("aria-describedby", "hint-import unavailable-note");
      } else {
        importInput.setAttribute("aria-describedby", "hint-import");
      }
    }
    const applyBtn = $("apply-import-btn");
    if (applyBtn) {
      const disabled = !st.ready || busy.import;
      applyBtn.disabled = disabled;
      setAriaDisabled(applyBtn, disabled);
      setAriaBusy(applyBtn, busy.import);
      applyBtn.title = !st.ready ? READY_REASON : "";
      if (!st.ready) applyBtn.setAttribute("aria-describedby", "unavailable-note");
      else applyBtn.removeAttribute("aria-describedby");
    }
  }

  function render(st, opts) {
    if (typeof document === "undefined") return;
    const options = opts || {};
    const force = options.force === true;
    const restoreFocus = options.restoreFocus !== false;

    const app = $("app") || document.body;
    const active = document.activeElement || null;
    const focusInside = Boolean(
      active &&
        active !== document.body &&
        app &&
        app !== active &&
        typeof app.contains === "function" &&
        app.contains(active)
    );

    if (!force && st && focusInside) {
      pendingRender = true;
      return;
    }
    pendingRender = false;

    const activeFk =
      restoreFocus && focusInside && active && typeof active.getAttribute === "function"
        ? active.getAttribute("data-fk")
        : null;
    const openDetails = captureOpenDetails();
    const scroll = captureScroll();

    renderStatus(st);
    renderErrorBanner(st);
    renderUnavailableNote(st);
    renderLoading(st);
    renderTabs();
    if (st && st.hasData) {
      renderSite(st);
      renderStats(st);
      renderDomains(st);
      renderSettings(st);
      renderSites(st);
      renderBackup(st);
    }

    restoreOpenDetails(openDetails);
    if (activeFk) focusByKey(activeFk);
    restoreScroll(scroll);
  }

  async function refresh(opts) {
    const options = opts || {};
    const res = await call({ type: "getState" });
    if (!res.ok) {
      const detail = errorDetailFrom(res.error);
      if (!state || !state.hasData) {
        state = fallbackState(detail);
      } else {
        state = Object.assign({}, state, { ready: false, error: detail });
      }
      render(state, { force: options.force === true });
      return res;
    }
    state = normalizeState(res.data);
    render(state, { force: options.force === true });
    return res;
  }

  function scheduleRefresh() {
    if (refreshTimer !== null) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refresh();
    }, REFRESH_DEBOUNCE_MS);
  }

  function applyPendingRender() {
    if (!pendingRender || !state) return;
    const app = $("app") || document.body;
    const active = document.activeElement || null;
    if (
      active &&
      active !== document.body &&
      app &&
      typeof app.contains === "function" &&
      app.contains(active)
    ) {
      return;
    }
    pendingRender = false;
    render(state, { force: true, restoreFocus: false });
  }

  async function updateConfigKey(key, next) {
    if (!state || !state.hasData) {
      render(state, { force: true });
      return false;
    }
    if (!state.ready || pendingConfig.has(key)) {
      render(state, { force: true });
      return false;
    }
    const prev = state.config[key];
    if (prev === next) {
      render(state, { force: true });
      return false;
    }
    pendingConfig.add(key);
    state = Object.assign({}, state, {
      config: Object.assign({}, state.config, { [key]: next }),
    });
    render(state, { force: true });

    let res;
    try {
      res = await enqueueMutation(() =>
        call({
          type: "updateConfig",
          patch: { [key]: next },
          baseRevision: currentRevision(),
        })
      );
    } finally {
      pendingConfig.delete(key);
    }
    if (!res.ok) {
      await refresh({ force: true });
      toast(friendlyError(res.error), "error");
      return false;
    }
    applyConfigResult(res.data, { keepPending: true });
    render(state, { force: true });
    toast("Setting saved");
    await refresh({ force: true });
    return true;
  }

  function onToggleChange(key, input) {
    if (!state || !state.hasData) {
      render(state, { force: true });
      return;
    }
    if (!state.ready || pendingConfig.has(key)) {
      if (input) input.checked = Boolean(state.config[key]);
      render(state, { force: true });
      return;
    }
    updateConfigKey(key, Boolean(input.checked));
  }

  function onThresholdChange(select) {
    if (!state || !state.hasData) {
      render(state, { force: true });
      return;
    }
    if (!state.ready || pendingConfig.has("tracking_threshold")) {
      render(state, { force: true });
      return;
    }
    const next = parseIntegerInRange(select.value, 2, 5);
    if (next === null) {
      render(state, { force: true });
      toast("Choose between 2 and 5 sites.", "error");
      return;
    }
    if (next === state.config.tracking_threshold) {
      render(state, { force: true });
      return;
    }
    updateConfigKey("tracking_threshold", next);
  }

  function onDnsTimeoutChange(input) {
    if (!state || !state.hasData) {
      render(state, { force: true });
      return;
    }
    if (!state.ready || pendingConfig.has("dns_timeout_ms")) {
      render(state, { force: true });
      return;
    }
    const next = parseIntegerInRange(input.value, 10, 250);
    if (next === null) {
      render(state, { force: true });
      toast("Enter a whole number from 10 to 250 ms.", "error");
      return;
    }
    if (next === state.config.dns_timeout_ms) {
      render(state, { force: true });
      return;
    }
    updateConfigKey("dns_timeout_ms", next);
  }

  async function onDomainOverride(domain, nextState) {
    if (!state || !state.hasData || !state.ready) return;
    if (pendingDomains.has(domain)) return;
    const entry = state.domains.find((d) => d.domain === domain);
    if (!entry || entry.state === nextState) return;
    pendingDomains.add(domain);
    entry.state = nextState;
    if (nextState !== "auto") entry.effectiveState = nextState;
    render(state, { force: true });

    let res;
    try {
      res = await enqueueMutation(() =>
        call({
          type: "setDomainOverride",
          domain,
          state: nextState,
        })
      );
    } finally {
      pendingDomains.delete(domain);
    }
    if (!res.ok) {
      await refresh({ force: true });
      toast(friendlyError(res.error), "error");
      return;
    }
    if (res.data && typeof res.data === "object") {
      if (Array.isArray(res.data.domains)) {
        state = Object.assign({}, state, {
          domains: normalizeDomains(res.data.domains),
        });
      }
      if (res.data.stats) {
        state = Object.assign({}, state, { stats: normalizeStats(res.data.stats) });
      }
      if (Number.isInteger(res.data.revision) && res.data.revision >= 0) {
        state = Object.assign({}, state, { revision: res.data.revision });
      }
    }
    render(state, { force: true });
    toast("Rule saved");
    await refresh({ force: true });
  }

  function onDomainSearch(input) {
    domainQuery = input && typeof input.value === "string" ? input.value : "";
    if (state && state.hasData) renderDomains(state);
  }

  function setDomainFilter(filter) {
    const next = filter === "manual" || filter === "blocked" ? filter : "all";
    domainFilter = next;
    if (state && state.hasData) renderDomains(state);
  }

  async function onPauseClick() {
    if (
      !state ||
      !state.hasData ||
      !state.isHttp ||
      !state.host ||
      !state.ready ||
      busy.pause
    ) {
      return;
    }
    const host = state.host;
    const action = state.paused ? "resume" : "pause";
    busy.pause = true;
    state = Object.assign({}, state, { paused: action === "pause" });
    render(state, { force: true });

    let res;
    try {
      res = await enqueueMutation(() =>
        call({ type: "site", host, action })
      );
    } finally {
      busy.pause = false;
    }
    if (!res.ok) {
      await refresh({ force: true });
      toast(friendlyError(res.error), "error");
      return;
    }
    if (res.data && (res.data.config || typeof res.data.paused === "boolean")) {
      applyConfigResult(res.data, { keepPending: true });
    }
    render(state, { force: true });
    toast(action === "pause" ? `Paused on ${host}` : `Resumed on ${host}`);
    await refresh({ force: true });
  }

  async function onBurnChange(input) {
    if (!state || !state.hasData || !state.isHttp || !state.host) {
      if (input) input.checked = Boolean(state && state.burnOnClose);
      return;
    }
    if (!state.ready || busy.burn) {
      if (input) input.checked = Boolean(state.burnOnClose);
      render(state, { force: true });
      return;
    }
    const host = state.host;
    const nextOn = Boolean(input.checked);
    const prevList = normalizeStringList(state.config.burn_on_close_hosts);
    const nextList = setHostInList(prevList, host, nextOn);
    busy.burn = true;
    setConfigListLocally("burn_on_close_hosts", nextList);
    state = Object.assign({}, state, { burnOnClose: nextOn });
    render(state, { force: true });

    let res;
    try {
      res = await enqueueMutation(() => {
        const base = normalizeStringList(state.config.burn_on_close_hosts);
        const list = setHostInList(base, host, nextOn);
        return call({
          type: "updateConfig",
          patch: { burn_on_close_hosts: list },
          baseRevision: currentRevision(),
        });
      });
    } finally {
      busy.burn = false;
    }
    if (!res.ok) {
      await refresh({ force: true });
      toast(friendlyError(res.error), "error");
      return;
    }
    applyConfigResult(res.data, { keepPending: true });
    render(state, { force: true });
    toast(
      nextOn
        ? `Burn on close enabled for ${host}`
        : `Burn on close disabled for ${host}`
    );
    await refresh({ force: true });
  }

  function setActiveTab(tab) {
    const next = tab === "settings" ? "settings" : "overview";
    if (activeTab !== next) {
      activeTab = next;
      wipeConfirmOpen = false;
      resetConfirmOpen = false;
      resetLearnedConfirmOpen = false;
      if (state && state.hasData) {
        render(state, { force: true, restoreFocus: false });
      } else {
        renderTabs();
      }
    } else {
      renderTabs();
    }
  }

  function onTabKeydown(e) {
    if (!e) return;
    const key = e.key;
    if (
      key !== "ArrowLeft" &&
      key !== "ArrowRight" &&
      key !== "ArrowUp" &&
      key !== "ArrowDown" &&
      key !== "Home" &&
      key !== "End"
    ) {
      return;
    }
    if (typeof e.preventDefault === "function") e.preventDefault();
    let next = activeTab === "overview" ? "settings" : "overview";
    if (key === "Home") next = "overview";
    else if (key === "End") next = "settings";
    setActiveTab(next);
    focusElement($(next === "overview" ? "tab-overview" : "tab-settings"));
  }

  function openWipeConfirm() {
    if (!state || !state.hasData || !state.isHttp || !state.host || !state.ready) return;
    wipeConfirmOpen = true;
    render(state, { force: true, restoreFocus: false });
    focusElement($("wipe-cancel-btn"));
  }

  function cancelWipeConfirm() {
    if (!wipeConfirmOpen) return;
    wipeConfirmOpen = false;
    render(state, { force: true, restoreFocus: false });
    const btn = $("wipe-btn");
    if (btn && !btn.disabled) focusElement(btn);
  }

  async function confirmWipe() {
    if (
      !state ||
      !state.hasData ||
      !state.isHttp ||
      !state.host ||
      !state.ready ||
      busy.wipe
    ) {
      return;
    }
    const host = state.host;
    busy.wipe = true;
    render(state, { force: true, restoreFocus: false });

    let res;
    try {
      res = await enqueueMutation(() =>
        call({ type: "site", host, action: "wipe" })
      );
    } finally {
      busy.wipe = false;
    }
    wipeConfirmOpen = false;
    render(state, { force: true, restoreFocus: false });
    const btn = $("wipe-btn");
    if (btn && !btn.disabled) focusElement(btn);
    if (!res.ok) {
      await refresh({ force: true });
      toast(friendlyError(res.error), "error");
      return;
    }
    toast(`Cleared site data (cookies and local storage) for ${host}`);
    await refresh({ force: true });
  }

  async function onClearCache() {
    if (busy.cache) return;
    busy.cache = true;
    const btn = $("clear-cache-btn");
    if (btn) {
      btn.disabled = true;
      setAriaDisabled(btn, true);
      setAriaBusy(btn, true);
    }
    const host = state && state.hasData ? state.host : "";
    const res = await call({ type: "site", host, action: "clearCache" });
    busy.cache = false;
    if (state && state.hasData) render(state, { force: true });
    else if (btn) {
      btn.disabled = !(state && state.hasData);
      setAriaDisabled(btn, btn.disabled);
      setAriaBusy(btn, false);
    }
    if (!res.ok) {
      toast(friendlyError(res.error), "error");
      return;
    }
    toast("Cache cleared and tab reloaded");
  }

  async function onResetStats() {
    if (!state || !state.hasData || !state.ready || busy.resetStats) return;
    busy.resetStats = true;
    render(state, { force: true });
    let res;
    try {
      res = await enqueueMutation(() => call({ type: "resetStats" }));
    } finally {
      busy.resetStats = false;
    }
    if (!res.ok) {
      await refresh({ force: true });
      toast(friendlyError(res.error), "error");
      return;
    }
    if (res.data && res.data.stats) {
      state = Object.assign({}, state, { stats: normalizeStats(res.data.stats) });
    }
    render(state, { force: true });
    toast("Stats reset");
    await refresh({ force: true });
  }

  function openResetLearnedConfirm() {
    if (!isReady() || busy.clearLearned) return;
    resetLearnedConfirmOpen = true;
    render(state, { force: true, restoreFocus: false });
    focusElement($("reset-learned-cancel-btn"));
  }

  function cancelResetLearnedConfirm() {
    if (!resetLearnedConfirmOpen) return;
    resetLearnedConfirmOpen = false;
    render(state, { force: true, restoreFocus: false });
    const btn = $("reset-learned-btn");
    if (btn && !btn.disabled) focusElement(btn);
  }

  async function confirmClearLearned() {
    if (!isReady() || busy.clearLearned) return;
    busy.clearLearned = true;
    render(state, { force: true, restoreFocus: false });
    let res;
    try {
      res = await enqueueMutation(() => call({ type: "clearLearned" }));
    } finally {
      busy.clearLearned = false;
    }
    resetLearnedConfirmOpen = false;
    if (!res.ok) {
      await refresh({ force: true });
      const btn = $("reset-learned-btn");
      if (btn && !btn.disabled) focusElement(btn);
      toast(friendlyError(res.error), "error");
      return;
    }
    if (res.data && typeof res.data === "object") {
      if (res.data.stats) {
        state = Object.assign({}, state, { stats: normalizeStats(res.data.stats) });
      }
      if (Number.isInteger(res.data.revision) && res.data.revision >= 0) {
        state = Object.assign({}, state, { revision: res.data.revision });
      }
    }
    render(state, { force: true, restoreFocus: false });
    const btn = $("reset-learned-btn");
    if (btn && !btn.disabled) focusElement(btn);
    toast("Learned tracker data cleared");
    await refresh({ force: true });
  }

  async function submitSiteAdd(listKey) {
    if (!isReady() || busy.sites) return;
    const meta = SITE_LIST_KEYS[listKey];
    if (!meta) return;
    const input = $(meta.inputId);
    const raw = input ? input.value : "";
    const host = normalizeHostInput(raw);
    if (!host) {
      siteErrors[listKey] = "Enter a valid site address, like example.com.";
      render(state, { force: true });
      focusElement(input);
      return;
    }
    const current = normalizeStringList(state.config[meta.configKey]);
    if (current.includes(host)) {
      siteErrors[listKey] = `Already in the ${meta.shortLabel} list.`;
      render(state, { force: true });
      focusElement(input);
      return;
    }
    siteErrors[listKey] = "";
    busy.sites = true;
    setConfigListLocally(meta.configKey, current.concat(host));
    render(state, { force: true });

    let res;
    try {
      res = await enqueueMutation(() => {
        const cur = normalizeStringList(state.config[meta.configKey]);
        const nextList = cur.includes(host) ? cur : cur.concat(host);
        return call({
          type: "updateConfig",
          patch: { [meta.configKey]: nextList },
          baseRevision: currentRevision(),
        });
      });
    } finally {
      busy.sites = false;
    }
    if (!res.ok) {
      await refresh({ force: true });
      if (res.error && res.error.code === "invalid_config") {
        siteErrors[listKey] =
          "Couldn't add that site. The list may be full; remove one first.";
        render(state, { force: true });
        focusElement(input);
      }
      toast(friendlyError(res.error), "error");
      return;
    }
    if (input) input.value = "";
    applyConfigResult(res.data, { keepPending: true });
    render(state, { force: true });
    toast(`${meta.addedToast}: ${host}`);
    await refresh({ force: true });
  }

  async function onRemoveSite(listKey, host) {
    if (!isReady() || busy.sites) return;
    const meta = SITE_LIST_KEYS[listKey];
    if (!meta) return;
    const current = normalizeStringList(state.config[meta.configKey]);
    if (!current.includes(host)) return;
    siteErrors[listKey] = "";
    busy.sites = true;
    setConfigListLocally(
      meta.configKey,
      current.filter((entry) => entry !== host)
    );
    render(state, { force: true });

    let res;
    try {
      res = await enqueueMutation(() => {
        const cur = normalizeStringList(state.config[meta.configKey]);
        const nextList = cur.filter((entry) => entry !== host);
        return call({
          type: "updateConfig",
          patch: { [meta.configKey]: nextList },
          baseRevision: currentRevision(),
        });
      });
    } finally {
      busy.sites = false;
    }
    if (!res.ok) {
      await refresh({ force: true });
      toast(friendlyError(res.error), "error");
      return;
    }
    applyConfigResult(res.data, { keepPending: true });
    render(state, { force: true });
    toast(`${meta.removedToast}: ${host}`);
    await refresh({ force: true });
  }

  async function onExportSettings() {
    if (!isReady() || busy.export) return;
    busy.export = true;
    render(state, { force: true });
    let res;
    try {
      res = await enqueueMutation(() => call({ type: "exportSettings" }));
    } finally {
      busy.export = false;
    }
    if (!res.ok) {
      render(state, { force: true });
      toast(friendlyError(res.error), "error");
      return;
    }
    const data = res.data && typeof res.data === "object" ? res.data : {};
    let json = "";
    if (typeof data.json === "string" && data.json) {
      json = data.json;
    } else if (data.backup && typeof data.backup === "object") {
      json = JSON.stringify(data.backup, null, 2);
    }
    if (!json) {
      render(state, { force: true });
      toast("Couldn't export settings. Try again.", "error");
      return;
    }
    exportText = json;
    render(state, { force: true });
    toast("Settings exported");
  }

  async function copyText(text, textarea) {
    const value = String(text == null ? "" : text);
    if (!value) return false;
    try {
      if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function"
      ) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch (_e) {
      // Fall through to the textarea selection fallback.
    }
    let temp = null;
    let target = textarea || null;
    try {
      if (!target && typeof document !== "undefined" && document.createElement) {
        temp = document.createElement("textarea");
        temp.value = value;
        temp.setAttribute("readonly", "");
        temp.className = "copy-temp";
        if (document.body) document.body.appendChild(temp);
        target = temp;
      }
      if (target) {
        if (typeof target.focus === "function") target.focus();
        if (typeof target.select === "function") target.select();
        if (
          typeof document !== "undefined" &&
          typeof document.execCommand === "function"
        ) {
          return Boolean(document.execCommand("copy"));
        }
      }
    } catch (_e) {
      return false;
    } finally {
      if (temp && temp.parentNode) temp.parentNode.removeChild(temp);
    }
    return false;
  }

  async function onCopyJson() {
    if (!exportText || busy.copyJson) return;
    busy.copyJson = true;
    const btn = $("copy-json-btn");
    if (btn) {
      btn.disabled = true;
      setAriaDisabled(btn, true);
      setAriaBusy(btn, true);
    }
    const ta = $("export-output");
    const ok = await copyText(exportText, ta);
    busy.copyJson = false;
    if (state && state.hasData) render(state, { force: true });
    toast(
      ok ? "JSON copied" : "Couldn't copy automatically. Select the text to copy.",
      ok ? "ok" : "error"
    );
  }

  async function onApplyImport() {
    if (!isReady() || busy.import) return;
    const input = $("import-input");
    const raw = input && typeof input.value === "string" ? input.value.trim() : "";
    if (!raw) {
      toast("Paste a settings backup JSON first.", "error");
      return;
    }
    busy.import = true;
    render(state, { force: true });
    let res;
    try {
      res = await enqueueMutation(() =>
        call({ type: "importSettings", json: raw })
      );
    } finally {
      busy.import = false;
    }
    if (!res.ok) {
      render(state, { force: true });
      toast(friendlyError(res.error), "error");
      return;
    }
    applyConfigResult(res.data, { keepPending: true });
    render(state, { force: true });
    toast("Settings imported");
    await refresh({ force: true });
  }

  async function onCopyDiagnostics() {
    if (busy.diagnostics || !state || !state.hasData) return;
    busy.diagnostics = true;
    const json = buildDiagnosticsJson(state);
    diagnosticsText = json;
    render(state, { force: true });
    const ta = $("diagnostics-output");
    const ok = await copyText(json, ta);
    busy.diagnostics = false;
    if (state && state.hasData) render(state, { force: true });
    toast(
      ok ? "Diagnostics copied" : "Couldn't copy automatically. Select the text to copy.",
      ok ? "ok" : "error"
    );
  }

  function openResetConfirm() {
    if (!isReady() || busy.reset) return;
    resetConfirmOpen = true;
    render(state, { force: true, restoreFocus: false });
    focusElement($("reset-cancel-btn"));
  }

  function cancelResetConfirm() {
    if (!resetConfirmOpen) return;
    resetConfirmOpen = false;
    render(state, { force: true, restoreFocus: false });
    const btn = $("reset-config-btn");
    if (btn && !btn.hidden && !btn.disabled) focusElement(btn);
  }

  async function confirmReset() {
    if (!isReady() || busy.reset) return;
    busy.reset = true;
    render(state, { force: true, restoreFocus: false });
    let res;
    try {
      res = await enqueueMutation(() =>
        call({ type: "resetConfig", scope: "settings" })
      );
    } finally {
      busy.reset = false;
    }
    resetConfirmOpen = false;
    if (!res.ok) {
      await refresh({ force: true });
      render(state, { force: true, restoreFocus: false });
      const btn = $("reset-config-btn");
      if (btn && !btn.hidden && !btn.disabled) focusElement(btn);
      toast(friendlyError(res.error), "error");
      return;
    }
    siteErrors.paused = "";
    siteErrors.burn = "";
    applyConfigResult(res.data, { keepPending: true });
    render(state, { force: true, restoreFocus: false });
    const btn = $("reset-config-btn");
    if (btn && !btn.hidden && !btn.disabled) focusElement(btn);
    toast("Settings reset to defaults");
    await refresh({ force: true });
  }

  async function onRetry() {
    if (busy.retry) return;
    busy.retry = true;
    render(state, { force: true });
    const res = await call({ type: "retry" });
    busy.retry = false;
    if (!res.ok) {
      const detail = errorDetailFrom(res.error);
      if (state && state.hasData) {
        state = Object.assign({}, state, { ready: false, error: detail });
      } else {
        state = fallbackState(detail);
      }
      render(state, { force: true });
      toast(friendlyError(res.error), "error");
      return;
    }
    state = normalizeState(res.data);
    render(state, { force: true });
    if (state.ready) toast("Protection restored");
    else if (state.error) toast("Protection still unavailable", "error");
    else toast("Still starting…", "info");
  }

  function bindUi() {
    const tabOverview = $("tab-overview");
    if (tabOverview) {
      tabOverview.addEventListener("click", () => setActiveTab("overview"));
      tabOverview.addEventListener("keydown", onTabKeydown);
    }
    const tabSettings = $("tab-settings");
    if (tabSettings) {
      tabSettings.addEventListener("click", () => setActiveTab("settings"));
      tabSettings.addEventListener("keydown", onTabKeydown);
    }

    for (const def of CONTROL_DEFS) {
      if (def.kind === "toggle") {
        const input = $("toggle-" + def.key);
        if (input) {
          input.addEventListener("change", () => onToggleChange(def.key, input));
        }
      } else if (def.kind === "select") {
        const sel = $("select-" + def.key);
        if (sel) sel.addEventListener("change", () => onThresholdChange(sel));
      } else if (def.kind === "number") {
        const input = $("input-" + def.key);
        if (input) {
          input.addEventListener("change", () => onDnsTimeoutChange(input));
        }
      }
    }

    const pauseBtn = $("pause-btn");
    if (pauseBtn) pauseBtn.addEventListener("click", onPauseClick);

    const wipeBtn = $("wipe-btn");
    if (wipeBtn) wipeBtn.addEventListener("click", openWipeConfirm);

    const cancelBtn = $("wipe-cancel-btn");
    if (cancelBtn) cancelBtn.addEventListener("click", cancelWipeConfirm);

    const confirmBtn = $("wipe-confirm-btn");
    if (confirmBtn) confirmBtn.addEventListener("click", confirmWipe);

    const resetBtn = $("reset-config-btn");
    if (resetBtn) resetBtn.addEventListener("click", openResetConfirm);

    const resetCancelBtn = $("reset-cancel-btn");
    if (resetCancelBtn) resetCancelBtn.addEventListener("click", cancelResetConfirm);

    const resetConfirmBtn = $("reset-confirm-btn");
    if (resetConfirmBtn) resetConfirmBtn.addEventListener("click", confirmReset);

    const resetStatsBtn = $("reset-stats-btn");
    if (resetStatsBtn) resetStatsBtn.addEventListener("click", onResetStats);

    const resetLearnedBtn = $("reset-learned-btn");
    if (resetLearnedBtn) {
      resetLearnedBtn.addEventListener("click", openResetLearnedConfirm);
    }
    const resetLearnedCancel = $("reset-learned-cancel-btn");
    if (resetLearnedCancel) {
      resetLearnedCancel.addEventListener("click", cancelResetLearnedConfirm);
    }
    const resetLearnedConfirm = $("reset-learned-confirm-btn");
    if (resetLearnedConfirm) {
      resetLearnedConfirm.addEventListener("click", confirmClearLearned);
    }

    const burn = $("burn-toggle");
    if (burn) {
      burn.addEventListener("change", () => {
        onBurnChange(burn);
      });
    }

    const cacheBtn = $("clear-cache-btn");
    if (cacheBtn) cacheBtn.addEventListener("click", onClearCache);

    const retryBtn = $("retry-btn");
    if (retryBtn) retryBtn.addEventListener("click", onRetry);

    const search = $("domain-search");
    if (search) {
      search.addEventListener("input", () => onDomainSearch(search));
    }
    const filterDefs = [
      ["filter-all", "all"],
      ["filter-manual", "manual"],
      ["filter-blocked", "blocked"],
    ];
    for (const [id, filterName] of filterDefs) {
      const chip = $(id);
      if (chip) {
        chip.addEventListener("click", () => setDomainFilter(filterName));
      }
    }

    const siteAddDefs = [
      ["paused", "paused-site-input", "add-paused-btn"],
      ["burn", "burn-site-input", "add-burn-btn"],
    ];
    for (const [listKey, inputId, buttonId] of siteAddDefs) {
      const input = $(inputId);
      const button = $(buttonId);
      if (button) {
        button.addEventListener("click", () => {
          submitSiteAdd(listKey);
        });
      }
      if (input) {
        input.addEventListener("input", () => {
          if (siteErrors[listKey]) {
            siteErrors[listKey] = "";
            if (state && state.hasData) renderSites(state);
          }
        });
        input.addEventListener("keydown", (e) => {
          if (e && e.key === "Enter") {
            if (typeof e.preventDefault === "function") e.preventDefault();
            submitSiteAdd(listKey);
          }
        });
      }
    }

    const exportBtn = $("export-settings-btn");
    if (exportBtn) exportBtn.addEventListener("click", onExportSettings);

    const copyJsonBtn = $("copy-json-btn");
    if (copyJsonBtn) copyJsonBtn.addEventListener("click", onCopyJson);

    const applyImportBtn = $("apply-import-btn");
    if (applyImportBtn) applyImportBtn.addEventListener("click", onApplyImport);

    const copyDiagBtn = $("copy-diagnostics-btn");
    if (copyDiagBtn) copyDiagBtn.addEventListener("click", onCopyDiagnostics);

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("keydown", (e) => {
        if (!e) return;
        if (e.key === "Escape" || e.key === "Esc") {
          if (wipeConfirmOpen) cancelWipeConfirm();
          else if (resetLearnedConfirmOpen) cancelResetLearnedConfirm();
          else if (resetConfirmOpen) cancelResetConfirm();
        }
      });
      document.addEventListener("focusout", () => {
        setTimeout(applyPendingRender, 0);
      });
    }
  }

  function bindBackgroundEvents() {
    if (typeof browser !== "undefined") {
      if (
        browser.storage &&
        browser.storage.onChanged &&
        typeof browser.storage.onChanged.addListener === "function"
      ) {
        browser.storage.onChanged.addListener((changes, areaName) => {
          if (areaName && areaName !== "local") return;
          scheduleRefresh();
        });
      }
      if (
        browser.tabs &&
        browser.tabs.onActivated &&
        typeof browser.tabs.onActivated.addListener === "function"
      ) {
        browser.tabs.onActivated.addListener(() => {
          wipeConfirmOpen = false;
          resetLearnedConfirmOpen = false;
          scheduleRefresh();
        });
      }
      if (
        browser.tabs &&
        browser.tabs.onUpdated &&
        typeof browser.tabs.onUpdated.addListener === "function"
      ) {
        browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
          if (!changeInfo) return;
          if (changeInfo.url || changeInfo.status === "complete") {
            scheduleRefresh();
          }
        });
      }
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("focus", () => scheduleRefresh());
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) scheduleRefresh();
      });
    }
  }

  function init() {
    if (initialized || typeof document === "undefined") return;
    initialized = true;
    bindUi();
    bindBackgroundEvents();
    render(null, { force: true });
    refresh({ force: true });
  }

  const helpers = {
    TOAST_DEFAULT,
    READY_REASON,
    DEFAULT_CONFIG,
    CONTROL_DEFS,
    GROUPS,
    DOMAIN_STATES,
    DOMAIN_LABELS,
    DOMAIN_TITLES,
    SITE_LIST_KEYS,
    clampInt,
    parseIntegerInRange,
    normalizeConfig,
    normalizeStats,
    normalizeSignals,
    normalizeDomains,
    normalizeDiagnostics,
    normalizeStringList,
    normalizeHostInput,
    normalizeState,
    fallbackState,
    statusInfo,
    friendlyError,
    errorDetailFrom,
    hostMatches,
    setHostInList,
    sortDomains,
    filterDomains,
    signalList,
    domainWhy,
    wipeConfirmCopy,
    controlState,
    buildDiagnostics,
    buildDiagnosticsJson,
    call,
    refresh,
    render,
    renderTabs,
    renderSettings,
    renderSites,
    renderDomains,
    renderStats,
    renderBackup,
    init,
    toast,
    setFooter,
    setActiveTab,
    getActiveTab() {
      return activeTab;
    },
    updateConfigKey,
    onToggleChange,
    onThresholdChange,
    onDnsTimeoutChange,
    onDomainOverride,
    onDomainSearch,
    setDomainFilter,
    getDomainFilter() {
      return domainFilter;
    },
    getDomainQuery() {
      return domainQuery;
    },
    onPauseClick,
    onBurnChange,
    onClearCache,
    openWipeConfirm,
    cancelWipeConfirm,
    confirmWipe,
    onResetStats,
    openResetLearnedConfirm,
    cancelResetLearnedConfirm,
    confirmClearLearned,
    submitSiteAdd,
    onRemoveSite,
    onExportSettings,
    onCopyJson,
    onApplyImport,
    onCopyDiagnostics,
    copyText,
    openResetConfirm,
    cancelResetConfirm,
    confirmReset,
    onRetry,
    getState() {
      return state;
    },
    setStateForTests(next) {
      state = next;
      renderedDomainsKey = "";
      renderedSitesKey = "";
      lastSiteKey = "";
    },
    getPendingConfig() {
      return Array.from(pendingConfig);
    },
  };

  if (typeof globalThis !== "undefined") {
    globalThis.__zenShieldPopup = helpers;
  }

  if (typeof document !== "undefined" && typeof browser !== "undefined") {
    init();
  }
})();
