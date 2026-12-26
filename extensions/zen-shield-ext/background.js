"use strict";

const DEFAULT_CONFIG = {
  enabled: true,
  heuristic_enabled: true,
  lan_guard_enabled: true,
  url_cleaner_enabled: true,
  referer_trim_enabled: true,
  gpc_enabled: true,
  strict_block_learned: false,
  ua_global: "default",
  ua_per_domain: {},
  allowlist_hosts: [],
  burn_on_close_hosts: [],
  canvas_noise_hosts: [],
};

const DNS_TTL_MS = 60 * 1000;
const DNS_MAX_ENTRIES = 2048;
const DNS_TIMEOUT_MS = 250;

let config = { ...DEFAULT_CONFIG };
let wasmReady = false;
let wasmError = null;
let persistTimer = null;
let registeredContentScripts = [];

const sessionCanvasSeed = (() => {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return (buf[0] >>> 0) || 0x9e3779b9;
})();

// In-memory TTL LRU DNS cache: host -> { ips: string[], cname: string|null, expiresAt: number }
const dnsCache = new Map();
// tabId -> current top-level URL
const tabUrls = new Map();
// tabId -> Set<thirdPartyEtld>
const tabThirdParties = new Map();
// tabId -> host (for burn-on-close cleanup)
const tabHosts = new Map();
// tabId -> count of actions taken on this tab (blocks, cookieblocks, URL cleans)
const tabActionCount = new Map();

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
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

function isLiteralIp(host) {
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  if (host.includes(":")) return true;
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) return true;
  return false;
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

function dnsCacheSet(host, ips, cname) {
  if (dnsCache.size >= DNS_MAX_ENTRIES) {
    const oldest = dnsCache.keys().next().value;
    if (oldest !== undefined) dnsCache.delete(oldest);
  }
  dnsCache.set(host, {
    ips: Array.isArray(ips) ? ips : [],
    cname: cname || null,
    expiresAt: Date.now() + DNS_TTL_MS,
  });
}

async function resolveDnsCached(host) {
  const cached = dnsCacheGet(host);
  if (cached) return cached;

  try {
    const res = await browser.dns.resolve(host, ["canonical_name"]);
    const ips = Array.isArray(res?.addresses) ? res.addresses : [];
    const cname = res?.canonicalName || null;
    dnsCacheSet(host, ips, cname);
    return { ips, cname };
  } catch (_e) {
    dnsCache.set(host, { ips: [], cname: null, expiresAt: Date.now() + 15000 });
    return { ips: [], cname: null };
  }
}

function recordThirdParty(tabId, domain) {
  if (tabId < 0 || !domain) return;
  let set = tabThirdParties.get(tabId);
  if (!set) {
    set = new Set();
    tabThirdParties.set(tabId, set);
  }
  set.add(domain);
}

function isHostMatchList(host, list) {
  if (!host || !Array.isArray(list)) return false;
  const hl = host.toLowerCase();
  return list.some((entry) => {
    const e = String(entry || "").trim().toLowerCase();
    return e && (hl === e || hl.endsWith(`.${e}`));
  });
}

function refreshTabBadge(tabId, urlOverride) {
  if (typeof tabId !== "number" || tabId < 0) return;
  const url = urlOverride || tabUrls.get(tabId) || "";
  const host = hostOf(url);
  const paused = !config.enabled || isHostMatchList(host, config.allowlist_hosts);
  if (paused) {
    browser.browserAction.setBadgeText({ tabId, text: "OFF" }).catch(() => {});
    browser.browserAction.setBadgeBackgroundColor({ tabId, color: "#64748b" }).catch(() => {});
    return;
  }
  const count = tabActionCount.get(tabId) || 0;
  browser.browserAction.setBadgeText({ tabId, text: count > 0 ? String(count) : "" }).catch(() => {});
  if (count > 0) {
    browser.browserAction.setBadgeBackgroundColor({ tabId, color: "#2563eb" }).catch(() => {});
  }
}

function bumpTabBadge(tabId, delta = 1) {
  if (typeof tabId !== "number" || tabId < 0 || delta <= 0) return;
  const next = (tabActionCount.get(tabId) || 0) + delta;
  tabActionCount.set(tabId, next);
  refreshTabBadge(tabId);
}

