"use strict";

const MIN_IDLE_MINUTES = 15;
const MAX_IDLE_MINUTES = 720;

let currentState = null;
let formDirty = false;
let actionBusy = false;
let refreshSeq = 0;
let toastActive = false;
let toastTimer = null;
let tabRefreshTimer = null;

const el = (id) => document.getElementById(id);

const modePill = el("mode-pill");
const modeText = el("mode-text");
const errorBanner = el("error-banner");
const errorText = el("error-text");
const retryBtn = el("retry-btn");
const statActive = el("stat-active");
const statSleeping = el("stat-sleeping");
const statEligible = el("stat-eligible");
const freezeHiddenBtn = el("freeze-hidden");
const freezeOtherBtn = el("freeze-other");
const compactRow = el("compact-row");
const compactBtn = el("compact");
const compactReason = el("compact-reason");
const powerSection = el("power-section");
const powerOffline = el("power-offline");
const powerOfflineText = el("power-offline-text");
const powerRetryBtn = el("power-retry");
const powerLive = el("power-live");
const powerPss = el("power-pss");
const powerAvail = el("power-avail");
const powerProcs = el("power-procs");
const powerGauge = el("power-gauge");
const powerGaugeFill = el("power-gauge-fill");
const powerGaugeText = el("power-gauge-text");
const autoDiscard = el("auto-discard");
const idleMinutes = el("idle-minutes");
const protectPinned = el("protect-pinned");
const protectAudible = el("protect-audible");
const allowlist = el("allowlist");
const dirtyHint = el("dirty-hint");
const saveBtn = el("save");
const footer = el("footer");

function clampMinutes(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 60;
  return Math.min(MAX_IDLE_MINUTES, Math.max(MIN_IDLE_MINUTES, Math.round(n)));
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

function parseAllowlistInput(text) {
  const hosts = [];
  const seen = new Set();
  const invalid = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const host = normalizeHostEntry(trimmed);
    if (!host) {
      invalid.push(trimmed);
      continue;
    }
    if (!seen.has(host)) {
      seen.add(host);
      hosts.push(host);
    }
  }
  return { hosts, invalid };
}

function fmtMib(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value >= 1024) return `${(value / 1024).toFixed(1)} GiB`;
  return `${Math.round(value)} MiB`;
}

function friendlyError(err) {
  const code = err && typeof err.code === "string" ? err.code : "";
  switch (code) {
    case "power_unavailable":
      return "Power engine is offline — try Retry.";
    case "compact_failed":
      return "Memory compaction failed — try again.";
    case "tabs_unavailable":
      return "Could not read open tabs — try again.";
    case "unknown_action":
    case "bad_request":
    case "bridge_error":
    default:
      return "Action failed — try again.";
  }
}

function setModePill(text, kind) {
  modeText.textContent = text;
  modePill.className = kind ? `pill ${kind}` : "pill";
}

function baseFooterText(state) {
  if (!state) return "Checking engine…";
  if (state.mode === "power") {
    return state.power && state.power.connected
      ? "Power mode — pressure-only tab sleeping."
      : "Power mode — engine offline.";
  }
  return "Basic mode — uses browser tab discard.";
}

function restoreFooter() {
  footer.className = "footer";
  footer.textContent = baseFooterText(currentState);
}

function showToast(text, kind) {
  toastActive = true;
  footer.className = `footer ${kind === "error" ? "toast-error" : "toast-ok"}`;
  footer.textContent = text;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastActive = false;
    toastTimer = null;
    restoreFooter();
  }, 3200);
}

function showBanner(message) {
  errorText.textContent = message;
  errorBanner.hidden = false;
}

function hideBanner() {
  errorBanner.hidden = true;
}

function applyConfigToForm(cfg) {
  if (!cfg || formDirty) return;
  autoDiscard.checked = cfg.autoDiscardHidden === true;
  idleMinutes.value = String(clampMinutes(cfg.idleHiddenMinutes));
  protectPinned.checked = cfg.protectPinned !== false;
  protectAudible.checked = cfg.protectAudible !== false;
  allowlist.value = Array.isArray(cfg.allowlistHosts)
    ? cfg.allowlistHosts.join("\n")
    : "";
}

