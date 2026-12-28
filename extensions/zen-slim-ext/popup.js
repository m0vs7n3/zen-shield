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
const statTotal = el("stat-total");
const statSleeping = el("stat-sleeping");
const statEligible = el("stat-eligible");
const freezeHiddenBtn = el("freeze-hidden");
const enabledToggle = el("enabled");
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

function friendlyError(err) {
  const code = err && typeof err.code === "string" ? err.code : "";
  switch (code) {
    case "storage_failed":
      return "Could not save settings — try again.";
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

function isEnabledState(state) {
  if (!state) return true;
  if (typeof state.enabled === "boolean") return state.enabled;
  return !(state.config && state.config.enabled === false);
}

function baseFooterText(state) {
  if (!state) return "Loading…";
  if (!isEnabledState(state)) return "Paused — manual freeze still works.";
  return "Sleeping background tabs after the idle limit.";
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
  enabledToggle.checked = cfg.enabled !== false;
  autoDiscard.checked = cfg.autoDiscardHidden !== false;
  idleMinutes.value = String(clampMinutes(cfg.idleHiddenMinutes));
  protectPinned.checked = cfg.protectPinned !== false;
  protectAudible.checked = cfg.protectAudible !== false;
  allowlist.value = Array.isArray(cfg.allowlistHosts)
    ? cfg.allowlistHosts.join("\n")
    : "";
}

function applyState(state) {
  currentState = state;
  const enabled = isEnabledState(state);
  if (enabled) {
    setModePill("Sleeping tabs", "ok");
  } else {
    setModePill("Paused", "warn");
  }

  const total = Number(state.tabs && state.tabs.total) || 0;
  const sleeping = Number(state.tabs && state.tabs.sleeping) || 0;
  const eligible = Number(state.tabs && state.tabs.eligible) || 0;
  statTotal.textContent = String(total);
  statSleeping.textContent = String(sleeping);
  statEligible.textContent = String(eligible);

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
    showBanner("Couldn't reach Zen Slim background. Retry?");
    setModePill("Paused", "warn");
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
        enabled: enabledToggle.checked,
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

async function freezeBackground() {
  if (actionBusy) return;
  actionBusy = true;
  freezeHiddenBtn.disabled = true;
  try {
    const resp = await send({ type: "action", action: "freezeHidden" });
    if (!resp.ok) {
      showToast(friendlyError(resp && resp.error), "error");
      return;
    }
    const freed = Number(resp.data && resp.data.freed) || 0;
    showToast(
      freed > 0
        ? `Slept ${freed} background tab${freed === 1 ? "" : "s"}`
        : "No background tabs to sleep"
    );
  } finally {
    actionBusy = false;
    freezeHiddenBtn.disabled = false;
    await refresh();
  }
}

enabledToggle.addEventListener("change", markDirty);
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
  freezeBackground().catch(() => {});
});

async function retryEngine() {
  hideBanner();
  if (!toastActive) footer.textContent = "Loading…";
  await refresh(true);
}

retryBtn.addEventListener("click", () => {
  retryEngine().catch(() => {});
});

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
    if (changes.config) {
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

if (typeof globalThis !== "undefined") {
  globalThis.__zenSlimPopup = {
    clampMinutes,
    normalizeHostEntry,
    parseAllowlistInput,
    applyState,
    refresh,
    getState() {
      return currentState;
    },
  };
}

refresh(false).catch(() => {
  showBanner("Couldn't reach Zen Slim background. Retry?");
  setModePill("Paused", "warn");
});