async function refreshActiveTabBadge() {
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab && typeof tab.id === "number") {
      refreshTabBadge(tab.id, tab.url || "");
    }
  } catch (_e) {}
}

function schedulePersistState() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (!wasmReady) return;
    const res = shieldCallSync({ cmd: "export_state" });
    if (res && res.ok && res.snapshot) {
      browser.storage.local.set({ heuristicSnapshot: res.snapshot }).catch(() => {});
    }
  }, 5000);
}

async function persistConfig() {
  if (wasmReady) {
    shieldCallSync({ cmd: "update_config", config });
  }
  await browser.storage.local.set({ config });
  await syncDynamicContentScripts();
  await refreshActiveTabBadge();
}

function applyHeaderMutations(headers, mutations) {
  if (!Array.isArray(mutations) || mutations.length === 0) return headers;
  let out = headers.slice();
  for (const m of mutations) {
    const nameLower = String(m.name || "").toLowerCase();
    if (!nameLower) continue;
    if (m.value === null || m.value === undefined) {
      out = out.filter((h) => h.name.toLowerCase() !== nameLower);
    } else {
      const idx = out.findIndex((h) => h.name.toLowerCase() === nameLower);
      if (idx >= 0) {
        out[idx] = { name: out[idx].name, value: m.value };
      } else {
        out.push({ name: m.name, value: m.value });
      }
    }
  }
  return out;
}

function getOriginUrl(details) {
  if (details.originUrl && isHttpUrl(details.originUrl)) return details.originUrl;
  if (details.documentUrl && isHttpUrl(details.documentUrl)) return details.documentUrl;
  if (details.tabId >= 0 && tabUrls.has(details.tabId)) return tabUrls.get(details.tabId);
  return "";
}

function buildInjectedScriptCode(payload) {
  return `(() => {
    const cfg = ${JSON.stringify(payload)};
    const host = (location.hostname || "").toLowerCase().replace(/^\\[|\\]$/g, "");
    const matchHost = (list) =>
      Array.isArray(list) && list.some((e) => {
        const clean = String(e || "").trim().toLowerCase();
        return clean && (host === clean || host.endsWith("." + clean));
      });
    if (matchHost(cfg.allowlist)) return;

    let uaProf = null;
    if (cfg.uaPerDomain && host) {
      if (cfg.uaPerDomain[host]) {
        uaProf = cfg.uaPerDomain[host];
      } else {
        for (const [k, v] of Object.entries(cfg.uaPerDomain)) {
          if (host.endsWith("." + k.toLowerCase())) {
            uaProf = v;
            break;
          }
        }
      }
    }
    if (!uaProf && cfg.uaGlobal) {
      uaProf = cfg.uaGlobal;
    }

    if (uaProf && uaProf.userAgent) {
      const ua = uaProf.userAgent;
      const pl = uaProf.platform || "";
      const nav = window.wrappedJSObject.navigator;
      try {
        Object.defineProperty(nav, "userAgent", {
          get: exportFunction(() => ua, window),
          configurable: true,
        });
      } catch (_e) {}
      if (pl) {
        try {
          Object.defineProperty(nav, "platform", {
            get: exportFunction(() => pl, window),
            configurable: true,
          });
        } catch (_e) {}
      }
    }

    if (cfg.canvasSeed && matchHost(cfg.canvasHosts)) {
      const seed = cfg.canvasSeed >>> 0;
      const perturb = (pixels) => {
        const data = pixels.data;
        const len = data.length;
        for (let i = 0; i < len; i += 4) {
          // Deterministic per-session, per-pixel subtle LSB tweak on RGB only
          const h = Math.imul((i >> 2) ^ seed, 0x45d9f3b) >>> 0;
          if ((h & 0x1f) === 0) {
            data[i] = data[i] ^ 1;
          }
        }
        return pixels;
      };
      const origGetImageData = window.CanvasRenderingContext2D.prototype.getImageData;
      const pageOrigGetImageData = window.wrappedJSObject.CanvasRenderingContext2D.prototype.getImageData;
      const origGetContext = window.HTMLCanvasElement.prototype.getContext;
      const origToDataURL = window.HTMLCanvasElement.prototype.toDataURL;
      const origPutImageData = window.CanvasRenderingContext2D.prototype.putImageData;
      const origDrawImage = window.CanvasRenderingContext2D.prototype.drawImage;
      try {
        window.wrappedJSObject.CanvasRenderingContext2D.prototype.getImageData = exportFunction(
          function(sx, sy, sw, sh, settings) {
            const img = settings !== undefined
              ? pageOrigGetImageData.call(this, sx, sy, sw, sh, settings)
              : pageOrigGetImageData.call(this, sx, sy, sw, sh);
            return perturb(img);
          },
          window
        );
      } catch (_e) {}
      try {
        window.wrappedJSObject.HTMLCanvasElement.prototype.toDataURL = exportFunction(
          function(type, quality) {
            try {
              const w = this.width;
              const h = this.height;
              if (w > 0 && h > 0 && w <= 4096 && h <= 4096) {
                const ctx = origGetContext.call(this, "2d");
                if (ctx) {
                  const clone = document.createElement("canvas");
                  clone.width = w;
                  clone.height = h;
                  const cctx = origGetContext.call(clone, "2d");
                  origDrawImage.call(cctx, this, 0, 0);
                  const img = perturb(origGetImageData.call(cctx, 0, 0, w, h));
                  origPutImageData.call(cctx, img, 0, 0);
                  return quality !== undefined
                    ? origToDataURL.call(clone, type, quality)
                    : type !== undefined
                      ? origToDataURL.call(clone, type)
                      : origToDataURL.call(clone);
                }
              }
            } catch (_e) {}
            return quality !== undefined
              ? origToDataURL.call(this, type, quality)
              : type !== undefined
                ? origToDataURL.call(this, type)
                : origToDataURL.call(this);
          },
          window
        );
      } catch (_e) {}
    }
  })();`;
}

