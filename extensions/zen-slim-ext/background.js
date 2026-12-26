"use strict";

const HOST_NAME = "zen_slim_host";
const ALARM_NAME = "zen-slim-tick";

const DEFAULT_CONFIG = {
  enabled: true,
  active_ws_idle_secs: 300,
  hidden_ws_idle_secs: 120,
  soft_minimize_mib: 900,
  minimize_cooldown_secs: 60,
  pss_ceiling_mib: 1200,
  min_avail_ram_mib: 2048,
  protect_pinned: true,
  allowlist_hosts: [],
  max_pressure_discards_per_tick: 4,
};

const hasEngine = Boolean(
  browser.zenSlimEngine &&
    typeof browser.zenSlimEngine.getTabDetails === "function"
);

let config = { ...DEFAULT_CONFIG };
let port = null;
let hostConnected = false;
let lastMemory = null;
let lastDecision = null;
let lastTopTabs = [];
let totalDiscarded = 0;
let totalMinimized = 0;

function formatBadgeMib(mib) {
  if (typeof mib !== "number" || !Number.isFinite(mib)) return "";
  if (mib >= 1000) return `${(mib / 1024).toFixed(1)}G`;
  return `${Math.round(mib)}M`;
}

async function updateBadge(tabs) {
  if (lastMemory && typeof lastMemory.zen_pss_mib === "number") {
    const text = formatBadgeMib(lastMemory.zen_pss_mib);
    const over =
      config.pss_ceiling_mib > 0 &&
      lastMemory.zen_pss_mib > config.pss_ceiling_mib;
    const soft =
      !over &&
      config.soft_minimize_mib > 0 &&
      lastMemory.zen_pss_mib >= config.soft_minimize_mib;
    await browser.browserAction.setBadgeText({ text });
    await browser.browserAction.setBadgeBackgroundColor({
      color: over ? "#dc2626" : soft ? "#d97706" : "#2563eb",
    });
  } else {
    const frozen = tabs.filter((t) => t.discarded).length;
    await browser.browserAction.setBadgeText({
      text: frozen > 0 ? String(frozen) : "",
    });
    await browser.browserAction.setBadgeBackgroundColor({ color: "#475569" });
  }
}

function connectHost() {
  if (port) return port;
  try {
    port = browser.runtime.connectNative(HOST_NAME);
    hostConnected = true;
    port.onMessage.addListener(handleHostMessage);
    port.onDisconnect.addListener(() => {
      port = null;
      hostConnected = false;
    });
    port.postMessage({ cmd: "ping" });
  } catch (_err) {
    port = null;
    hostConnected = false;
  }
  return port;
}

async function invokeMinimizeMemory() {
  if (!hasEngine) return { ok: false, elapsed_ms: 0, dropped_preload: false };
  try {
    const res = await browser.zenSlimEngine.minimizeMemory();
    totalMinimized += 1;
    const p = connectHost();
    if (p) {
      p.postMessage({
        cmd: "minimized",
        elapsed_ms: Number(res?.elapsed_ms) || 0,
        dropped_preload: Boolean(res?.dropped_preload),
        now_ms: Date.now(),
      });
    }
    return res;
  } catch (_err) {
    return { ok: false, elapsed_ms: 0, dropped_preload: false };
  }
}

async function handleHostMessage(msg) {
  if (!msg || !msg.ok) return;
  if (msg.memory) {
    lastMemory = msg.memory;
  }
  if (msg.cmd === "evaluate" && msg.decision) {
    lastDecision = msg.decision;
    if (Array.isArray(msg.decision.top_tabs)) {
      lastTopTabs = msg.decision.top_tabs;
    }
    const toDiscard =
      config.enabled && Array.isArray(msg.decision.discard_tab_ids)
        ? msg.decision.discard_tab_ids
        : [];
    if (toDiscard.length > 0) {
      await discardTabs(toDiscard);
    }
    if (config.enabled && msg.decision.should_minimize && hasEngine) {
      if (toDiscard.length > 0) {
        // Give Gecko ~1.5s to exit discarded Web Content processes before compacting
        setTimeout(() => {
          invokeMinimizeMemory();
        }, 1500);
      } else {
        await invokeMinimizeMemory();
      }
    }
  }
  const tabs = await browser.tabs.query({});
  await updateBadge(tabs);
}