function clearPowerNumbers() {
  powerPss.textContent = "—";
  powerAvail.textContent = "—";
  powerProcs.textContent = "—";
  powerGaugeFill.style.width = "0%";
  powerGaugeFill.className = "gauge-fill";
  powerGauge.setAttribute("aria-valuenow", "0");
  powerGaugeText.textContent = "—";
}

function applyState(state) {
  currentState = state;

  if (state.mode === "power") {
    const connected = Boolean(state.power && state.power.connected);
    setModePill("Memory manager active", connected ? "ok" : "warn");
  } else {
    setModePill("Basic mode", "");
  }

  const total = Number(state.tabs && state.tabs.total) || 0;
  const sleeping = Number(state.tabs && state.tabs.sleeping) || 0;
  const eligible = Number(state.tabs && state.tabs.eligible) || 0;
  statActive.textContent = String(Math.max(0, total - sleeping));
  statSleeping.textContent = String(sleeping);
  statEligible.textContent = String(eligible);

  const powerMode = state.mode === "power" && state.power && state.power.available;
  powerSection.hidden = !powerMode;
  compactRow.hidden = !powerMode;

  if (powerMode) {
    const connected = Boolean(state.power.connected);
    const memory = connected && state.power.memory ? state.power.memory : null;
    if (memory) {
      powerLive.hidden = false;
      powerOffline.hidden = true;
      compactBtn.disabled = false;
      compactReason.hidden = true;
      compactReason.textContent = "";

      powerPss.textContent = fmtMib(memory.browserPssMib);
      powerAvail.textContent = fmtMib(memory.availMib);
      powerProcs.textContent = String(memory.processes);

      const totalMib = Number(memory.totalMib) || 0;
      const availMib = Number(memory.availMib) || 0;
      const ratio = totalMib > 0 ? Math.max(0, Math.min(1, availMib / totalMib)) : 0;
      const pct = ratio * 100;
      powerGaugeFill.style.width = `${pct.toFixed(1)}%`;
      powerGaugeFill.className =
        ratio < 0.1 ? "gauge-fill danger" : ratio < 0.2 ? "gauge-fill warn" : "gauge-fill";
      powerGauge.setAttribute("aria-valuenow", String(Math.round(pct)));
      powerGaugeText.textContent = totalMib > 0
        ? `${fmtMib(availMib)} free of ${fmtMib(totalMib)}`
        : "—";
    } else {
      powerLive.hidden = true;
      powerOffline.hidden = false;
      compactBtn.disabled = true;
      compactReason.hidden = false;
      compactReason.textContent = "Engine offline";
      const detail = state.power.error ? ` — ${state.power.error}` : "";
      powerOfflineText.textContent = `Engine offline${detail}`;
      clearPowerNumbers();
      powerGaugeText.textContent = "Engine offline";
    }
  } else {
    clearPowerNumbers();
    compactReason.hidden = true;
    compactReason.textContent = "";
  }

  applyConfigToForm(state.config);
}

async function send(message) {
  try {
    const resp = await browser.runtime.sendMessage(message);
    if (!resp || typeof resp !== "object") {
      return {
        ok: false,
        error: { code: "bridge_error", message: "No response" },
      };
    }
    return resp;
  } catch (_e) {
    return {
      ok: false,
      error: { code: "bridge_error", message: "Background unavailable" },
    };
  }
}

async function refresh(useRetry) {
  const seq = ++refreshSeq;
  const resp = await send({ type: useRetry ? "retry" : "getState" });
  if (seq !== refreshSeq) return;
  if (!resp.ok || !resp.data) {
    showBanner("Couldn't reach zen-slim background. Retry?");
    setModePill("Engine offline", "warn");
    if (!toastActive) {
      footer.className = "footer";
      footer.textContent = "Background unavailable — Retry.";
    }
    return;
  }
  hideBanner();
  applyState(resp.data);
  if (!toastActive) restoreFooter();
}

function markDirty() {
  if (!formDirty) {
    formDirty = true;
    dirtyHint.hidden = false;
  }
}