async function syncDynamicContentScripts() {
  const prev = registeredContentScripts;
  registeredContentScripts = [];
  for (const handle of prev) {
    try {
      await handle.unregister();
    } catch (_e) {}
  }

  if (!wasmReady || !config.enabled || !browser.contentScripts?.register) {
    return;
  }

  const st = shieldCallSync({ cmd: "get_state", page_url: "", third_party_domains: [] });
  const profileMap = new Map();
  for (const p of st?.ua_profiles || []) {
    if (p.id && p.id !== "default" && p.user_agent) {
      profileMap.set(p.id, { userAgent: p.user_agent, platform: p.platform || "" });
    }
  }

  const uaGlobalObj = config.ua_global && config.ua_global !== "default"
    ? profileMap.get(config.ua_global) || null
    : null;

  const uaPerDomainObj = {};
  const hostSet = new Set();
  for (const [rawHost, pid] of Object.entries(config.ua_per_domain || {})) {
    const h = String(rawHost || "").trim().toLowerCase();
    if (!h) continue;
    const prof = profileMap.get(pid) || null;
    if (prof) {
      uaPerDomainObj[h] = prof;
      hostSet.add(h);
    } else if (pid === "default") {
      // Explicit opt-out when ua_global is set
      uaPerDomainObj[h] = { userAgent: "", platform: "" };
    }
  }

  const canvasHosts = (Array.isArray(config.canvas_noise_hosts) ? config.canvas_noise_hosts : [])
    .map((h) => String(h || "").trim().toLowerCase())
    .filter(Boolean);
  for (const h of canvasHosts) {
    hostSet.add(h);
  }

  let matches = [];
  if (uaGlobalObj) {
    matches = ["http://*/*", "https://*/*"];
  } else if (hostSet.size > 0) {
    for (const h of hostSet) {
      matches.push(`*://${h}/*`);
      matches.push(`*://*.${h}/*`);
    }
  } else {
    // Zero content scripts registered under default settings!
    return;
  }

  const payload = {
    allowlist: config.allowlist_hosts || [],
    uaGlobal: uaGlobalObj,
    uaPerDomain: uaPerDomainObj,
    canvasHosts,
    canvasSeed: canvasHosts.length > 0 ? sessionCanvasSeed : 0,
  };

  try {
    const handle = await browser.contentScripts.register({
      matches,
      js: [{ code: buildInjectedScriptCode(payload) }],
      runAt: "document_start",
      allFrames: false,
    });
    registeredContentScripts.push(handle);
  } catch (_e) {}
}