async function discardTabs(ids) {
  const unique = [...new Set(ids)].filter((id) => typeof id === "number");
  if (unique.length === 0) return 0;
  try {
    await browser.tabs.discard(unique);
    totalDiscarded += unique.length;
    return unique.length;
  } catch (_err) {
    let ok = 0;
    for (const id of unique) {
      try {
        await browser.tabs.discard(id);
        ok += 1;
      } catch (_e) {
        // Tab may have become active or closed concurrently
      }
    }
    totalDiscarded += ok;
    return ok;
  }
}

async function getNativeMap() {
  const map = new Map();
  if (!hasEngine) return map;
  try {
    const details = await browser.zenSlimEngine.getTabDetails();
    if (Array.isArray(details)) {
      for (const item of details) {
        if (item && typeof item.id === "number") {
          map.set(item.id, item);
        }
      }
    }
  } catch (_err) {
    // Gracefully fall back to standard WebExtension metadata
  }
  return map;
}

function mergeTabs(tabs, nativeMap) {
  return tabs.map((t) => {
    const nat = nativeMap.get(t.id);
    const inActiveWs = nat ? nat.in_active_workspace : !t.hidden;
    return {
      id: t.id,
      window_id: t.windowId || 0,
      active: Boolean(t.active),
      pinned: Boolean(t.pinned),
      audible: Boolean(t.audible),
      hidden: Boolean(t.hidden || !inActiveWs),
      discarded: Boolean(t.discarded || nat?.is_discarded),
      last_accessed_ms: Math.max(0, Math.floor(t.lastAccessed || 0)),
      url: String(t.url || ""),
      title: String(t.title || nat?.title || ""),
      workspace_id: String(nat?.workspace_id || ""),
      os_pids: Array.isArray(nat?.os_pids) ? nat.os_pids : [],
      is_split: Boolean(nat?.is_split),
      is_essential: Boolean(nat?.is_essential),
      is_glance: Boolean(nat?.is_glance),
      is_empty_tab: Boolean(nat?.is_empty_tab),
      is_pip: Boolean(nat?.is_pip),
      has_webrtc: Boolean(nat?.has_webrtc),
      has_before_unload: Boolean(nat?.has_before_unload),
    };
  });
}

function jsFallbackEvaluate(tabs) {
  const now = Date.now();
  const ids = [];
  for (const t of tabs) {
    if (t.active || t.audible || t.discarded) continue;
    if (
      t.is_split ||
      t.is_glance ||
      t.is_empty_tab ||
      t.is_pip ||
      t.has_webrtc ||
      t.has_before_unload
    ) {
      continue;
    }
    if (config.protect_pinned && (t.pinned || t.is_essential)) continue;
    const url = (t.url || "").toLowerCase();
    if (
      !url ||
      url.startsWith("about:") ||
      url.startsWith("moz-extension:") ||
      url.startsWith("chrome:")
    ) {
      continue;
    }
    const idleSecs = (now - (t.last_accessed_ms || now)) / 1000;
    const threshold = t.hidden
      ? config.hidden_ws_idle_secs
      : config.active_ws_idle_secs;
    if (idleSecs >= threshold) {
      ids.push(t.id);
    }
  }
  return ids;
}