async function saveSettings() {
  const parsed = parseAllowlistInput(allowlist.value);
  if (parsed.invalid.length > 0) {
    showToast("Invalid host — use names like example.com", "error");
    return;
  }
  const minutes = clampMinutes(idleMinutes.value);
  idleMinutes.value = String(minutes);
  saveBtn.disabled = true;
  try {
    const resp = await send({
      type: "updateConfig",
      patch: {
        autoDiscardHidden: autoDiscard.checked,
        idleHiddenMinutes: minutes,
        protectPinned: protectPinned.checked,
        protectAudible: protectAudible.checked,
        allowlistHosts: parsed.hosts,
      },
    });
    if (!resp.ok || !resp.data) {
      showToast(friendlyError(resp && resp.error), "error");
      return;
    }
    formDirty = false;
    dirtyHint.hidden = true;
    applyConfigToForm(resp.data.config);
    showToast("Settings saved");
    await refresh();
  } finally {
    saveBtn.disabled = false;
  }
}

async function runAction(action, label) {
  if (actionBusy) return;
  actionBusy = true;
  freezeHiddenBtn.disabled = true;
  freezeOtherBtn.disabled = true;
  compactBtn.disabled = true;
  try {
    const resp = await send({ type: "action", action });
    if (!resp.ok) {
      showToast(friendlyError(resp && resp.error), "error");
      return;
    }
    const freed = Number(resp.data && resp.data.freed) || 0;
    if (action === "freezeHidden") {
      showToast(
        freed > 0
          ? `Slept ${freed} hidden tab${freed === 1 ? "" : "s"}`
          : "No hidden tabs to sleep"
      );
    } else if (action === "freezeOther") {
      showToast(
        freed > 0
          ? `Slept ${freed} other tab${freed === 1 ? "" : "s"}`
          : "No other tabs to sleep"
      );
    } else {
      showToast(freed > 0 ? `Compacted memory — ${freed} MiB freed` : "Compacted memory");
    }
  } finally {
    actionBusy = false;
    freezeHiddenBtn.disabled = false;
    freezeOtherBtn.disabled = false;
    await refresh();
  }
  void label;
}

autoDiscard.addEventListener("change", markDirty);
protectPinned.addEventListener("change", markDirty);
protectAudible.addEventListener("change", markDirty);
allowlist.addEventListener("input", markDirty);
idleMinutes.addEventListener("input", markDirty);
idleMinutes.addEventListener("change", () => {
  idleMinutes.value = String(clampMinutes(idleMinutes.value));
  markDirty();
});

saveBtn.addEventListener("click", () => {
  saveSettings().catch(() => {
    showToast("Action failed — try again.", "error");
    saveBtn.disabled = false;
  });
});

freezeHiddenBtn.addEventListener("click", () => {
  runAction("freezeHidden", "Freeze hidden tabs").catch(() => {});
});

freezeOtherBtn.addEventListener("click", () => {
  runAction("freezeOther", "Freeze other tabs").catch(() => {});
});

compactBtn.addEventListener("click", () => {
  runAction("compact", "Compact memory").catch(() => {});
});

async function retryEngine() {
  hideBanner();
  setModePill("Checking engine…", "");
  if (!toastActive) footer.textContent = "Checking engine…";
  await refresh(true);
}

retryBtn.addEventListener("click", () => {
  retryEngine().catch(() => {});
});

if (powerRetryBtn) {
  powerRetryBtn.addEventListener("click", () => {
    retryEngine().catch(() => {});
  });
}

function scheduleRefresh() {
  if (tabRefreshTimer) return;
  tabRefreshTimer = setTimeout(() => {
    tabRefreshTimer = null;
    refresh().catch(() => {});
  }, 200);
}

if (browser.storage && browser.storage.onChanged && browser.storage.onChanged.addListener) {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes) return;
    if (changes.config || changes.powerConfig) {
      scheduleRefresh();
    }
  });
}

if (browser.tabs) {
  if (browser.tabs.onActivated && browser.tabs.onActivated.addListener) {
    browser.tabs.onActivated.addListener(scheduleRefresh);
  }
  if (browser.tabs.onRemoved && browser.tabs.onRemoved.addListener) {
    browser.tabs.onRemoved.addListener(scheduleRefresh);
  }
  if (browser.tabs.onCreated && browser.tabs.onCreated.addListener) {
    browser.tabs.onCreated.addListener(scheduleRefresh);
  }
  if (browser.tabs.onUpdated && browser.tabs.onUpdated.addListener) {
    browser.tabs.onUpdated.addListener(scheduleRefresh);
  }
}

refresh(false).catch(() => {
  showBanner("Couldn't reach zen-slim background. Retry?");
  setModePill("Engine offline", "warn");
});