function handleBeforeRequest(details) {
  if (!isNetworkUrl(details.url)) return {};
  if (!wasmReady) {
    if (wasmError) return {};
    return bootstrapPromise.then(() => handleBeforeRequest(details));
  }

  const isMain = details.type === "main_frame";

  if (isMain && details.tabId >= 0) {
    tabUrls.set(details.tabId, details.url);
    tabHosts.set(details.tabId, hostOf(details.url));
    tabThirdParties.delete(details.tabId);
    tabActionCount.set(details.tabId, 0);
    refreshTabBadge(details.tabId, details.url);
  }

  const originUrl = isMain ? details.url : getOriginUrl(details);
  const res = shieldCallSync({
    cmd: "on_before_request",
    url: details.url,
    origin_url: originUrl,
    is_main_frame: isMain,
    now_ms: Date.now(),
  });
  if (!res || !res.ok || !res.before_request) return {};

  const dec = res.before_request;
  if (dec.third_party_domain) {
    recordThirdParty(details.tabId, dec.third_party_domain);
  }
  if (dec.cancel) {
    bumpTabBadge(details.tabId);
    return { cancel: true };
  }
  if (dec.redirect_url && dec.redirect_url !== details.url) {
    if (isMain && details.tabId >= 0) {
      tabUrls.set(details.tabId, dec.redirect_url);
      tabHosts.set(details.tabId, hostOf(dec.redirect_url));
    }
    bumpTabBadge(details.tabId);
    return { redirectUrl: dec.redirect_url };
  }

  // Subresource DNS-rebinding & CNAME cloaking check via cached browser.dns.resolve
  // (including same-origin DNS rebinding!)
  if (
    !isMain &&
    config.enabled &&
    config.lan_guard_enabled &&
    originUrl &&
    isHttpUrl(originUrl)
  ) {
    const targetHost = hostOf(details.url);
    const originHost = hostOf(originUrl);
    if (targetHost && originHost && !isLiteralIp(targetHost) && !isLiteralIp(originHost)) {
      const cached = dnsCacheGet(targetHost);
      if (cached) {
        const dnsRes = shieldCallSync({
          cmd: "on_dns_resolved",
          url: details.url,
          origin_url: originUrl,
          resolved_ips: cached.ips,
          cname: cached.cname,
          now_ms: Date.now(),
        });
        if (dnsRes?.before_request?.cancel) {
          bumpTabBadge(details.tabId);
          schedulePersistState();
          return { cancel: true };
        }
      } else {
        return Promise.race([
          resolveDnsCached(targetHost).then((info) => {
            const dnsRes = shieldCallSync({
              cmd: "on_dns_resolved",
              url: details.url,
              origin_url: originUrl,
              resolved_ips: info.ips,
              cname: info.cname,
              now_ms: Date.now(),
            });
            if (dnsRes?.before_request?.cancel) {
              bumpTabBadge(details.tabId);
              schedulePersistState();
              return { cancel: true };
            }
            return {};
          }),
          new Promise((resolve) => setTimeout(() => resolve({}), DNS_TIMEOUT_MS)),
        ]);
      }
    }
  }

  return {};
}

function handleBeforeSendHeaders(details) {
  if (!isHttpUrl(details.url)) return {};
  if (!wasmReady) {
    if (wasmError) return {};
    return bootstrapPromise.then(() => handleBeforeSendHeaders(details));
  }

  const isMain = details.type === "main_frame";
  const originUrl = isMain ? details.url : getOriginUrl(details);
  const headers = (details.requestHeaders || []).map((h) => ({
    name: h.name,
    value: typeof h.value === "string" ? h.value : "",
  }));

  const res = shieldCallSync({
    cmd: "on_before_send_headers",
    url: details.url,
    origin_url: originUrl,
    headers,
    now_ms: Date.now(),
  });
  if (!res || !res.ok || !res.header_decision) return {};

  const hd = res.header_decision;
  if (hd.third_party_domain) {
    recordThirdParty(details.tabId, hd.third_party_domain);
  }
  if (hd.stripped_cookies) {
    bumpTabBadge(details.tabId);
  }
  if (hd.promoted_state) {
    schedulePersistState();
  }
  if (!hd.mutations || hd.mutations.length === 0) return {};

  return {
    requestHeaders: applyHeaderMutations(details.requestHeaders || [], hd.mutations),
  };
}