async function runTick() {
  const tabs = await browser.tabs.query({});
  const nativeMap = await getNativeMap();
  const merged = mergeTabs(tabs, nativeMap);

  if (!config.enabled) {
    if (connectHost()) {
      port.postMessage({ cmd: "stats" });
    }
    await updateBadge(tabs);
    return;
  }

  const p = connectHost();
  if (p) {
    try {
      p.postMessage({
        cmd: "evaluate",
        tabs: merged,
        config: {
          active_ws_idle_secs: Number(config.active_ws_idle_secs) || 300,
          hidden_ws_idle_secs: Number(config.hidden_ws_idle_secs) || 120,
          soft_minimize_mib: Number(config.soft_minimize_mib) || 0,
          minimize_cooldown_secs: Number(config.minimize_cooldown_secs) || 60,
          pss_ceiling_mib: Number(config.pss_ceiling_mib) || 0,
          min_avail_ram_mib: Number(config.min_avail_ram_mib) || 0,
          protect_pinned: Boolean(config.protect_pinned),
          allowlist_hosts: Array.isArray(config.allowlist_hosts)
            ? config.allowlist_hosts
            : [],
          max_pressure_discards_per_tick:
            Number(config.max_pressure_discards_per_tick) || 4,
        },
        now_ms: Date.now(),
      });
      return;
    } catch (_err) {
      port = null;
      hostConnected = false;
    }
  }

  const victims = jsFallbackEvaluate(merged);
  if (victims.length > 0) {
    await discardTabs(victims);
  }
  await updateBadge(await browser.tabs.query({}));
}

async function freezeNow(onlyHidden) {
  const tabs = await browser.tabs.query({});
  const nativeMap = await getNativeMap();
  const merged = mergeTabs(tabs, nativeMap);
  const victims = merged
    .filter((t) => {
      if (t.active || t.audible || t.discarded) return false;
      if (
        t.is_split ||
        t.is_glance ||
        t.is_empty_tab ||
        t.is_pip ||
        t.has_webrtc ||
        t.has_before_unload
      ) {
        return false;
      }
      if (config.protect_pinned && (t.pinned || t.is_essential)) return false;
      if (onlyHidden && !t.hidden) return false;
      const url = (t.url || "").toLowerCase();
      return (
        url &&
        !url.startsWith("about:") &&
        !url.startsWith("moz-extension:") &&
        !url.startsWith("chrome:")
      );
    })
    .map((t) => t.id);

  const count = await discardTabs(victims);
  if (hasEngine) {
    setTimeout(() => {
      invokeMinimizeMemory();
    }, 1000);
  } else if (connectHost()) {
    port.postMessage({ cmd: "stats" });
  }
  await updateBadge(await browser.tabs.query({}));
  return count;
}

async function loadConfig() {
  const stored = await browser.storage.local.get("config");
  if (stored && stored.config) {
    config = { ...DEFAULT_CONFIG, ...stored.config };
  }
}

browser.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return undefined;
  if (msg.type === "getState") {
    if (!lastMemory) {
      const p = connectHost();
      if (p) {
        try {
          p.postMessage({ cmd: "stats" });
        } catch (_e) {}
      }
    }
    return browser.tabs.query({}).then((tabs) => {
      const live = tabs.filter((t) => !t.discarded).length;
      const frozen = tabs.filter((t) => t.discarded).length;
      const hiddenLive = tabs.filter((t) => t.hidden && !t.discarded).length;
      return {
        config,
        hostConnected,
        hasEngine,
        memory: lastMemory,
        decision: lastDecision,
        topTabs: lastTopTabs,
        totalDiscarded,
        totalMinimized,
        counts: { total: tabs.length, live, frozen, hiddenLive },
      };
    });
  }
  if (msg.type === "updateConfig") {
    config = { ...config, ...(msg.patch || {}) };
    return browser.storage.local.set({ config }).then(() => {
      runTick();
      return { ok: true, config };
    });
  }
  if (msg.type === "compactNow") {
    return invokeMinimizeMemory().then((res) => ({ ok: Boolean(res?.ok), res }));
  }
  if (msg.type === "freezeHidden") {
    return freezeNow(true).then((count) => ({ ok: true, count }));
  }
  if (msg.type === "freezeAll") {
    return freezeNow(false).then((count) => ({ ok: true, count }));
  }
  if (msg.type === "runTick") {
    return runTick().then(() => ({ ok: true }));
  }
  return undefined;
});

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    runTick();
  }
});

browser.tabs.onActivated.addListener(() => {
  runTick();
});

loadConfig().then(() => {
  connectHost();
  browser.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  setTimeout(runTick, 5000);
});
