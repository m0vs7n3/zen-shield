import test, { describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  SHIELD_EXT,
  readText,
  createHarness,
  FakeClock,
} from "./harness.mjs";

const POPUP_HTML = path.join(SHIELD_EXT, "popup.html");
const POPUP_JS = path.join(SHIELD_EXT, "popup.js");
const POPUP_CSS = path.join(SHIELD_EXT, "popup.css");

const DEFAULT_CONFIG = {
  schema: 3,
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

const BOOLEAN_KEYS = [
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

const SETTINGS_CONFIG_KEYS = [...BOOLEAN_KEYS, "tracking_threshold", "dns_timeout_ms"];
const ALL_CONFIG_KEYS = [...SETTINGS_CONFIG_KEYS, "allowlist_hosts", "burn_on_close_hosts"];

// Toggle order puts children before their parent/master so the controls remain
// enabled while being individually exercised.
const WIRING_TOGGLE_ORDER = [
  "url_strip_params",
  "url_unwrap_redirects",
  "url_cleaner_enabled",
  "heuristic_learn_cookies",
  "heuristic_learn_query_ids",
  "heuristic_learn_etags",
  "heuristic_learn_cname",
  "heuristic_enabled",
  "strict_block_learned",
  "cookie_protection_enabled",
  "lan_block_private_ips",
  "lan_block_dns_rebinding",
  "lan_block_cname_cloaking",
  "lan_guard_enabled",
  "gpc_enabled",
  "referer_trim_enabled",
  "enabled",
];

function makeState(over = {}) {
  return {
    ready: true,
    error: null,
    revision: 0,
    host: "example.com",
    isHttp: true,
    paused: false,
    burnOnClose: false,
    stats: { blocked: 3, cookieblocked: 1, urlsCleaned: 2, learnedTrackers: 4 },
    domains: [
      {
        domain: "tracker.test",
        state: "auto",
        effectiveState: "allow",
        seenSites: 2,
        signals: {
          cookie_entropy: false,
          set_cookie_entropy: false,
          etag_reid: false,
          query_id_entropy: false,
          cname_cloaked: false,
        },
      },
    ],
    diagnostics: {
      engine: "zen-shield-wasm",
      wasmReady: true,
      schema: 3,
      learnedDomains: 4,
      statsSince: "session",
      lastError: null,
    },
    ...over,
    config: { ...DEFAULT_CONFIG, ...(over.config || {}) },
  };
}

async function withPopup({ handler, state, clock, tabs, initialState } = {}) {
  const current =
    initialState !== undefined ? initialState : state !== undefined ? state : makeState();
  const messages = [];
  const harnessOpts = {
    runtimeMessageHandler: async (msg) => {
      messages.push(msg);
      if (handler) {
        const custom = await handler(msg, current);
        if (custom !== undefined) return custom;
      }
      if (msg.type === "getState") return { ok: true, data: current };
      if (msg.type === "retry") return { ok: true, data: current };
      if (msg.type === "updateConfig") {
        current.config = { ...current.config, ...(msg.patch || {}) };
        current.revision = (Number.isInteger(current.revision) ? current.revision : 0) + 1;
        return {
          ok: true,
          data: { config: current.config, revision: current.revision, stats: current.stats },
        };
      }
      if (msg.type === "resetConfig") {
        current.config = {
          ...DEFAULT_CONFIG,
          allowlist_hosts: [],
          burn_on_close_hosts: [],
        };
        current.revision = (Number.isInteger(current.revision) ? current.revision : 0) + 1;
        return { ok: true, data: { config: current.config, revision: current.revision } };
      }
      if (msg.type === "setDomainOverride") {
        current.domains = current.domains.map((d) =>
          d.domain === msg.domain ? { ...d, state: msg.state } : d
        );
        return { ok: true, data: { domains: current.domains, stats: current.stats } };
      }
      if (msg.type === "resetStats") {
        current.stats = { blocked: 0, cookieblocked: 0, urlsCleaned: 0, learnedTrackers: 0 };
        return { ok: true, data: { stats: current.stats, revision: current.revision } };
      }
      if (msg.type === "clearLearned") {
        return { ok: true, data: { stats: current.stats, revision: current.revision } };
      }
      if (msg.type === "exportSettings") {
        const backup = {
          schema: 1,
          config: current.config,
          exportedAt: "2026-01-01T00:00:00.000Z",
        };
        return { ok: true, data: { backup, json: JSON.stringify(backup, null, 2) } };
      }
      if (msg.type === "importSettings") {
        return { ok: true, data: { config: current.config, revision: current.revision } };
      }
      if (msg.type === "site") {
        if (msg.action === "pause") current.paused = true;
        if (msg.action === "resume") current.paused = false;
        return { ok: true, data: { ok: true } };
      }
      return { ok: true, data: {} };
    },
  };
  if (clock) harnessOpts.clock = clock;
  if (tabs) harnessOpts.tabs = tabs;
  const h = createHarness(harnessOpts);
  await h.loadPopup(SHIELD_EXT);
  return { h, messages, state: current };
}

function control(h, key) {
  return (
    h.$("toggle-" + key) ||
    h.$("select-" + key) ||
    h.$("input-" + key) ||
    h.document.querySelector(`[data-config-key="${key}"]`)
  );
}

describe("zen-shield popup: state rendering and lifecycle", () => {
  test("renders ready state with protected pill, host, stats and Overview tab", async () => {
    const { h } = await withPopup();
    assert.equal(h.errors.length, 0, `popup errors: ${h.errors.map(String).join("; ")}`);
    assert.match(h.visibleText(h.$("status-text") || h.document.body), /Protected/);
    assert.equal(h.$("site-host").textContent, "example.com");
    assert.equal(h.$("stat-blocked").textContent, "3");
    assert.equal(h.$("stat-cookieblocked").textContent, "1");
    assert.equal(h.$("stat-urls").textContent, "2");
    assert.equal(h.$("stat-learned").textContent, "4");
    assert.equal(h.$("loading-card").hidden, true);
    assert.equal(h.$("error-banner").hidden, true);
    assert.equal(h.$("content").hidden, false);
    assert.equal(h.$("panel-overview").hidden, false, "Overview shown by default");
    assert.equal(h.$("panel-settings").hidden, true, "Settings hidden by default");
    assert.equal(h.$("tab-overview").getAttribute("aria-selected"), "true");
    assert.equal(h.$("tab-settings").getAttribute("aria-selected"), "false");
    const pause = h.buttonByText(/Pause on this site/i);
    assert.ok(pause, "pause control present");
    assert.equal(pause.disabled, false);
    assert.ok(!/0 content scripts|script(s)? active/i.test(h.visibleText()), "no script-count copy");
  });

  test("renders Starting state while waiting for state response", async () => {
    let resolveState;
    const { h } = await withPopup({
      handler: (msg) => {
        if (msg.type === "getState") {
          return new Promise((resolve) => {
            resolveState = () => resolve({ ok: true, data: makeState() });
          });
        }
        return undefined;
      },
    });
    await h.flush();
    assert.match(h.visibleText(), /Starting…?|Starting\.\.\./);
    assert.equal(h.$("loading-card").hidden, false, "loading card visible");
    assert.equal(h.$("content").hidden, true, "content hidden while loading");
    assert.ok(resolveState, "getState is pending");
    resolveState();
    await h.flush();
    assert.match(h.$("status-text").textContent, /Protected/);
    assert.equal(h.$("loading-card").hidden, true);
  });

  test("renders Protection unavailable + Retry on error, Retry re-fetches state", async () => {
    let ready = false;
    const { h, messages } = await withPopup({
      state: makeState({ ready: false, error: "init_failed" }),
      handler: (msg) => {
        if (msg.type === "getState") {
          if (!ready) return { ok: true, data: makeState({ ready: false, error: "init_failed" }) };
          return { ok: true, data: makeState({ ready: true }) };
        }
        if (msg.type === "retry") {
          ready = true;
          return { ok: true, data: makeState({ ready: true }) };
        }
        return undefined;
      },
    });
    assert.match(h.$("status-text").textContent, /Protection unavailable/);
    assert.equal(h.$("error-banner").hidden, false, "error banner visible");
    const retry = h.buttonByText(/^Retry$/i);
    assert.ok(retry, "Retry button present");
    h.click(retry);
    await h.flush();
    await h.flush();
    assert.ok(messages.some((m) => m.type === "retry"), "retry message sent");
    assert.match(h.$("status-text").textContent, /Protected/);
    assert.equal(h.$("error-banner").hidden, true);
    assert.equal(h.errors.length, 0);
  });

  test("shows error state for failed retry without throwing", async () => {
    const { h } = await withPopup({
      state: makeState({ ready: false, error: "init_failed" }),
      handler: (msg) => {
        if (msg.type === "getState") return { ok: true, data: makeState({ ready: false, error: "init_failed" }) };
        if (msg.type === "retry") return { ok: false, error: { code: "init_failed", message: "still broken" } };
        return undefined;
      },
    });
    h.click(h.buttonByText(/^Retry$/i));
    await h.flush();
    assert.match(h.$("status-text").textContent, /Protection unavailable/);
    assert.equal(h.$("error-banner").hidden, false);
    assert.equal(h.errors.length, 0);
  });

  test("renders Internal page state with site controls disabled", async () => {
    const { h } = await withPopup({ state: makeState({ host: "", isHttp: false, paused: false }) });
    assert.match(h.$("site-host").textContent, /Internal page/);
    const pause = h.buttonByText(/Pause on this site/i);
    assert.ok(pause);
    assert.equal(pause.disabled, true);
    const wipe = h.buttonByText(/Clear site data/i);
    assert.ok(wipe);
    assert.equal(wipe.disabled, true);
  });
});

describe("zen-shield popup: Overview/Settings tabs", () => {
  test("tab switching toggles panels, aria-selected and remembers active tab on refresh", async () => {
    const { h } = await withPopup();
    assert.equal(h.$("panel-overview").hidden, false);
    assert.equal(h.$("panel-settings").hidden, true);
    assert.equal(h.$("tab-overview").getAttribute("aria-selected"), "true");
    assert.equal(h.$("tab-settings").getAttribute("aria-selected"), "false");

    h.click(h.$("tab-settings"));
    await h.flush();
    assert.equal(h.$("panel-overview").hidden, true, "overview hidden on settings tab");
    assert.equal(h.$("panel-settings").hidden, false, "settings visible");
    assert.equal(h.$("tab-settings").getAttribute("aria-selected"), "true");
    assert.equal(h.$("tab-overview").getAttribute("aria-selected"), "false");
    assert.equal(h.$("tab-settings").getAttribute("tabindex"), "0");
    assert.equal(h.$("tab-overview").getAttribute("tabindex"), "-1");

    // Refresh while Settings is open must keep Settings active.
    await h.fireStorageChanged({ config: { ...DEFAULT_CONFIG, gpc_enabled: false } });
    h.clock.tick(200);
    await h.flush();
    assert.equal(h.$("panel-settings").hidden, false, "settings stays active after refresh");
    assert.equal(h.$("panel-overview").hidden, true);

    h.click(h.$("tab-overview"));
    await h.flush();
    assert.equal(h.$("panel-overview").hidden, false);
    assert.equal(h.$("panel-settings").hidden, true);
    assert.equal(h.$("tab-overview").getAttribute("aria-selected"), "true");
  });

  test("settings panel exposes every contract config key control", async () => {
    const { h } = await withPopup();
    const keys = [...h.document.querySelectorAll("[data-config-key]")].map((el) =>
      el.getAttribute("data-config-key")
    );
    assert.equal(new Set(keys).size, keys.length, "no duplicate config control keys");
    assert.deepEqual([...keys].sort(), [...SETTINGS_CONFIG_KEYS].sort(), "all settings keys have controls");
    for (const key of BOOLEAN_KEYS) {
      const el = control(h, key);
      assert.ok(el, `control exists for ${key}`);
      assert.equal(el.localName, "input");
      assert.equal(el.type, "checkbox");
    }
    const threshold = control(h, "tracking_threshold");
    assert.equal(threshold.localName, "select");
    assert.deepEqual(
      threshold.querySelectorAll("option").map((o) => o.value),
      ["2", "3", "4", "5"]
    );
    const dns = control(h, "dns_timeout_ms");
    assert.equal(dns.localName, "input");
    assert.equal(dns.type, "number");
    assert.equal(dns.getAttribute("min"), "10");
    assert.equal(dns.getAttribute("max"), "250");
  });
});

describe("zen-shield popup: settings wiring and dependencies", () => {
  test("every boolean toggle sends updateConfig with its patch key", async () => {
    const { h, messages } = await withPopup();
    for (const key of WIRING_TOGGLE_ORDER) {
      const input = control(h, key);
      assert.ok(input, `toggle exists for ${key}`);
      assert.equal(input.disabled, false, `${key} enabled before toggle`);
      const before = input.checked;
      h.setChecked(input, !before);
      await h.flush();
      await h.flush();
      const call = messages.filter((m) => m.type === "updateConfig").at(-1);
      assert.ok(call, `updateConfig sent for ${key}`);
      assert.equal(call.patch[key], !before, `patch carries ${key}`);
      assert.equal(Object.keys(call.patch).length, 1, `single-key patch for ${key}`);
    }
    assert.equal(h.errors.length, 0, `popup errors: ${h.errors.map(String).join("; ")}`);
  });

  test("tracking threshold select and dns timeout number send clamped updateConfig patches", async () => {
    const { h, messages } = await withPopup();
    const threshold = control(h, "tracking_threshold");
    threshold.value = "5";
    h.fire(threshold, "change");
    await h.flush();
    await h.flush();
    let call = messages.filter((m) => m.type === "updateConfig").at(-1);
    assert.deepEqual(call.patch, { tracking_threshold: 5 });

    threshold.value = "2";
    h.fire(threshold, "change");
    await h.flush();
    await h.flush();
    call = messages.filter((m) => m.type === "updateConfig").at(-1);
    assert.deepEqual(call.patch, { tracking_threshold: 2 });

    const dns = control(h, "dns_timeout_ms");
    dns.value = "50";
    h.fire(dns, "change");
    await h.flush();
    await h.flush();
    call = messages.filter((m) => m.type === "updateConfig").at(-1);
    assert.deepEqual(call.patch, { dns_timeout_ms: 50 });

    // Invalid values are rejected with friendly toast and no updateConfig.
    const countBefore = messages.filter((m) => m.type === "updateConfig").length;
    dns.value = "5";
    h.fire(dns, "change");
    await h.flush();
    assert.equal(messages.filter((m) => m.type === "updateConfig").length, countBefore);
    assert.match(h.$("footer-status").textContent, /10.*250|whole number/i);
    threshold.value = "9";
    h.fire(threshold, "change");
    await h.flush();
    assert.equal(messages.filter((m) => m.type === "updateConfig").length, countBefore);
    assert.match(h.$("footer-status").textContent, /2 and 5|2.*5/i);
  });

  test("master off disables every other control with visible reason and keeps values", async () => {
    const { h } = await withPopup();
    const enabled = control(h, "enabled");
    h.setChecked(enabled, false);
    await h.flush();
    await h.flush();
    assert.equal(control(h, "enabled").disabled, false, "master toggle remains usable");
    for (const key of SETTINGS_CONFIG_KEYS.filter((k) => k !== "enabled")) {
      const c = control(h, key);
      assert.equal(c.disabled, true, `${key} disabled when master off`);
      assert.equal(c.getAttribute("aria-disabled"), "true");
      assert.ok(c.title && /Turn on Protection enabled/i.test(c.title), `${key} has reason title`);
    }
    assert.equal(h.$("note-protection").hidden, false);
    assert.match(h.$("note-protection").textContent, /Protection is off/i);
    // Values preserved: toggles remain checked as configured.
    assert.equal(control(h, "gpc_enabled").checked, true);

    // Re-enable restores controls.
    h.setChecked(control(h, "enabled"), true);
    await h.flush();
    await h.flush();
    for (const key of SETTINGS_CONFIG_KEYS.filter((k) => k !== "enabled")) {
      assert.equal(control(h, key).disabled, false, `${key} re-enabled`);
    }
    assert.equal(h.$("note-protection").hidden, true);
  });

  test("sub-options disabled only when their parent module is off", async () => {
    const { h } = await withPopup();
    const cases = [
      {
        parent: "url_cleaner_enabled",
        children: ["url_strip_params", "url_unwrap_redirects"],
        note: "note-url",
        others: ["heuristic_learn_cookies", "lan_block_private_ips", "gpc_enabled"],
      },
      {
        parent: "heuristic_enabled",
        children: [
          "heuristic_learn_cookies",
          "heuristic_learn_query_ids",
          "heuristic_learn_etags",
          "heuristic_learn_cname",
          "tracking_threshold",
        ],
        note: "note-tracker",
        others: ["url_strip_params", "lan_block_private_ips", "strict_block_learned"],
      },
      {
        parent: "lan_guard_enabled",
        children: [
          "lan_block_private_ips",
          "lan_block_dns_rebinding",
          "lan_block_cname_cloaking",
          "dns_timeout_ms",
        ],
        note: "note-lan",
        others: ["url_strip_params", "heuristic_learn_cookies", "gpc_enabled"],
      },
    ];
    for (const c of cases) {
      h.setChecked(control(h, c.parent), false);
      await h.flush();
      await h.flush();
      for (const key of c.children) {
        const el = control(h, key);
        assert.equal(el.disabled, true, `${key} disabled when ${c.parent} off`);
        assert.equal(el.getAttribute("aria-disabled"), "true");
        assert.ok(el.title && /Turn on /i.test(el.title), `${key} title explains reason`);
      }
      assert.equal(h.$("note-protection").hidden, true);
      assert.equal(h.$("note-" + c.note.replace("note-", "")).hidden, false, `${c.note} visible`);
      assert.match(h.$("note-" + c.note.replace("note-", "")).textContent, /Turn on /i);
      for (const key of c.others) {
        assert.equal(control(h, key).disabled, false, `${key} unaffected by ${c.parent}`);
      }
      h.setChecked(control(h, c.parent), true);
      await h.flush();
      await h.flush();
      for (const key of c.children) {
        assert.equal(control(h, key).disabled, false, `${key} re-enabled with ${c.parent}`);
      }
      assert.equal(h.$("note-" + c.note.replace("note-", "")).hidden, true);
    }
  });

  test("reset all settings requires inline confirm, cancel is safe, confirm sends resetConfig and updates UI", async () => {
    const state = makeState({
      config: {
        enabled: false,
        gpc_enabled: false,
        url_strip_params: false,
        tracking_threshold: 5,
        dns_timeout_ms: 80,
        allowlist_hosts: ["paused.test"],
        burn_on_close_hosts: ["burn.test"],
      },
    });
    const { h, messages } = await withPopup({ state });
    h.click(h.$("tab-settings"));
    await h.flush();
    h.click(h.$("reset-config-btn"));
    await h.flush();
    assert.equal(h.$("reset-confirm").hidden, false, "reset confirm shown");
    assert.match(h.$("reset-confirm-text").textContent, /clear|paused|burn/i);
    assert.equal(messages.filter((m) => m.type === "resetConfig").length, 0, "not sent before confirm");

    h.click(h.$("reset-cancel-btn"));
    await h.flush();
    assert.equal(h.$("reset-confirm").hidden, true, "cancel hides confirm");
    assert.equal(messages.filter((m) => m.type === "resetConfig").length, 0, "cancel sends nothing");
    assert.equal(control(h, "gpc_enabled").checked, false, "values untouched after cancel");

    h.click(h.$("reset-config-btn"));
    await h.flush();
    h.click(h.$("reset-confirm-btn"));
    await h.flush();
    await h.flush();
    assert.ok(messages.some((m) => m.type === "resetConfig"), "resetConfig sent after confirm");
    assert.equal(h.$("reset-confirm").hidden, true);
    assert.equal(control(h, "enabled").checked, true, "UI updated to defaults");
    assert.equal(control(h, "gpc_enabled").checked, true);
    assert.equal(control(h, "url_strip_params").checked, true);
    assert.equal(control(h, "tracking_threshold").value, "3");
    assert.equal(control(h, "dns_timeout_ms").value, "25");
    assert.match(h.$("footer-status").textContent, /Settings reset to defaults/i);
    assert.equal(h.errors.length, 0);
  });
});

describe("zen-shield popup: site actions and domains", () => {
  test("pause/resume button text and site messages toggle", async () => {
    const { h, messages } = await withPopup();
    let pause = h.buttonByText(/Pause on this site/i);
    assert.ok(pause);
    h.click(pause);
    await h.flush();
    await h.flush();
    assert.ok(
      messages.some((m) => m.type === "site" && m.host === "example.com" && m.action === "pause"),
      "pause message sent"
    );
    const resume = h.buttonByText(/Resume on this site/i);
    assert.ok(resume, "button switches to Resume on this site");
    assert.equal(h.$("pause-btn").textContent, "Resume on this site");
    h.click(resume);
    await h.flush();
    await h.flush();
    assert.ok(
      messages.some((m) => m.type === "site" && m.host === "example.com" && m.action === "resume"),
      "resume message sent"
    );
    pause = h.buttonByText(/Pause on this site/i);
    assert.ok(pause);
    assert.equal(h.errors.length, 0);
  });

  test("burn on close toggle sends updateConfig burn list patch", async () => {
    const { h, messages } = await withPopup();
    const burn = h.$("burn-toggle");
    assert.ok(burn);
    h.setChecked(burn, true);
    await h.flush();
    await h.flush();
    const call = messages.filter((m) => m.type === "updateConfig").at(-1);
    assert.ok(call);
    assert.deepEqual(call.patch, { burn_on_close_hosts: ["example.com"] });
  });

  test("wipe requires explicit confirm and shows friendly failure on error envelope", async () => {
    let wipeCalls = 0;
    const { h, messages } = await withPopup({
      handler: (msg) => {
        if (msg.type === "site" && msg.action === "wipe") {
          wipeCalls++;
          return { ok: false, error: { code: "wipe_failed", message: "browsingData failed" } };
        }
        return undefined;
      },
    });
    h.click(h.buttonByText(/^Clear site data$/i));
    await h.flush();
    assert.equal(wipeCalls, 0, "wipe requires confirmation");
    assert.ok(!messages.some((m) => m.type === "site" && m.action === "wipe"));
    assert.match(h.visibleText(), /Clear cookies and local storage for example\.com\?/i);
    assert.match(h.visibleText(), /signed out/i);
    h.click(h.buttonByText(/^Clear cookies & storage$/i) || h.$("wipe-confirm-btn"));
    await h.flush();
    await h.flush();
    assert.equal(wipeCalls, 1);
    assert.ok(messages.some((m) => m.type === "site" && m.host === "example.com" && m.action === "wipe"));
    const footerText = h.$("footer-status").textContent;
    assert.match(footerText, /couldn't clear site data|try again/i);
    assert.doesNotMatch(footerText, /^Cleared site data/i);
    assert.equal(h.errors.length, 0);
  });

  test("wipe cancel is safe and confirm success shows success toast", async () => {
    const { h, messages } = await withPopup();
    h.click(h.buttonByText(/^Clear site data$/i));
    await h.flush();
    h.click(h.buttonByText(/^Cancel$/i));
    await h.flush();
    assert.ok(!messages.some((m) => m.type === "site" && m.action === "wipe"));
    assert.equal(h.$("wipe-confirm").hidden, true);
    h.click(h.buttonByText(/^Clear site data$/i));
    await h.flush();
    h.click(h.buttonByText(/^Clear data$/i) || h.$("wipe-confirm-btn"));
    await h.flush();
    await h.flush();
    assert.equal(messages.filter((m) => m.type === "site" && m.action === "wipe").length, 1);
    assert.match(h.$("footer-status").textContent, /Cleared site data/i);
    assert.equal(h.errors.length, 0);
  });

  test("domain override segmented controls send setDomainOverride with text labels", async () => {
    const { h, messages } = await withPopup();
    const item = [...h.document.querySelectorAll("li")].find((li) => li.textContent.includes("tracker.test"));
    assert.ok(item, "domain row rendered");
    const buttons = item.querySelectorAll("button");
    const labels = buttons.map((b) => b.textContent.trim()).sort();
    assert.deepEqual(labels, ["Allow", "Auto", "Block", "Block cookies"]);
    assert.ok(!buttons.some((b) => /^[ACB]$/.test(b.textContent.trim())), "no legacy A/C/B labels");
    for (const [label, state] of [
      ["Block cookies", "cookieblock"],
      ["Block", "block"],
      ["Auto", "auto"],
      ["Allow", "allow"],
    ]) {
      const btn = item.querySelectorAll("button").find((b) => b.textContent.trim() === label);
      assert.ok(btn, `button ${label}`);
      h.click(btn);
      await h.flush();
      await h.flush();
      const call = messages.filter((m) => m.type === "setDomainOverride").at(-1);
      assert.ok(call, `setDomainOverride for ${state}`);
      assert.equal(call.domain, "tracker.test");
      assert.equal(call.state, state);
    }
    assert.equal(h.errors.length, 0);
  });

  test("Clear cache header action sends site clearCache and toasts", async () => {
    const { h, messages } = await withPopup();
    const btn = h.$("clear-cache-btn");
    assert.ok(btn, "clear cache button exists");
    assert.match(btn.getAttribute("aria-label") || "", /Clear cache/i);
    h.click(btn);
    await h.flush();
    await h.flush();
    assert.ok(
      messages.some((m) => m.type === "site" && (m.host === "example.com" || m.host === "") && m.action === "clearCache"),
      "clearCache message sent"
    );
    assert.match(h.$("footer-status").textContent, /cache cleared/i);
  });
});

describe("zen-shield popup: timers, focus and static checks", () => {
  test("no polling timers; only toast timers are scheduled", async () => {
    const clock = new FakeClock();
    const { h, messages } = await withPopup({ clock });
    await h.flush();
    const initialCalls = messages.filter((m) => m.type === "getState").length;
    assert.equal(clock.created.filter((t) => t.type === "interval").length, 0, "no setInterval");
    clock.tick(60000);
    await h.flush();
    assert.equal(
      messages.filter((m) => m.type === "getState").length,
      initialCalls,
      "no periodic polling refreshes"
    );
    h.click(h.$("clear-cache-btn"));
    await h.flush();
    const footer = h.$("footer-status");
    assert.match(footer.textContent, /cache cleared/i);
    clock.tick(5000);
    await h.flush();
    assert.doesNotMatch(footer.textContent, /cache cleared/i);
    assert.match(footer.textContent, /Changes save automatically/i);
    const repeatCalls = messages.length;
    clock.tick(60000);
    await h.flush();
    assert.equal(messages.length, repeatCalls, "nothing periodic after toast");
  });

  test("background refresh does not steal focus from an active control", async () => {
    let stateObj = makeState();
    const { h } = await withPopup({
      initialState: stateObj,
      handler: (msg) => {
        if (msg.type === "getState") return { ok: true, data: stateObj };
        return undefined;
      },
    });
    const toggle = control(h, "gpc_enabled");
    assert.ok(toggle);
    toggle.focus();
    assert.equal(h.document.activeElement, toggle);
    stateObj = makeState({ domains: [{ domain: "newly-seen.test", state: "block", seenSites: 1 }] });
    await h.fireStorageChanged({ config: { ...stateObj.config } });
    h.clock.tick(200);
    await h.flush();
    assert.equal(h.document.activeElement, toggle, "focus not stolen by refresh");
    toggle.blur();
    h.clock.tick(10);
    await h.flush();
    assert.ok(
      [...h.document.querySelectorAll("li")].some((li) => li.textContent.includes("newly-seen.test")),
      "deferred render applied after focus leaves"
    );
    assert.equal(h.errors.length, 0);
  });

  test("popup.html has no inline script or inline event handlers", () => {
    const html = readText(POPUP_HTML);
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptTags.length >= 1, "popup references external script");
    for (const m of scriptTags) {
      assert.match(m[1], /\bsrc\s*=\s*["'][^"']+["']/i, "script tag must use external src");
      assert.equal(m[2].trim(), "", "script tag must have no inline body");
    }
    assert.ok(!/\son[a-z]+\s*=/i.test(html), "no inline event handler attributes");
  });

  test("all literal popup.js element id references resolve to popup.html ids", () => {
    const html = readText(POPUP_HTML);
    const js = readText(POPUP_JS);
    const ids = [...html.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]);
    const dupes = ids.filter((id, idx) => ids.indexOf(id) !== idx);
    assert.deepEqual([...new Set(dupes)], [], "duplicate HTML ids found");
    const idSet = new Set(ids);
    const refs = new Set();
    for (const m of js.matchAll(/getElementById\(\s*["']([^"']+)["']/g)) refs.add(m[1]);
    for (const m of js.matchAll(/\$\(\s*["']([^"']+)["']\s*\)/g)) refs.add(m[1]);
    for (const m of js.matchAll(/querySelector(?:All)?\(\s*["']#([A-Za-z0-9_-]+)/g)) refs.add(m[1]);
    for (const ref of refs) assert.ok(idSet.has(ref), `popup.js references missing element id: ${ref}`);
    for (const [, tag, attrs] of [...html.matchAll(/<(button|input|select|textarea)\b([^>]*)>/gi)]) {
      assert.match(attrs, /\bid\s*=/i, `<${tag}> control missing id: ${attrs.trim()}`);
    }
    // ARIA/label references must resolve.
    for (const m of html.matchAll(/\b(?:for|aria-labelledby|aria-describedby|aria-controls)\s*=\s*["']([^"']+)["']/gi)) {
      for (const token of m[1].split(/\s+/).filter(Boolean)) {
        assert.ok(idSet.has(token), `reference to missing id: ${token}`);
      }
    }
  });

  test("every button/control is wired and every config key has a control mapping (no dead controls)", () => {
    const html = readText(POPUP_HTML);
    const js = readText(POPUP_JS);
    const buttons = [...html.matchAll(/<button\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(buttons.length >= 10, "expected interactive buttons");
    for (const id of buttons) {
      assert.ok(js.includes(`"${id}"`), `button #${id} is referenced/wired in popup.js`);
    }
    const htmlKeys = [...html.matchAll(/data-config-key="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(htmlKeys)].sort(), [...SETTINGS_CONFIG_KEYS].sort(), "HTML keys cover settings");
    const defs = js.match(/const CONTROL_DEFS = \[([\s\S]*?)\n  \];/);
    assert.ok(defs, "CONTROL_DEFS present");
    const defKeys = [...defs[1].matchAll(/key:\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual([...defKeys].sort(), [...SETTINGS_CONFIG_KEYS].sort(), "CONTROL_DEFS covers all settings");
    for (const key of ALL_CONFIG_KEYS) {
      assert.match(js, new RegExp(`\\b${key}\\b`), `popup.js maps config key ${key}`);
    }
    // List keys are wired via site actions/controls.
    assert.ok(html.includes('id="pause-btn"') && js.includes("allowlist_hosts"), "allowlist controlled by pause action");
    assert.ok(html.includes('id="burn-toggle"') && js.includes("burn_on_close_hosts"), "burn list controlled by site toggle");
    assert.match(js, /toggle-["']|"toggle-"\s*\+/, "toggle id mapping present");
    assert.match(js, /select-["']|"select-"\s*\+/, "select id mapping present");
    assert.match(js, /input-["']|"input-"\s*\+/, "number input id mapping present");
    const inputs = [...html.matchAll(/<(input|select|textarea)\b([^>]*)>/gi)];
    for (const [, tag, attrs] of inputs) {
      assert.match(attrs, /\bid\s*=/i, `<${tag}> missing id`);
      if (tag.toLowerCase() === "select" || /type="number"/.test(attrs)) {
        assert.match(attrs, /data-config-key="/, `numeric/select control wired via data-config-key`);
      } else if (/type="checkbox"/.test(attrs)) {
        assert.ok(
          /data-config-key="/.test(attrs) || /id="burn-toggle"/.test(attrs),
          `checkbox wired: ${attrs.trim()}`
        );
      }
    }
  });

  test("no removed UA, canvas noise or scripts-count references remain", () => {
    const combined = [readText(POPUP_JS), readText(POPUP_HTML), readText(POPUP_CSS)].join("\n");
    for (const pattern of [
      /ua_global/i,
      /ua_per_domain/i,
      /ua-global/i,
      /ua-site/i,
      /uaProfiles/i,
      /userAgent/i,
      /user-agent/i,
      /\bUA\b/,
      /canvas/i,
      /content scripts/i,
      /dynamicScriptsCount/i,
      /scripts? active/i,
    ]) {
      assert.doesNotMatch(combined, pattern, `removed feature reference: ${pattern}`);
    }
  });

  test("popup uses polling-free event wiring; CSS has tokens and dark scheme", () => {
    const js = readText(POPUP_JS);
    assert.doesNotMatch(js, /\bsetInterval\s*\(/, "no setInterval");
    assert.doesNotMatch(js, /setTimeout\s*\(\s*refresh\s*,/, "no setTimeout(refresh) polling loop");
    assert.doesNotMatch(js, /setTimeout\s*\(\s*\(\)\s*=>\s*refresh\b/, "no recursive refresh timer");
    const css = readText(POPUP_CSS);
    for (const needle of [
      "#f6f7f9",
      "#0b0f16",
      "#047857",
      "#34d399",
      "#7d899c",
      "prefers-color-scheme: dark",
      "color-scheme: light dark",
      ":focus-visible",
    ]) {
      assert.ok(css.includes(needle), `popup.css missing token/rule: ${needle}`);
    }
  });

  test("single aria-live polite footer status, header status role and tab semantics", () => {
    const html = readText(POPUP_HTML);
    const live = [...html.matchAll(/\baria-live\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1].toLowerCase());
    assert.deepEqual(live, ["polite"], "exactly one polite aria-live region");
    assert.match(html, /\brole\s*=\s*["']status["']/i);
    assert.match(html, /\bid\s*=\s*["']footer-status["']/i);
    assert.match(html, /role="tablist"/);
    assert.match(html, /role="tab"/);
    assert.match(html, /role="tabpanel"/);
    assert.match(html, /id="tab-overview"/);
    assert.match(html, /id="tab-settings"/);
  });
});

describe("zen-shield popup: v1.0 shell, sites, stats, domains, backup", () => {
  test("shell CSS is sticky with max-height 600px, contrast tokens and distinct Auto/Allow states", () => {
    const css = readText(POPUP_CSS);
    const html = readText(POPUP_HTML);
    const bodyBlock = css.match(/body\s*\{([^}]*)\}/);
    assert.ok(bodyBlock, "body rule present");
    for (const decl of [
      /width:\s*360px/,
      /max-width:\s*100vw/,
      /max-height:\s*600px/,
      /overflow-y:\s*auto/,
    ]) {
      assert.match(bodyBlock[1], decl, `body rule missing ${decl}`);
    }
    assert.match(css, /\.header\s*\{[^}]*position:\s*sticky/s);
    assert.match(css, /\.tabs\s*\{[^}]*position:\s*sticky/s);
    assert.match(css, /\[role="tabpanel"\]|\.tab-panel/);
    assert.ok(html.includes('tabindex="0"'), "tabpanels keyboard focusable");
    assert.ok(css.includes("prefers-reduced-motion"), "reduced motion honored");
    assert.ok(!/\sstyle\s*=/i.test(html), "no inline styles in popup.html");
    assert.ok(!/\son[a-z]+\s*=/i.test(html), "no inline handlers");
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), "no inline scripts");
    assert.ok(!/<style[\s>]/i.test(html), "no inline style block");

    // Contrast check helper (WCAG relative luminance).
    const lum = (hex) => {
      const c = hex.replace("#", "");
      const rgb = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255);
      const lin = rgb.map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };
    const contrast = (a, b) => {
      const l1 = lum(a);
      const l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    assert.ok(css.includes("--switch-off: #7d899c"), "light off-switch token");
    assert.ok(css.includes("--switch-off: #7f8ca0"), "dark off-switch token");
    assert.ok(contrast("#7d899c", "#ffffff") >= 3, "light off-switch >= 3:1 against card");
    assert.ok(contrast("#7f8ca0", "#141922") >= 3, "dark off-switch >= 3:1 against card");
    // Auto accent vs Allow neutral info outline must be visually distinct.
    assert.match(css, /\.seg-btn\[aria-pressed="true"\]\[data-state="auto"\][^}]*background:\s*var\(--accent\)/s);
    assert.match(css, /\.seg-btn\[aria-pressed="true"\]\[data-state="allow"\][^}]*background:\s*var\(--info-soft\)/s);
    assert.match(css, /255px|min-height:\s*32px|32px/);
  });

  test("!ready disables all settings/site/domain controls with unavailable note; Retry works", async () => {
    const domains = [
      {
        domain: "tracker.test",
        state: "auto",
        effectiveState: "cookieblock",
        seenSites: 2,
        signals: { query_id_entropy: true },
      },
    ];
    let ready = false;
    const { h, messages } = await withPopup({
      state: makeState({ ready: false, error: "init_failed", domains }),
      handler: (msg, current) => {
        if (msg.type === "getState") {
          return { ok: true, data: { ...current, ready, error: ready ? null : "init_failed" } };
        }
        if (msg.type === "retry") {
          ready = true;
          return {
            ok: true,
            data: { ...current, ready: true, error: null, diagnostics: current.diagnostics },
          };
        }
        return undefined;
      },
    });
    assert.equal(h.$("unavailable-note").hidden, false);
    assert.match(h.$("unavailable-note").textContent, /Protection is unavailable\. Retry above to change settings\./);
    for (const key of SETTINGS_CONFIG_KEYS) {
      const c = control(h, key);
      assert.ok(c, `control exists ${key}`);
      assert.equal(c.disabled, true, `${key} disabled while !ready`);
    }
    assert.equal(h.$("reset-stats-btn").disabled, true);
    assert.equal(h.$("reset-learned-btn").disabled, true);
    assert.equal(h.$("add-paused-btn").disabled, true);
    assert.equal(h.$("add-burn-btn").disabled, true);
    assert.equal(h.$("export-settings-btn").disabled, true);
    assert.equal(h.$("apply-import-btn").disabled, true);
    const seg = [...h.document.querySelectorAll("button")].find((b) =>
      b.getAttribute("data-state") === "block"
    );
    assert.ok(seg && seg.disabled === true, "domain override disabled while !ready");
    assert.equal(h.$("retry-btn").disabled, false, "retry remains available");
    const before = messages.filter((m) => m.type === "updateConfig").length;
    h.setChecked(control(h, "gpc_enabled"), false);
    await h.flush();
    assert.equal(messages.filter((m) => m.type === "updateConfig").length, before,
      "no config mutation while !ready");

    h.click(h.$("retry-btn"));
    await h.flush();
    await h.flush();
    assert.ok(messages.some((m) => m.type === "retry"));
    assert.equal(h.$("unavailable-note").hidden, true, "unavailable note clears after retry");
    assert.equal(control(h, "gpc_enabled").disabled, false, "controls re-enabled after ready");
    assert.equal(h.errors.length, 0);
  });

  test("Sites card adds normalized paused/burn hosts, removes entries, validates input, sends baseRevision", async () => {
    const state = makeState({ revision: 7 });
    const { h, messages } = await withPopup({ state });
    assert.match(h.$("paused-site-list").textContent, /No paused sites\./);
    assert.match(h.$("burn-site-list").textContent, /No burn-on-close sites\./);
    assert.match(h.$("hint-sites").textContent, /subdomains/i);

    h.setValue(h.$("paused-site-input"), "  Example.COM. ");
    h.click(h.$("add-paused-btn"));
    await h.flush();
    await h.flush();
    let call = messages.filter((m) => m.type === "updateConfig").at(-1);
    assert.ok(call, "paused add sends updateConfig");
    assert.deepEqual(call.patch, { allowlist_hosts: ["example.com"] });
    assert.equal(call.baseRevision, 7, "baseRevision sent");
    assert.match(h.$("paused-site-list").textContent, /example\.com/);
    assert.ok(h.$("paused-site-list").querySelectorAll("button").length >= 1, "remove button rendered");

    h.setValue(h.$("burn-site-input"), "*.Burn.TEST");
    h.click(h.$("add-burn-btn"));
    await h.flush();
    await h.flush();
    call = messages.filter((m) => m.type === "updateConfig").at(-1);
    assert.deepEqual(call.patch, { burn_on_close_hosts: ["burn.test"] });
    assert.equal(typeof call.baseRevision, "number");
    assert.match(h.$("burn-site-list").textContent, /burn\.test/);

    // Invalid host shows inline error and sends no mutation.
    const countBefore = messages.filter((m) => m.type === "updateConfig").length;
    h.setValue(h.$("paused-site-input"), "bad host");
    h.click(h.$("add-paused-btn"));
    await h.flush();
    assert.equal(h.$("paused-site-error").hidden, false);
    assert.match(h.$("paused-site-error").textContent, /valid site|example\.com/i);
    assert.equal(messages.filter((m) => m.type === "updateConfig").length, countBefore);

    // Remove paused entry.
    const removePaused = [...h.$("paused-site-list").querySelectorAll("button")]
      .find((b) => /Remove/i.test(b.textContent || b.getAttribute("aria-label") || ""));
    assert.ok(removePaused, "paused remove button");
    h.click(removePaused);
    await h.flush();
    await h.flush();
    call = messages.filter((m) => m.type === "updateConfig").at(-1);
    assert.deepEqual(call.patch, { allowlist_hosts: [] });
    assert.match(h.$("paused-site-list").textContent, /No paused sites\./);

    // Remove burn entry.
    const removeBurn = [...h.$("burn-site-list").querySelectorAll("button")]
      .find((b) => /Remove/i.test(b.textContent || b.getAttribute("aria-label") || ""));
    assert.ok(removeBurn, "burn remove button");
    h.click(removeBurn);
    await h.flush();
    await h.flush();
    call = messages.filter((m) => m.type === "updateConfig").at(-1);
    assert.deepEqual(call.patch, { burn_on_close_hosts: [] });
    assert.equal(h.errors.length, 0);
  });

  test("stats reset and reset learned confirm flow (copy, cancel, confirm, single-flight)", async () => {
    let releaseClear;
    let clearCalls = 0;
    const { h, messages } = await withPopup({
      state: makeState({ revision: 4 }),
      handler: (msg, current) => {
        if (msg.type === "resetStats") {
          current.stats = { blocked: 0, cookieblocked: 0, urlsCleaned: 0, learnedTrackers: 0 };
          return { ok: true, data: { stats: current.stats, revision: current.revision } };
        }
        if (msg.type === "clearLearned") {
          clearCalls++;
          if (clearCalls === 1) {
            return new Promise((resolve) => {
              releaseClear = () => resolve({ ok: true, data: { stats: current.stats, revision: current.revision + 1 } });
            });
          }
          return { ok: true, data: { stats: current.stats, revision: current.revision + 1 } };
        }
        return undefined;
      },
    });
    assert.match(h.$("stats-caption").textContent, /This session/);

    // Reset stats.
    h.click(h.$("reset-stats-btn"));
    await h.flush();
    await h.flush();
    assert.ok(messages.some((m) => m.type === "resetStats"));
    assert.equal(h.$("stat-blocked").textContent, "0");
    assert.equal(h.$("stat-cookieblocked").textContent, "0");
    assert.equal(h.$("stat-urls").textContent, "0");
    assert.equal(h.$("stat-learned").textContent, "0");
    assert.match(h.$("footer-status").textContent, /Stats reset/i);

    // Open confirm, cancel is safe.
    assert.equal(h.$("reset-learned-confirm").hidden, true);
    h.click(h.$("reset-learned-btn"));
    await h.flush();
    assert.equal(h.$("reset-learned-confirm").hidden, false);
    assert.match(h.$("reset-learned-text").textContent, /Clear learned trackers\?/);
    assert.match(h.$("reset-learned-text").textContent, /manual domain rules are kept|Per-domain rules you set are kept/i);
    h.click(h.$("reset-learned-cancel-btn"));
    await h.flush();
    assert.equal(h.$("reset-learned-confirm").hidden, true);
    assert.equal(messages.filter((m) => m.type === "clearLearned").length, 0, "cancel sends nothing");

    // Confirm starts mutation; double click is single-flight and disabled while busy.
    h.click(h.$("reset-learned-btn"));
    await h.flush();
    h.click(h.$("reset-learned-confirm-btn"));
    h.click(h.$("reset-learned-confirm-btn"));
    await h.flush();
    assert.equal(clearCalls, 1, "single-flight clearLearned");
    assert.equal(h.$("reset-learned-confirm-btn").disabled, true, "confirm disabled while busy");
    releaseClear();
    await h.flush();
    await h.flush();
    assert.equal(h.$("reset-learned-confirm").hidden, true);
    assert.match(h.$("footer-status").textContent, /Learned tracker data cleared/i);
    assert.equal(h.errors.length, 0);
  });

  test("updateConfig sends baseRevision; stale_revision refreshes state and toasts instead of stale rollback", async () => {
    let stale = true;
    const { h, messages } = await withPopup({
      state: makeState({ revision: 5 }),
      handler: (msg, current) => {
        if (msg.type === "updateConfig") {
          if (stale) {
            stale = false;
            // Simulate another context having changed config + revision.
            current.config = { ...current.config, gpc_enabled: false, referer_trim_enabled: true };
            current.revision = 6;
            return { ok: false, error: { code: "stale_revision", message: "stale" } };
          }
          current.config = { ...current.config, ...(msg.patch || {}) };
          current.revision = (current.revision || 0) + 1;
          return { ok: true, data: { config: current.config, revision: current.revision, stats: current.stats } };
        }
        return undefined;
      },
    });
    const gpc = control(h, "gpc_enabled");
    assert.equal(gpc.checked, true);
    h.setChecked(gpc, false);
    await h.flush();
    await h.flush();
    await h.flush();
    const call = messages.filter((m) => m.type === "updateConfig").at(-1);
    assert.equal(call.baseRevision, 5, "baseRevision from state revision");
    const getStateCount = messages.filter((m) => m.type === "getState").length;
    assert.ok(getStateCount >= 2, "refresh via getState after error");
    assert.equal(control(h, "gpc_enabled").checked, false, "UI shows refreshed server state");
    assert.match(h.$("footer-status").textContent, /Settings changed elsewhere|Refreshed/i);
    // Successful mutation then uses refreshed revision 6.
    h.setChecked(control(h, "referer_trim_enabled"), false);
    await h.flush();
    await h.flush();
    const call2 = messages.filter((m) => m.type === "updateConfig").at(-1);
    assert.equal(call2.baseRevision, 6, "uses refreshed baseRevision");
    assert.equal(h.errors.length, 0);
  });

  test("domain override error triggers refresh rollback, not stale optimistic state", async () => {
    const { h, messages } = await withPopup({
      state: makeState({
        domains: [
          {
            domain: "tracker.test",
            state: "auto",
            effectiveState: "cookieblock",
            seenSites: 3,
            signals: { query_id_entropy: true },
          },
        ],
      }),
      handler: (msg) => {
        if (msg.type === "setDomainOverride") {
          return { ok: false, error: { code: "config_failed", message: "save failed" } };
        }
        return undefined;
      },
    });
    const item = [...h.document.querySelectorAll("li")].find((li) => li.textContent.includes("tracker.test"));
    assert.ok(item);
    const allowBtn = item.querySelectorAll("button").find((b) => b.textContent.trim() === "Allow");
    h.click(allowBtn);
    await h.flush();
    await h.flush();
    await h.flush();
    assert.ok(messages.some((m) => m.type === "setDomainOverride"));
    assert.ok(messages.filter((m) => m.type === "getState").length >= 2, "refresh after error");
    const refreshed = [...h.document.querySelectorAll("li")].find((li) => li.textContent.includes("tracker.test"));
    const autoBtn = refreshed.querySelectorAll("button").find((b) => b.textContent.trim() === "Auto");
    assert.equal(autoBtn.getAttribute("aria-pressed"), "true", "auto restored from refresh");
    assert.match(h.$("footer-status").textContent, /couldn't be saved|try again/i);
    assert.equal(h.errors.length, 0);
  });

  test("domain list shows Seen on N sites, why text, Auto vs Allow state; search and filters work", async () => {
    const domains = [
      {
        domain: "tracker.test",
        state: "auto",
        effectiveState: "cookieblock",
        seenSites: 3,
        signals: { query_id_entropy: true, etag_reid: true },
      },
      {
        domain: "clean.test",
        state: "auto",
        effectiveState: "allow",
        seenSites: 1,
        signals: {},
      },
      {
        domain: "manual.test",
        state: "allow",
        effectiveState: "allow",
        seenSites: 2,
        signals: {},
      },
      {
        domain: "blocked.test",
        state: "auto",
        effectiveState: "block",
        seenSites: 5,
        signals: { cookie_entropy: true },
      },
    ];
    const { h, messages } = await withPopup({ state: makeState({ domains }) });
    const rowFor = (name) =>
      [...h.document.querySelectorAll("li")].find((li) => li.textContent.includes(name));
    assert.match(rowFor("tracker.test").textContent, /Seen on 3 sites/);
    assert.match(rowFor("tracker.test").textContent, /Effective: cookie-blocked · learned from query IDs, ETags/);
    assert.match(rowFor("clean.test").textContent, /Auto · no tracking signals yet/);
    assert.match(rowFor("manual.test").textContent, /Manual: allow/);
    assert.match(rowFor("blocked.test").textContent, /Effective: blocked · learned from cookies/);
    assert.ok(!/\bSeen on 3$/.test(rowFor("tracker.test").textContent), "not bare count");

    // Auto selected on auto; Allow selected on manual, labels distinct.
    const trackerRow = rowFor("tracker.test");
    const autoBtn = trackerRow.querySelectorAll("button").find((b) => b.textContent.trim() === "Auto");
    const allowBtn = trackerRow.querySelectorAll("button").find((b) => b.textContent.trim() === "Allow");
    assert.equal(autoBtn.getAttribute("aria-pressed"), "true");
    assert.equal(allowBtn.getAttribute("aria-pressed"), "false");
    const manualRow = rowFor("manual.test");
    const manualAllow = manualRow.querySelectorAll("button").find((b) => b.textContent.trim() === "Allow");
    assert.equal(manualAllow.getAttribute("aria-pressed"), "true");

    // Search filters rows.
    const search = h.$("domain-search");
    assert.equal(search.getAttribute("placeholder"), "Search domains");
    h.setValue(search, "track");
    await h.flush();
    let names = [...h.document.querySelectorAll("li")].map((li) => li.textContent).join(" ");
    assert.match(names, /tracker\.test/);
    assert.doesNotMatch(names, /clean\.test/);
    assert.doesNotMatch(names, /blocked\.test/);
    h.setValue(search, "zzz-no-match");
    await h.flush();
    assert.match(h.$("domain-list").textContent, /No domains match your search/i);
    h.setValue(search, "");
    await h.flush();

    // Filter chips.
    const countRows = () => [...h.document.querySelectorAll("li")]
      .filter((li) => /data-domain/.test(li.outerHTML || "") ||
        ["tracker.test", "clean.test", "manual.test", "blocked.test"].some((n) => li.textContent.includes(n)))
      .length;
    h.click(h.$("filter-manual"));
    await h.flush();
    assert.equal(h.$("filter-manual").getAttribute("aria-pressed"), "true");
    names = [...h.document.querySelectorAll("li")].map((li) => li.textContent).join(" ");
    assert.match(names, /manual\.test/);
    assert.doesNotMatch(names, /tracker\.test/);
    assert.doesNotMatch(names, /clean\.test/);
    h.click(h.$("filter-blocked"));
    await h.flush();
    names = [...h.document.querySelectorAll("li")].map((li) => li.textContent).join(" ");
    assert.match(names, /tracker\.test/);
    assert.match(names, /blocked\.test/);
    assert.doesNotMatch(names, /clean\.test/);
    h.click(h.$("filter-all"));
    await h.flush();
    assert.equal(countRows(), 4);
    // Clicking Allow on tracker sends override and updates why.
    const tr = rowFor("tracker.test");
    const allow2 = tr.querySelectorAll("button").find((b) => b.textContent.trim() === "Allow");
    h.click(allow2);
    await h.flush();
    await h.flush();
    const call = messages.filter((m) => m.type === "setDomainOverride").at(-1);
    assert.ok(call && call.domain === "tracker.test" && call.state === "allow");
    assert.equal(h.errors.length, 0);
  });

  test("backup export/import UI and diagnostics privacy (no host/domain/url strings)", async () => {
    const state = makeState({
      revision: 3,
      config: { gpc_enabled: false, allowlist_hosts: ["paused.example"] },
      domains: [
        {
          domain: "secret-tracker.test",
          state: "auto",
          effectiveState: "cookieblock",
          seenSites: 4,
          signals: { cookie_entropy: true },
        },
      ],
    });
    let importPayload = null;
    const { h, messages } = await withPopup({
      state,
      handler: (msg, current) => {
        if (msg.type === "importSettings") {
          importPayload = msg;
          if (typeof msg.json === "string" && msg.json.includes("good")) {
            current.config = { ...current.config, gpc_enabled: true, allowlist_hosts: [] };
            current.revision = (current.revision || 0) + 1;
            return { ok: true, data: { config: current.config, revision: current.revision } };
          }
          return { ok: false, error: { code: "invalid_backup", message: "invalid backup" } };
        }
        return undefined;
      },
    });

    // Export via UI.
    assert.equal(h.$("export-result").hidden, true);
    h.click(h.$("export-settings-btn"));
    await h.flush();
    await h.flush();
    assert.ok(messages.some((m) => m.type === "exportSettings"));
    assert.equal(h.$("export-result").hidden, false);
    const exportedText = h.$("export-output").value;
    const exported = JSON.parse(exportedText);
    assert.equal(exported.schema, 1);
    assert.equal(exported.config.gpc_enabled, false);
    assert.deepEqual(exported.config.allowlist_hosts, ["paused.example"]);
    assert.ok(!("domains" in exported) && !("heuristicSnapshot" in exported));
    h.click(h.$("copy-json-btn"));
    await h.flush();
    assert.ok((h.clipboardCalls || []).includes(exportedText), "Copy JSON copies exported JSON");

    // Invalid import shows friendly error and doesn't change config.
    h.setValue(h.$("import-input"), "not-json");
    h.click(h.$("apply-import-btn"));
    await h.flush();
    await h.flush();
    assert.ok(importPayload && importPayload.type === "importSettings" && importPayload.json === "not-json");
    assert.match(h.$("footer-status").textContent, /backup isn't valid|Nothing changed/i);
    assert.equal(control(h, "gpc_enabled").checked, false, "invalid import leaves settings untouched");
    assert.equal(control(h, "gpc_enabled").disabled, false, "controls re-enabled after error");

    // Valid import updates UI via refresh.
    h.setValue(h.$("import-input"), JSON.stringify({ schema: 1, config: { ...DEFAULT_CONFIG, gpc_enabled: true }, note: "good" }));
    h.click(h.$("apply-import-btn"));
    await h.flush();
    await h.flush();
    assert.match(h.$("footer-status").textContent, /Settings imported/i);
    assert.equal(control(h, "gpc_enabled").checked, true, "valid import updates UI");

    // Copy diagnostics: JSON only counts/versions, no host/domain/url names.
    h.click(h.$("copy-diagnostics-btn"));
    await h.flush();
    await h.flush();
    assert.equal(h.$("diagnostics-result").hidden, false);
    const diagText = h.$("diagnostics-output").value;
    assert.ok((h.clipboardCalls || []).includes(diagText), "diagnostics copied to clipboard");
    const diag = JSON.parse(diagText);
    assert.equal(diag.diagnostics.engine, "zen-shield-wasm");
    assert.equal(diag.diagnostics.schema, 3);
    assert.equal(typeof diag.stats.blocked, "number");
    assert.equal(typeof diag.stats.learnedTrackers, "number");
    for (const leak of [
      "secret-tracker.test",
      "paused.example",
      "example.com",
      "http://",
      "https://",
      "tracker.test",
    ]) {
      assert.ok(!diagText.includes(leak), `diagnostics leaked: ${leak}`);
    }
    assert.equal(h.errors.length, 0);
  });
});

describe("zen-shield popup: Wave 3 diagnostics sanitization", () => {
  test("copy diagnostics sanitizes raw errors, hosts, domains and URLs", async () => {
    const rawError =
      "TypeError: secret failure fetching https://secret.example/path?token=abc from host secret.test (127.0.0.1)";
    const state = makeState({
      ready: false,
      error: rawError,
      host: "secret.test",
      stats: { blocked: 5, cookieblocked: 2, urlsCleaned: 1, learnedTrackers: 1 },
      domains: [
        {
          domain: "secret-tracker.test",
          state: "auto",
          effectiveState: "cookieblock",
          seenSites: 4,
          signals: { query_id_entropy: true },
        },
      ],
      diagnostics: {
        engine: "zen-shield-wasm",
        wasmReady: false,
        schema: 3,
        learnedDomains: 1,
        statsSince: "session",
        lastError: rawError,
      },
    });
    const { h } = await withPopup({ state });
    const helperJson = h.eval(
      "globalThis.__zenShieldPopup.buildDiagnosticsJson(globalThis.__zenShieldPopup.getState())"
    );
    assert.equal(typeof helperJson, "string");
    assert.ok(helperJson.includes("{"), "helper returns JSON");
    const diag = JSON.parse(helperJson);
    assert.equal(diag.ready, false);
    assert.equal(diag.errorPresent, true);
    assert.ok(diag.error === null || /^[a-z][a-z0-9_]*$/.test(diag.error),
      `error must be null or safe token: ${diag.error}`);
    assert.ok(diag.diagnostics.lastError === null || /^[a-z][a-z0-9_]*$/.test(diag.diagnostics.lastError),
      `lastError must be sanitized: ${diag.diagnostics.lastError}`);
    assert.deepEqual(diag.stats, { blocked: 5, cookieblocked: 2, urlsCleaned: 1, learnedTrackers: 1 });
    assert.equal(diag.diagnostics.engine, "zen-shield-wasm");
    for (const leak of [
      "TypeError",
      "secret failure",
      "secret.example",
      "token=abc",
      "secret.test",
      "secret-tracker.test",
      "127.0.0.1",
      "http://",
      "https://",
      "/path",
    ]) {
      assert.ok(!helperJson.includes(leak), `diagnostics helper leaked: ${leak}`);
    }

    // UI copy diagnostics uses the sanitized JSON and clipboard gets no leaks.
    assert.equal(h.$("copy-diagnostics-btn").disabled, false);
    h.click(h.$("copy-diagnostics-btn"));
    await h.flush();
    await h.flush();
    assert.equal(h.$("diagnostics-result").hidden, false);
    const uiText = h.$("diagnostics-output").value;
    const uiDiag = JSON.parse(uiText);
    assert.deepEqual(uiDiag, diag, "UI diagnostics matches sanitized helper output");
    assert.ok((h.clipboardCalls || []).includes(uiText), "sanitized diagnostics copied");

    // A safe known error token is preserved (not over-redacted to null).
    const safeJson = h.eval(
      "globalThis.__zenShieldPopup.buildDiagnosticsJson(" +
        JSON.stringify(makeState({ ready: false, error: "init_failed" })) +
        ")"
    );
    const safeDiag = JSON.parse(safeJson);
    assert.equal(safeDiag.ready, false);
    assert.equal(safeDiag.errorPresent, true);
    assert.equal(safeDiag.error, "init_failed");
    assert.equal(safeDiag.errorCode, "init_failed");
    assert.equal(h.errors.length, 0);
  });
});