function handleHeadersReceived(details) {
  if (!isHttpUrl(details.url) || details.type === "main_frame") return {};
  if (!wasmReady) {
    if (wasmError) return {};
    return bootstrapPromise.then(() => handleHeadersReceived(details));
  }

  const originUrl = getOriginUrl(details);
  const headers = (details.responseHeaders || [])
    .filter((h) => {
      const nl = h.name.toLowerCase();
      return nl === "set-cookie" || nl === "etag";
    })
    .map((h) => ({
      name: h.name,
      value: typeof h.value === "string" ? h.value : "",
    }));

  if (headers.length === 0) return {};

  const res = shieldCallSync({
    cmd: "on_headers_received",
    url: details.url,
    origin_url: originUrl,
    headers,
    now_ms: Date.now(),
  });
  if (!res || !res.ok || !res.header_decision) return {};

  const hd = res.header_decision;
  if (hd.stripped_cookies) {
    bumpTabBadge(details.tabId);
  }
  if (hd.promoted_state) {
    schedulePersistState();
  }
  if (!hd.mutations || hd.mutations.length === 0) return {};

  return {
    responseHeaders: applyHeaderMutations(details.responseHeaders || [], hd.mutations),
  };
}

async function copyTextToClipboard(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_e) {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch (_e) {
    return false;
  }
}

async function clearCacheAndReload() {
  await browser.browsingData.remove({ since: 0 }, { cache: true });
  const [active] = await browser.tabs.query({ active: true, currentWindow: true });
  if (active && typeof active.id === "number") {
    await browser.tabs.reload(active.id, { bypassCache: true }).catch(() => {});
  }
  return { ok: true };
}

async function wipeOriginData(host) {
  if (!host) return { ok: false };
  await browser.browsingData.remove(
    { hostnames: [host] },
    { cookies: true, indexedDB: true, localStorage: true, serviceWorkers: true }
  );
  return { ok: true };
}

async function setupContextMenus() {
  try {
    await browser.contextMenus.removeAll();
    browser.contextMenus.create({
      id: "zen-shield-copy-clean-url",
      title: "Copy Clean URL (zen-shield)",
      contexts: ["link", "page"],
    });
  } catch (_e) {}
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

browser.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "zen-shield-copy-clean-url") return;
  const raw = info.linkUrl || info.pageUrl || tab?.url || "";
  if (!raw || !wasmReady) return;
  const res = shieldCallSync({ cmd: "clean_url", url: raw });
  const clean = res?.cleaned_url || raw;
  await copyTextToClipboard(clean);
});

browser.commands.onCommand.addListener((command) => {
  if (command === "clear-cache") {
    clearCacheAndReload();
  }
});

browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url && isHttpUrl(changeInfo.url)) {
    tabUrls.set(tabId, changeInfo.url);
    tabHosts.set(tabId, hostOf(changeInfo.url));
    refreshTabBadge(tabId, changeInfo.url);
  }
});

browser.tabs.onActivated.addListener(({ tabId }) => {
  refreshTabBadge(tabId);
});

browser.tabs.onRemoved.addListener(async (tabId) => {
  const closedHost = tabHosts.get(tabId);
  tabUrls.delete(tabId);
  tabThirdParties.delete(tabId);
  tabHosts.delete(tabId);
  tabActionCount.delete(tabId);

  if (closedHost && isHostMatchList(closedHost, config.burn_on_close_hosts)) {
    const stillOpen = Array.from(tabHosts.values()).some((h) => h === closedHost);
    if (!stillOpen) {
      await wipeOriginData(closedHost).catch(() => {});
    }
  }
});

