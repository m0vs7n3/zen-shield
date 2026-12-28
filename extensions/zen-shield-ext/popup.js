(function () {
  "use strict";

  const TOAST_DEFAULT = "Changes save automatically.";
  const TOAST_MS = 2800;
  const REFRESH_DEBOUNCE_MS = 80;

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
    storage_failed: "That setting couldn't be saved.",
    config_failed: "That setting couldn't be saved.",
    wipe_failed: "Couldn't clear site data. Try again.",
    clear_failed: "Couldn't clear the cache. Try again.",
    site_failed: "That site action failed. Try again.",
    timeout: "Shield took too long to respond. Try again.",
    busy: "Shield is busy. Try again.",
    transport: "Shield isn't responding. Try again.",
    malformed: "Shield sent an unexpected response. Try again.",
  };

  let state = null;
  let initialized = false;
  let activeTab = "overview";
  let wipeConfirmOpen = false;
  let resetConfirmOpen = false;
  let pendingRender = false;
  let refreshTimer = null;
  let toastTimer = null;
  let lastSiteKey = "";
  let renderedDomainsKey = "";

  const domainRefs = new Map();
  const keySeq = Object.create(null);
  const domainSeq = new Map();
  let burnSeq = 0;
  const busy = { pause: false, wipe: false, cache: false, retry: false, reset: false };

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

  function normalizeDomains(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const domain = typeof item.domain === "string" ? item.domain.trim() : "";
      if (!domain) continue;
      const stateName = DOMAIN_STATES.includes(item.state) ? item.state : "auto";
      const seenRaw = item.seenSites != null ? item.seenSites : item.seen_sites;
      out.push({
        domain,
        state: stateName,
        seenSites: safeCount(seenRaw),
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

  function normalizeState(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const config = normalizeConfig(src.config);
    const host = typeof src.host === "string" ? src.host : "";
    const isHttp = src.isHttp === true;
    return {
      hasData: true,
      ready: src.ready === true,
      error:
        typeof src.error === "string" && src.error.trim() ? src.error : null,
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
    };
  }

  function fallbackState(detail) {
    return {
      hasData: false,
      ready: false,
      error: detail || "Unknown error",
      host: "",
      isHttp: false,
      paused: false,
      burnOnClose: false,
      config: normalizeConfig({}),
      stats: normalizeStats(null),
      domains: [],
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

  function wipeConfirmCopy(host) {
    return `Clear cookies and storage for ${host}? You'll be signed out.`;
  }

  function controlState(def, cfg) {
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
    const list = $("domain-list");
    let winY = 0;
    let docTop = 0;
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
    return {
      listTop: list && typeof list.scrollTop === "number" ? list.scrollTop : 0,
      winY,
      docTop,
    };
  }

  function restoreScroll(saved) {
    if (!saved) return;
    const list = $("domain-list");
    if (list && saved.listTop) list.scrollTop = saved.listTop;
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
    if (!el || typeof el.focus !== "function") return;
    try {
      el.focus({ preventScroll: true });
    } catch (_e) {
      try {
        el.focus();
      } catch (_e2) {}
    }
  }

  function focusElement(el) {
    if (!el || typeof el.focus !== "function") return;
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

  function renderStatus(st) {
    const info = statusInfo(st);
    const pill = $("status-pill");
    if (pill) pill.className = "pill " + info.cls;
    const text = $("status-text");
    if (text) text.textContent = info.text;

    const cacheBtn = $("clear-cache-btn");
    if (cacheBtn) {
      const hasData = Boolean(st && st.hasData);
      cacheBtn.disabled = !hasData;
      setAriaDisabled(cacheBtn, !hasData);
      cacheBtn.title = hasData ? "Clear cache & reload" : "Starting…";
      if (busy.cache) cacheBtn.setAttribute("aria-busy", "true");
      else cacheBtn.removeAttribute("aria-busy");
    }
  }

  function renderLoading(st) {
    const loading = !st || (!st.ready && !st.error);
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
        : "Internal pages can't be paused or cleared per site";
    }

    const note = $("site-note");
    if (note) note.hidden = canSite;

    const badge = $("site-paused-badge");
    if (badge) badge.hidden = !(canSite && st.paused);

    const pauseBtn = $("pause-btn");
    if (pauseBtn) {
      pauseBtn.textContent = st.paused
        ? "Resume on this site"
        : "Pause on this site";
      pauseBtn.disabled = !canSite;
      setAriaDisabled(pauseBtn, !canSite);
      if (canSite) {
        pauseBtn.title = st.paused
          ? `Resume shield on ${st.host}`
          : `Pause shield on ${st.host}`;
        pauseBtn.removeAttribute("aria-describedby");
      } else {
        pauseBtn.title = "Site controls unavailable on internal pages";
        pauseBtn.setAttribute("aria-describedby", "site-note");
      }
    }

    const wipeBtn = $("wipe-btn");
    const confirmBox = $("wipe-confirm");
    const showConfirm = Boolean(canSite && wipeConfirmOpen);

    if (wipeBtn) {
      wipeBtn.hidden = showConfirm;
      wipeBtn.disabled = !canSite;
      setAriaDisabled(wipeBtn, !canSite);
      if (canSite) {
        wipeBtn.title = `Clear cookies and storage for ${st.host}`;
        wipeBtn.removeAttribute("aria-describedby");
      } else {
        wipeBtn.title = "Site controls unavailable on internal pages";
        wipeBtn.setAttribute("aria-describedby", "site-note");
      }
    }

    if (confirmBox) confirmBox.hidden = !showConfirm;

    const confirmText = $("wipe-confirm-text");
    if (confirmText && showConfirm) {
      confirmText.textContent = wipeConfirmCopy(st.host);
    }

    const cancelBtn = $("wipe-cancel-btn");
    if (cancelBtn) cancelBtn.disabled = !showConfirm;
    const confirmBtn = $("wipe-confirm-btn");
    if (confirmBtn) confirmBtn.disabled = !showConfirm;

    const burn = $("burn-toggle");
    if (burn) {
      burn.checked = Boolean(canSite && st.burnOnClose);
      burn.disabled = !canSite;
      setAriaDisabled(burn, !canSite);
      const reason = canSite
        ? st.burnOnClose
          ? `Stop clearing data when ${st.host} closes`
          : `Clear data for ${st.host} when its last tab closes`
        : "Site controls unavailable on internal pages";
      burn.title = reason;
      if (canSite) burn.removeAttribute("aria-describedby");
      else burn.setAttribute("aria-describedby", "site-note");
      const row =
        typeof burn.closest === "function"
          ? burn.closest(".toggle-row")
          : $("site-burn-row");
      if (row) {
        row.title = reason;
        if (row.classList) row.classList.toggle("is-disabled", !canSite);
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
      const info = controlState(def, cfg);
      const noteId = GROUPS[def.group].noteId;
      const hintId = "hint-" + def.key;
      if (def.kind === "toggle") {
        const input = $("toggle-" + def.key);
        if (!input) continue;
        const checked = Boolean(cfg[def.key]);
        if (input.checked !== checked) input.checked = checked;
        input.disabled = info.disabled;
        setAriaDisabled(input, info.disabled);
        input.setAttribute(
          "aria-describedby",
          info.disabled ? hintId + " " + noteId : hintId
        );
        input.title = info.disabled ? info.reason : "";
        const row =
          typeof input.closest === "function"
            ? input.closest(".toggle-row")
            : null;
        if (row) {
          if (row.classList) row.classList.toggle("is-disabled", info.disabled);
          row.title = info.disabled ? info.reason : "";
        }
      } else if (def.kind === "select") {
        const sel = $("select-" + def.key);
        if (!sel) continue;
        const val = String(cfg[def.key]);
        if (String(sel.value) !== val) sel.value = val;
        sel.disabled = info.disabled;
        setAriaDisabled(sel, info.disabled);
        sel.title = info.disabled ? info.reason : "";
        sel.setAttribute(
          "aria-describedby",
          info.disabled ? hintId + " " + noteId : hintId
        );
        const row =
          typeof sel.closest === "function" ? sel.closest(".field-row") : null;
        if (row && row.classList) {
          row.classList.toggle("is-disabled", info.disabled);
        }
      } else if (def.kind === "number") {
        const input = $("input-" + def.key);
        if (!input) continue;
        const val = String(cfg[def.key]);
        if (String(input.value) !== val) input.value = val;
        input.disabled = info.disabled;
        setAriaDisabled(input, info.disabled);
        input.title = info.disabled ? info.reason : "";
        input.setAttribute(
          "aria-describedby",
          info.disabled ? hintId + " " + noteId : hintId
        );
        const row =
          typeof input.closest === "function"
            ? input.closest(".field-row")
            : null;
        if (row && row.classList) {
          row.classList.toggle("is-disabled", info.disabled);
        }
      }
    }
    renderGroupNotes(cfg);

    const resetBtn = $("reset-config-btn");
    const resetConfirm = $("reset-confirm");
    if (resetBtn) resetBtn.hidden = resetConfirmOpen;
    if (resetConfirm) resetConfirm.hidden = !resetConfirmOpen;
    const resetCancel = $("reset-cancel-btn");
    if (resetCancel) resetCancel.disabled = !resetConfirmOpen;
    const resetOk = $("reset-confirm-btn");
    if (resetOk) resetOk.disabled = !resetConfirmOpen;
  }

  function buildDomainRows(list, sorted) {
    list.textContent = "";
    domainRefs.clear();
    if (sorted.length === 0) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = "No third-party domains seen yet.";
      list.appendChild(li);
      return;
    }
    for (const d of sorted) {
      const li = document.createElement("li");
      li.className = "domain-item";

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

      li.appendChild(top);
      li.appendChild(seg);
      list.appendChild(li);
      domainRefs.set(d.domain, { li, name, sites, buttons });
    }
  }

  function renderDomains(st) {
    const list = $("domain-list");
    if (!list) return;
    const sorted = sortDomains(st.domains);
    const count = $("domain-count");
    if (count) count.textContent = String(sorted.length);

    const namesKey = sorted.map((d) => d.domain).join("\u0001");
    if (namesKey !== renderedDomainsKey) {
      renderedDomainsKey = namesKey;
      buildDomainRows(list, sorted);
    }

    for (const d of sorted) {
      const refs = domainRefs.get(d.domain);
      if (!refs) continue;
      if (d.seenSites > 0) {
        refs.sites.hidden = false;
        refs.sites.textContent = String(d.seenSites);
        const label = `Seen on ${d.seenSites} first-party site${
          d.seenSites === 1 ? "" : "s"
        }`;
        refs.sites.title = label;
        refs.sites.setAttribute("aria-label", label);
      } else {
        refs.sites.hidden = true;
        refs.sites.textContent = "";
        refs.sites.removeAttribute("title");
        refs.sites.removeAttribute("aria-label");
      }
      for (const stateName of DOMAIN_STATES) {
        const btn = refs.buttons.get(stateName);
        if (!btn) continue;
        const pressed = d.state === stateName;
        btn.setAttribute("aria-pressed", pressed ? "true" : "false");
        btn.disabled = !st.ready;
        setAriaDisabled(btn, !st.ready);
        if (!st.ready) {
          btn.title = "Protection unavailable — retry to change rules";
          btn.setAttribute("aria-describedby", "retry-btn");
        } else {
          btn.title = DOMAIN_TITLES[stateName];
          btn.removeAttribute("aria-describedby");
        }
      }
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
    renderLoading(st);
    renderTabs();
    if (st && st.hasData) {
      renderSite(st);
      renderStats(st);
      renderDomains(st);
      renderSettings(st);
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
    if (!state || !state.hasData) return false;
    const prev = state.config[key];
    if (prev === next) {
      render(state, { force: true });
      return false;
    }
    const seq = (keySeq[key] || 0) + 1;
    keySeq[key] = seq;
    state.config = Object.assign({}, state.config, { [key]: next });
    render(state, { force: true });

    const res = await call({ type: "updateConfig", patch: { [key]: next } });
    if (keySeq[key] !== seq) return false;
    if (!res.ok) {
      if (state && state.hasData) {
        state.config = Object.assign({}, state.config, { [key]: prev });
      }
      render(state, { force: true });
      toast(friendlyError(res.error), "error");
      return false;
    }
    if (res.data && res.data.config && state && state.hasData) {
      const cfg = normalizeConfig(res.data.config);
      state = Object.assign({}, state, { config: cfg });
      if (typeof res.data.paused === "boolean") state.paused = res.data.paused;
      else if (state.isHttp && state.host) {
        state.paused = hostMatches(state.host, cfg.allowlist_hosts);
      }
      if (typeof res.data.burnOnClose === "boolean") {
        state.burnOnClose = res.data.burnOnClose;
      } else if (state.isHttp && state.host) {
        state.burnOnClose = hostMatches(state.host, cfg.burn_on_close_hosts);
      }
    }
    render(state, { force: true });
    toast("Setting saved");
    refresh({ force: true });
    return true;
  }

  function onToggleChange(key, input) {
    if (!state || !state.hasData) {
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
    const entry = state.domains.find((d) => d.domain === domain);
    if (!entry || entry.state === nextState) return;
    const prev = entry.state;
    const seq = (domainSeq.get(domain) || 0) + 1;
    domainSeq.set(domain, seq);
    entry.state = nextState;
    render(state, { force: true });

    const res = await call({
      type: "setDomainOverride",
      domain,
      state: nextState,
    });
    if (domainSeq.get(domain) !== seq) return;
    if (!res.ok) {
      const current = state && state.domains.find((d) => d.domain === domain);
      if (current) current.state = prev;
      render(state, { force: true });
      toast(friendlyError(res.error), "error");
      return;
    }
    if (res.data && Array.isArray(res.data.domains)) {
      state = Object.assign({}, state, {
        domains: normalizeDomains(res.data.domains),
      });
    }
    render(state, { force: true });
    toast("Rule saved");
    refresh({ force: true });
  }

  async function onPauseClick() {
    if (!state || !state.hasData || !state.isHttp || !state.host || busy.pause) {
      return;
    }
    const host = state.host;
    const action = state.paused ? "resume" : "pause";
    const prev = state.paused;
    busy.pause = true;
    state.paused = action === "pause";
    render(state, { force: true });

    const res = await call({ type: "site", host, action });
    busy.pause = false;
    if (!res.ok) {
      if (state && state.host === host) state.paused = prev;
      render(state, { force: true });
      toast(friendlyError(res.error), "error");
      return;
    }
    toast(action === "pause" ? `Paused on ${host}` : `Resumed on ${host}`);
    await refresh({ force: true });
  }

  async function onBurnChange(input) {
    if (!state || !state.hasData || !state.isHttp || !state.host) {
      if (input) input.checked = Boolean(state && state.burnOnClose);
      return;
    }
    const host = state.host;
    const nextOn = Boolean(input.checked);
    const prevOn = Boolean(state.burnOnClose);
    const prevList = normalizeStringList(state.config.burn_on_close_hosts);
    const seq = ++burnSeq;
    const nextList = setHostInList(prevList, host, nextOn);
    state.config = Object.assign({}, state.config, {
      burn_on_close_hosts: nextList,
    });
    state.burnOnClose = nextOn;
    render(state, { force: true });

    const res = await call({
      type: "updateConfig",
      patch: { burn_on_close_hosts: nextList },
    });
    if (seq !== burnSeq) return;
    if (!res.ok) {
      if (state && state.host === host) {
        state.config = Object.assign({}, state.config, {
          burn_on_close_hosts: prevList,
        });
        state.burnOnClose = prevOn;
      }
      render(state, { force: true });
      toast(friendlyError(res.error), "error");
      return;
    }
    if (res.data && res.data.config && state && state.hasData) {
      const cfg = normalizeConfig(res.data.config);
      state = Object.assign({}, state, {
        config: cfg,
        burnOnClose: hostMatches(host, cfg.burn_on_close_hosts),
      });
    }
    render(state, { force: true });
    toast(
      nextOn
        ? `Burn on close enabled for ${host}`
        : `Burn on close disabled for ${host}`
    );
    refresh({ force: true });
  }

  function setActiveTab(tab) {
    const next = tab === "settings" ? "settings" : "overview";
    if (activeTab !== next) {
      activeTab = next;
      wipeConfirmOpen = false;
      resetConfirmOpen = false;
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
    if (!state || !state.hasData || !state.isHttp || !state.host) return;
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
    if (!state || !state.hasData || !state.isHttp || !state.host || busy.wipe) {
      return;
    }
    const host = state.host;
    busy.wipe = true;
    const res = await call({ type: "site", host, action: "wipe" });
    busy.wipe = false;
    wipeConfirmOpen = false;
    render(state, { force: true, restoreFocus: false });
    const btn = $("wipe-btn");
    if (btn && !btn.disabled) focusElement(btn);
    if (!res.ok) {
      toast(friendlyError(res.error), "error");
      return;
    }
    toast(`Cleared site data for ${host}`);
    refresh({ force: true });
  }

  async function onClearCache() {
    if (busy.cache) return;
    busy.cache = true;
    const btn = $("clear-cache-btn");
    if (btn) btn.setAttribute("aria-busy", "true");
    const host = state && state.hasData ? state.host : "";
    const res = await call({ type: "site", host, action: "clearCache" });
    busy.cache = false;
    if (btn) btn.removeAttribute("aria-busy");
    if (!res.ok) {
      toast(friendlyError(res.error), "error");
      return;
    }
    toast("Cache cleared and tab reloaded");
  }

  function openResetConfirm() {
    if (busy.reset) return;
    resetConfirmOpen = true;
    render(state, { force: true, restoreFocus: false });
    focusElement($("reset-cancel-btn"));
  }

  function cancelResetConfirm() {
    if (!resetConfirmOpen) return;
    resetConfirmOpen = false;
    render(state, { force: true, restoreFocus: false });
    const btn = $("reset-config-btn");
    if (btn && !btn.hidden) focusElement(btn);
  }

  async function confirmReset() {
    if (busy.reset) return;
    busy.reset = true;
    const res = await call({ type: "resetConfig" });
    busy.reset = false;
    resetConfirmOpen = false;
    if (!res.ok) {
      render(state, { force: true, restoreFocus: false });
      const btn = $("reset-config-btn");
      if (btn && !btn.hidden) focusElement(btn);
      toast(friendlyError(res.error), "error");
      return;
    }
    if (state && state.hasData) {
      if (res.data && res.data.config) {
        const cfg = normalizeConfig(res.data.config);
        state = Object.assign({}, state, { config: cfg });
        if (state.isHttp && state.host) {
          state.paused = hostMatches(state.host, cfg.allowlist_hosts);
          state.burnOnClose = hostMatches(state.host, cfg.burn_on_close_hosts);
        }
      }
    }
    render(state, { force: true, restoreFocus: false });
    const btn = $("reset-config-btn");
    if (btn && !btn.hidden) focusElement(btn);
    toast("Settings reset to defaults");
    refresh({ force: true });
  }

  async function onRetry() {
    if (busy.retry) return;
    busy.retry = true;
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

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("keydown", (e) => {
        if (!e) return;
        if (e.key === "Escape" || e.key === "Esc") {
          if (wipeConfirmOpen) cancelWipeConfirm();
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
    DEFAULT_CONFIG,
    CONTROL_DEFS,
    GROUPS,
    DOMAIN_STATES,
    DOMAIN_LABELS,
    DOMAIN_TITLES,
    clampInt,
    parseIntegerInRange,
    normalizeConfig,
    normalizeStats,
    normalizeDomains,
    normalizeStringList,
    normalizeState,
    fallbackState,
    statusInfo,
    friendlyError,
    errorDetailFrom,
    hostMatches,
    setHostInList,
    sortDomains,
    wipeConfirmCopy,
    controlState,
    call,
    refresh,
    render,
    renderTabs,
    renderSettings,
    init,
    toast,
    setActiveTab,
    getActiveTab() {
      return activeTab;
    },
    updateConfigKey,
    openResetConfirm,
    cancelResetConfirm,
    confirmReset,
    openWipeConfirm,
    cancelWipeConfirm,
    confirmWipe,
    onRetry,
    getState() {
      return state;
    },
    setStateForTests(next) {
      state = next;
    },
  };

  if (typeof globalThis !== "undefined") {
    globalThis.__zenShieldPopup = helpers;
  }

  if (typeof document !== "undefined" && typeof browser !== "undefined") {
    init();
  }
})();