browser.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return undefined;

  if (msg.type === "getPopupState") {
    return (wasmReady || wasmError ? Promise.resolve() : bootstrapPromise)
      .then(() => browser.tabs.query({ active: true, currentWindow: true }))
      .then(([tab]) => {
        const tabId = tab?.id ?? -1;
        const pageUrl = tab?.url || "";
        const pageHost = isHttpUrl(pageUrl) ? hostOf(pageUrl) : "";
        const tps = Array.from(tabThirdParties.get(tabId) || []);
        const coreState = wasmReady
          ? shieldCallSync({ cmd: "get_state", page_url: pageUrl, third_party_domains: tps })
          : { ok: false, error: wasmError || "wasm_loading" };

        return {
          wasmReady,
          wasmError,
          config,
          pageUrl,
          pageHost,
          pausedOnSite: isHostMatchList(pageHost, config.allowlist_hosts),
          burnOnClose: isHostMatchList(pageHost, config.burn_on_close_hosts),
          canvasNoiseOnSite: isHostMatchList(pageHost, config.canvas_noise_hosts),
          siteUa: (pageHost && config.ua_per_domain?.[pageHost]) || "",
          stats: coreState?.stats || null,
          domainStatuses: coreState?.domain_statuses || [],
          uaProfiles: coreState?.ua_profiles || [],
          dynamicScriptsCount: registeredContentScripts.length,
        };
      });
  }

  if (msg.type === "updateConfig") {
    config = { ...config, ...(msg.patch || {}) };
    return persistConfig().then(() => ({ ok: true, config }));
  }

  if (msg.type === "toggleSiteList") {
    const { listKey, host } = msg;
    if (!host || !["allowlist_hosts", "burn_on_close_hosts", "canvas_noise_hosts"].includes(listKey)) {
      return Promise.resolve({ ok: false });
    }
    const list = Array.isArray(config[listKey]) ? config[listKey].slice() : [];
    const idx = list.indexOf(host);
    if (idx >= 0) {
      list.splice(idx, 1);
    } else {
      list.push(host);
    }
    config = { ...config, [listKey]: list };
    return persistConfig().then(() => ({ ok: true, config }));
  }

  if (msg.type === "setSiteUa") {
    const { host, profileId } = msg;
    if (!host) return Promise.resolve({ ok: false });
    const map = { ...(config.ua_per_domain || {}) };
    if (!profileId || profileId === "inherit") {
      delete map[host];
    } else {
      map[host] = profileId;
    }
    config = { ...config, ua_per_domain: map };
    return persistConfig().then(() => ({ ok: true, config }));
  }

  if (msg.type === "setDomainOverride") {
    if (!wasmReady) return Promise.resolve({ ok: false });
    const res = shieldCallSync({
      cmd: "set_domain_override",
      domain: msg.domain,
      state: msg.state === "auto" ? null : msg.state,
      now_ms: Date.now(),
    });
    schedulePersistState();
    return Promise.resolve({ ok: Boolean(res?.ok), stats: res?.stats || null });
  }

  if (msg.type === "clearCache") {
    return clearCacheAndReload();
  }

  if (msg.type === "wipeSite") {
    return wipeOriginData(msg.host);
  }

  return undefined;
});

async function bootstrap() {
  const stored = await browser.storage.local.get(["config", "heuristicSnapshot"]);
  if (stored?.config) {
    config = { ...DEFAULT_CONFIG, ...stored.config };
  }

  try {
    await initShieldWasm();
    shieldCallSync({
      cmd: "init",
      config,
      snapshot: stored?.heuristicSnapshot || null,
    });
    wasmReady = true;
  } catch (err) {
    wasmReady = false;
    wasmError = String(err);
  }

  const tabs = await browser.tabs.query({});
  for (const tab of tabs) {
    if (tab.id >= 0 && tab.url && isHttpUrl(tab.url)) {
      tabUrls.set(tab.id, tab.url);
      tabHosts.set(tab.id, hostOf(tab.url));
      refreshTabBadge(tab.id, tab.url);
    }
  }

  await syncDynamicContentScripts();
  await setupContextMenus();
}

const bootstrapPromise = bootstrap();
