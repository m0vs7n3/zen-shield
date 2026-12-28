import test, { describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import {
  SLIM_EXT,
  readText,
  readJson,
  listFiles,
  createHarness,
  loadSlimBackground,
  FakeClock,
} from "./harness.mjs";

const NOW = 1_700_000_000_000;
const MIN = 60 * 1000;

const DEFAULT_CONFIG = {
  schema: 3,
  enabled: true,
  autoDiscardHidden: true,
  idleHiddenMinutes: 60,
  protectPinned: true,
  protectAudible: true,
  allowlistHosts: [],
};

async function loadSlim(opts = {}) {
  const h = await loadSlimBackground({ tabs: [], ...opts });
  await h.flush();
  return h;
}

async function sendSlim(h, msg) {
  return await h.sendMessage(msg);
}

function flattenDiscards(h) {
  const ids = [];
  for (const call of h.tabsDiscardCalls) {
    if (Array.isArray(call)) {
      for (const x of call) {
        if (Array.isArray(x)) ids.push(...x);
        else ids.push(x);
      }
    } else if (call && typeof call === "object" && "id" in call) {
      ids.push(call.id);
    } else ids.push(call);
  }
  return [...new Set(ids)].sort((a, b) => a - b);
}

function tab(id, props = {}) {
  return {
    id,
    windowId: 1,
    active: false,
    pinned: false,
    audible: false,
    discarded: false,
    hidden: false,
    url: `https://tab${id}.test/page`,
    title: `Tab ${id}`,
    lastAccessed: NOW - 10 * MIN,
    ...props,
  };
}

async function setConfig(h, patch) {
  const res = await sendSlim(h, { type: "updateConfig", patch });
  assert.equal(res && res.ok, true, `updateConfig ok: ${JSON.stringify(res)}`);
  assert.ok(res.data && res.data.config, "updateConfig returns data.config");
  return res.data.config;
}

async function fireTick(h) {
  const alarms = h.alarmsCreated;
  const name = alarms.length ? alarms[alarms.length - 1].name : "zen-slim-idle-tick";
  await h.fireAlarm(name);
  await h.flush(3);
}

describe("zen-slim baseline: manifest and purity", () => {
  test("manifest has exactly tabs, alarms, storage and no power/experiment keys", () => {
    const manifest = readJson(path.join(SLIM_EXT, "manifest.json"));
    const perms = Array.isArray(manifest.permissions) ? [...manifest.permissions].sort() : [];
    assert.deepEqual(perms, ["alarms", "storage", "tabs"]);
    assert.ok(!("experiment_apis" in manifest), "no experiment_apis key");
    assert.ok(!("experimentApis" in manifest), "no experimentApis key");
    assert.ok(!("optional_permissions" in manifest), "no optional_permissions");
    assert.ok(!("host_permissions" in manifest), "no host_permissions");
    const raw = readJson(path.join(SLIM_EXT, "manifest.json"));
    assert.ok(!JSON.stringify(raw).includes("nativeMessaging"), "no nativeMessaging");
    assert.equal(manifest.browser_specific_settings?.gecko?.id, "zen-slim@neonbrowser.org");
  });

  test("experiment-apis and power companion directories are gone", () => {
    const expDir = path.join(SLIM_EXT, "experiment-apis");
    assert.deepEqual(fs.existsSync(expDir) ? listFiles(expDir) : [], [], "no experiment-apis files");
    const powerDir = path.join(SLIM_EXT, "..", "zen-slim-power-ext");
    assert.ok(!fs.existsSync(powerDir), "zen-slim-power-ext directory removed");
  });

  test("baseline extension has no power/memory/gauge/compact references or code paths", () => {
    const files = ["background.js", "popup.js", "popup.html", "popup.css"];
    const combined = files.map((f) => readText(path.join(SLIM_EXT, f))).join("\n");
    const forbidden = [
      /powerState/,
      /powerPolicy/,
      /powerCompact/,
      /powerPressureDiscard/,
      /powerPolicyRequest/,
      /POWER_EXT_ID/,
      /zen-slim-power/i,
      /zenSlimEngine/,
      /connectNative/,
      /sendNativeMessage/,
      /nativeMessaging/i,
      /engine_unavailable/,
      /zen_slim_host/,
      /\bcompact\b/i,
      /\bgauge\b/i,
      /\bPSS\b/,
      /\bProcs\b/,
      /\bMiB\b|\bGiB\b/,
      /Memory manager/i,
      /Power mode/i,
      /zen_pss|browserPssMib|availMib|totalMib/,
    ];
    for (const re of forbidden) {
      assert.doesNotMatch(combined, re, `removed power feature reference: ${re}`);
    }
    const bg = readText(path.join(SLIM_EXT, "background.js"));
    assert.ok(!bg.includes("onMessageExternal"), "no external power message listener");
    assert.ok(!bg.includes("runtime.sendMessage"), "baseline makes no outbound extension messaging");
  });
});

describe("zen-slim baseline: config and messages", () => {
  test("default config is schema 3 with autoDiscardHidden true and 60 min", async () => {
    const h = await loadSlim({ tabs: [tab(1, { active: true })] });
    const res = await sendSlim(h, { type: "getState" });
    assert.equal(res.ok, true, "getState envelope ok");
    assert.equal(res.data.mode, "basic");
    assert.equal(res.data.enabled, true);
    assert.deepEqual(res.data.config, DEFAULT_CONFIG);
  });

  test("getState shape has real tab counts and no power/memory fields", async () => {
    const tabs = [
      tab(1, { active: true, url: "https://a.test/" }),
      tab(2, { discarded: true, url: "https://b.test/" }),
      tab(3, { url: "https://c.test/", hidden: true, pinned: true }),
      tab(4, { url: "https://d.test/" }),
    ];
    const h = await loadSlim({ tabs });
    const d = (await sendSlim(h, { type: "getState" })).data;
    assert.equal(d.enabled, true);
    assert.equal(d.tabs.total, 4, "total tab count is real");
    assert.equal(d.tabs.sleeping, 1, "sleeping count matches discarded tabs");
    assert.equal(d.tabs.eligible, 1, "pinned/discarded/active excluded from eligible");
    assert.ok(!("power" in d), "power status removed");
    assert.ok(!("powerStatus" in d), "no power status");
    assert.ok(!("memory" in d), "no memory telemetry");
    assert.ok(d.mode === undefined || d.mode === "basic", "mode optional basic only");
    assert.ok(d.lastAction === null || (typeof d.lastAction === "object" && "kind" in d.lastAction));
  });

  test("config validation clamps minutes 15..720, strict booleans, sanitizes allowlist", async () => {
    const h = await loadSlim({ tabs: [] });
    let cfg = await setConfig(h, {
      idleHiddenMinutes: 1,
      autoDiscardHidden: "yes",
      protectPinned: 0,
      protectAudible: false,
      bogus: true,
    });
    assert.equal(cfg.schema, 3);
    assert.equal(cfg.idleHiddenMinutes, 15, "lower bound clamp is 15 minutes");
    assert.equal(cfg.autoDiscardHidden, true, "non-boolean ignored -> default true");
    assert.equal(cfg.protectPinned, true, "non-boolean ignored -> default true");
    assert.equal(cfg.protectAudible, false, "valid false accepted");
    assert.ok(!("bogus" in cfg), "unknown keys dropped");
    cfg = await setConfig(h, { idleHiddenMinutes: 99999 });
    assert.equal(cfg.idleHiddenMinutes, 720, "upper bound clamp is 720 minutes");
    cfg = await setConfig(h, { idleHiddenMinutes: "45" });
    assert.equal(cfg.idleHiddenMinutes, 60, "non-number idle minutes rejected to default 60");
    cfg = await setConfig(h, { autoDiscardHidden: false, enabled: false });
    assert.equal(cfg.autoDiscardHidden, false);
    assert.equal(cfg.enabled, false);
    cfg = await setConfig(h, { allowlistHosts: ["Example.COM", "bad host", "", "ok.test"] });
    assert.deepEqual(cfg.allowlistHosts, ["example.com", "ok.test"]);
    assert.equal(h.storageStore.config.schema, 3);
  });

  test("schema 2 migration preserves stored values and upgrades schema to 3", async () => {
    const h = await loadSlim({
      tabs: [],
      initialStorage: {
        config: {
          schema: 2,
          enabled: true,
          autoDiscardHidden: false,
          idleHiddenMinutes: 90,
          protectPinned: false,
          protectAudible: false,
          allowlistHosts: ["Keep.TEST"],
        },
      },
    });
    const cfg = (await sendSlim(h, { type: "getState" })).data.config;
    assert.deepEqual(cfg, {
      schema: 3,
      enabled: true,
      autoDiscardHidden: false,
      idleHiddenMinutes: 90,
      protectPinned: false,
      protectAudible: false,
      allowlistHosts: ["keep.test"],
    });
    assert.equal(h.storageStore.config.schema, 3, "migration persisted");
  });

  test("missing schema/autoDiscardHidden defaults to true while preserving other values", async () => {
    const h = await loadSlim({
      tabs: [],
      initialStorage: {
        config: {
          schema: 2,
          enabled: false,
          idleHiddenMinutes: 120,
          protectPinned: false,
          allowlistHosts: ["paused.test"],
        },
      },
    });
    const cfg = (await sendSlim(h, { type: "getState" })).data.config;
    assert.equal(cfg.schema, 3);
    assert.equal(cfg.enabled, false, "stored enabled preserved");
    assert.equal(cfg.autoDiscardHidden, true, "missing autoDiscardHidden defaults on");
    assert.equal(cfg.idleHiddenMinutes, 120);
    assert.equal(cfg.protectPinned, false);
    assert.deepEqual(cfg.allowlistHosts, ["paused.test"]);
  });

  test("legacy schema 1 config migrates cleanly and drops legacy keys", async () => {
    const h = await loadSlim({
      tabs: [],
      initialStorage: {
        config: {
          schema: 1,
          enabled: true,
          soft_minimize_mib: 900,
          pss_ceiling_mib: 1200,
          active_ws_idle_secs: 300,
          hidden_ws_idle_secs: 120,
          protect_pinned: false,
          allowlist_hosts: ["legacy.test"],
        },
      },
    });
    const cfg = (await sendSlim(h, { type: "getState" })).data.config;
    assert.equal(cfg.schema, 3);
    assert.equal(cfg.autoDiscardHidden, true, "old config defaults auto-discard on");
    assert.equal(cfg.protectPinned, false, "legacy protect_pinned migrated");
    assert.deepEqual(cfg.allowlistHosts, ["legacy.test"], "legacy allowlist migrated");
    assert.ok(cfg.idleHiddenMinutes >= 15 && cfg.idleHiddenMinutes <= 720);
    for (const bad of [
      "soft_minimize_mib",
      "pss_ceiling_mib",
      "active_ws_idle_secs",
      "hidden_ws_idle_secs",
      "protect_pinned",
      "allowlist_hosts",
    ]) {
      assert.ok(!(bad in cfg), `legacy key dropped: ${bad}`);
    }
  });

  test("corrupt stored config falls back to schema 3 defaults", async () => {
    for (const bad of ["{broken", 42, null, ["array"], { idleHiddenMinutes: "NaN", allowlistHosts: { bad: true }, autoDiscardHidden: "maybe" }]) {
      const h = await loadSlim({ tabs: [tab(1, { active: true })], initialStorage: { config: bad } });
      const res = await sendSlim(h, { type: "getState" });
      assert.equal(res.ok, true, `corrupt config ${JSON.stringify(bad)}: getState ok`);
      const cfg = res.data.config;
      assert.equal(cfg.schema, 3);
      assert.equal(cfg.autoDiscardHidden, true, "corrupt config defaults autoDiscardHidden true");
      assert.equal(cfg.idleHiddenMinutes, 60);
      assert.ok(Array.isArray(cfg.allowlistHosts));
      assert.equal(typeof cfg.enabled, "boolean");
      assert.equal(typeof cfg.protectPinned, "boolean");
      assert.equal(typeof cfg.protectAudible, "boolean");
    }
  });

  test("updateConfig persists and retry returns getState data", async () => {
    const h = await loadSlim({ tabs: [tab(1, { active: true })] });
    const upd = await sendSlim(h, { type: "updateConfig", patch: { protectAudible: false, idleHiddenMinutes: 45 } });
    assert.equal(upd.ok, true);
    assert.equal(upd.data.config.protectAudible, false);
    assert.equal(upd.data.config.idleHiddenMinutes, 45);
    assert.equal(h.storageStore.config.protectAudible, false);
    const retry = await sendSlim(h, { type: "retry" });
    assert.equal(retry.ok, true);
    assert.equal(retry.data.mode, "basic");
    assert.equal(retry.data.enabled, true);
    assert.ok(retry.data.config);
    assert.ok(retry.data.tabs);
  });

  test("updateConfig storage failure returns storage_failed and keeps previous config", async () => {
    const h = await loadSlim({ tabs: [tab(1, { active: true })] });
    const origSet = h.browser.storage.local.set;
    h.browser.storage.local.set = async () => {
      throw new Error("quota exceeded");
    };
    const res = await sendSlim(h, { type: "updateConfig", patch: { protectPinned: false } });
    assert.equal(res.ok, false, "storage failure must surface error");
    assert.equal(res.error.code, "storage_failed");
    assert.equal(typeof res.error.message, "string");
    h.browser.storage.local.set = origSet;
    const st = await sendSlim(h, { type: "getState" });
    assert.equal(st.data.config.protectPinned, true, "previous config kept after failed save");
  });

  test("compact/unknown actions fail cleanly with no power_unavailable/compact support", async () => {
    const h = await loadSlim({ tabs: [tab(1, { active: true }), tab(2, { url: "https://work.test/" })] });
    const compact = await sendSlim(h, { type: "action", action: "compact" });
    assert.equal(compact.ok, false);
    assert.equal(typeof compact.error.code, "string");
    assert.notEqual(compact.error.code, "power_unavailable");
    assert.equal(typeof compact.error.message, "string");
    const unknown = await sendSlim(h, { type: "action", action: "freezeAllTheThings" });
    assert.equal(unknown.ok, false);
    assert.deepEqual(flattenDiscards(h), [], "invalid action discards nothing");
  });

  test("no external messaging bridge and no privileged APIs are accessed", async () => {
    const h = await loadSlim({ tabs: [tab(1, { active: true })] });
    assert.equal(h.runtimeOnMessageExternal.listeners.length, 0, "no onMessageExternal listener");
    const external = await sendSlim(h, { type: "getState" });
    assert.equal(external.ok, true);
    assert.equal(h.runtimeSendMessageCalls.filter((c) => c.to).length, 0, "no outgoing extension messages");
    for (const prop of ["zenSlimEngine", "contentScripts", "management", "nativeMessaging"]) {
      assert.ok(!h.accessedBrowserProps.includes(prop), `baseline never accesses ${prop}`);
    }
  });
});

describe("zen-slim baseline: idle policy", () => {
  const baseTabs = () => [
    tab(1, { active: true, url: "https://active.test/" }),
    tab(2, { discarded: true, url: "https://discarded.test/", lastAccessed: NOW - 90 * MIN }),
    tab(3, { pinned: true, url: "https://pinned.test/", lastAccessed: NOW - 90 * MIN }),
    tab(4, { audible: true, url: "https://audio.test/", lastAccessed: NOW - 90 * MIN }),
    tab(5, { url: "https://sub.blocked.test/", lastAccessed: NOW - 90 * MIN }),
    tab(6, { url: "https://eligible.test/article", lastAccessed: NOW - 90 * MIN }),
    tab(7, { url: "https://recent.test/", lastAccessed: NOW - 5 * MIN }),
    tab(8, { url: "https://sub.eligible2.test/", lastAccessed: NOW - 90 * MIN }),
    tab(9, { url: "https://notblocked.test/", lastAccessed: NOW - 90 * MIN }),
    tab(10, { url: "about:blank", lastAccessed: NOW - 90 * MIN }),
  ];

  test("default config enables idle discarding of old eligible tabs only", async () => {
    const h = await loadSlim({ tabs: baseTabs() });
    assert.ok(h.alarmsCreated.length >= 1, "idle alarm scheduled by default");
    await fireTick(h);
    const discarded = flattenDiscards(h);
    // No allowlist configured by default, so blocked.test tab (5) is eligible too.
    assert.deepEqual(discarded, [5, 6, 8, 9], "only old, unprotected http tabs discarded");
    for (const id of [1, 2, 3, 4, 7, 10]) {
      assert.ok(!discarded.includes(id), `tab ${id} must not be discarded`);
    }
  });

  test("idle tick honors protections + allowlist suffix and idle threshold", async () => {
    const h = await loadSlim({ tabs: baseTabs() });
    await setConfig(h, { allowlistHosts: ["blocked.test"] });
    await fireTick(h);
    assert.deepEqual(flattenDiscards(h), [6, 8, 9]);
    for (const id of [1, 2, 3, 4, 5, 7, 10]) {
      assert.ok(!flattenDiscards(h).includes(id), `tab ${id} must not be discarded`);
    }
  });

  test("disabled config or autoDiscardHidden=false suppresses idle discards and clears alarm", async () => {
    const h = await loadSlim({ tabs: baseTabs() });
    await setConfig(h, { enabled: false });
    await fireTick(h);
    assert.deepEqual(flattenDiscards(h), [], "enabled=false suppresses");
    assert.ok(h.alarmsCleared.includes("zen-slim-idle-tick"));
    await setConfig(h, { enabled: true, autoDiscardHidden: false });
    await fireTick(h);
    assert.deepEqual(flattenDiscards(h), [], "autoDiscardHidden=false suppresses");
  });

  test("startup disabled config does not schedule an idle alarm", async () => {
    const h = await loadSlim({
      tabs: [tab(1, { active: true }), tab(2, { url: "https://old.test/", lastAccessed: NOW - 90 * MIN })],
      initialStorage: { config: { schema: 2, enabled: false, autoDiscardHidden: true } },
    });
    assert.equal(h.alarmsCreated.length, 0, "no alarm created while disabled");
    assert.ok(h.alarmsCleared.includes("zen-slim-idle-tick"));
  });

  test("protectPinned/protectAudible can be turned off to allow pinned/audible tabs", async () => {
    const h = await loadSlim({ tabs: baseTabs() });
    await setConfig(h, {
      protectPinned: false,
      protectAudible: false,
      allowlistHosts: ["blocked.test"],
    });
    await fireTick(h);
    const discarded = flattenDiscards(h);
    for (const id of [3, 4, 6, 8, 9]) {
      assert.ok(discarded.includes(id), `tab ${id} eligible when protections off`);
    }
    for (const id of [1, 2, 5, 7, 10]) {
      assert.ok(!discarded.includes(id), `tab ${id} still protected/ineligible`);
    }
  });

  test("suffix allowlist does not exempt hostname-sharing non-subdomain", async () => {
    const tabs = [
      tab(1, { active: true }),
      tab(2, { url: "https://notexample.com/", lastAccessed: NOW - 90 * MIN }),
      tab(3, { url: "https://example.com/", lastAccessed: NOW - 90 * MIN }),
    ];
    const h = await loadSlim({ tabs });
    await setConfig(h, { allowlistHosts: ["example.com"] });
    await fireTick(h);
    assert.deepEqual(flattenDiscards(h), [2], "only exact/subdomain allowlisted exempt");
  });
});

describe("zen-slim baseline: manual freeze actions", () => {
  const freezeTabs = () => [
    tab(1, { active: true, url: "https://active.test/" }),
    tab(2, { hidden: true, url: "https://hidden.test/" }),
    tab(3, { hidden: true, pinned: true, url: "https://hidden-pinned.test/" }),
    tab(4, { hidden: true, audible: true, url: "https://hidden-audio.test/" }),
    tab(5, { hidden: true, url: "https://sub.blocked.test/" }),
    tab(6, { hidden: false, url: "https://other.test/" }),
    tab(7, { hidden: true, discarded: true, url: "https://already.test/" }),
  ];

  test("freezeHidden discards eligible non-active background tabs (hidden flag ignored)", async () => {
    const h = await loadSlim({ tabs: freezeTabs() });
    const cfg = await setConfig(h, { allowlistHosts: ["blocked.test"], autoDiscardHidden: false });
    assert.equal(cfg.autoDiscardHidden, false, "manual action works with auto off");
    const res = await sendSlim(h, { type: "action", action: "freezeHidden" });
    assert.equal(res.ok, true);
    assert.deepEqual(flattenDiscards(h), [2, 6], "all eligible non-active tabs; tab.hidden ignored");
    assert.deepEqual(res.data, { freed: 2, mode: "basic" });
    const st = await sendSlim(h, { type: "getState" });
    assert.equal(st.data.tabs.sleeping, 3, "previous + newly discarded");
    assert.ok(st.data.lastAction, "lastAction populated");
    assert.equal(st.data.lastAction.freed, 2);
    assert.equal(typeof st.data.lastAction.at, "number");
  });

  test("freezeOther is a legacy alias for the same background-tab eligibility", async () => {
    const h = await loadSlim({ tabs: freezeTabs() });
    await setConfig(h, { allowlistHosts: ["blocked.test"] });
    const res = await sendSlim(h, { type: "action", action: "freezeOther" });
    assert.equal(res.ok, true);
    assert.deepEqual(flattenDiscards(h), [2, 6]);
    assert.deepEqual(res.data, { freed: 2, mode: "basic" });
  });

  test("manual freeze respects protectPinned=false / protectAudible=false", async () => {
    const h = await loadSlim({ tabs: freezeTabs() });
    await setConfig(h, { protectPinned: false, protectAudible: false, allowlistHosts: ["blocked.test"] });
    const res = await sendSlim(h, { type: "action", action: "freezeHidden" });
    assert.equal(res.ok, true);
    assert.deepEqual(flattenDiscards(h), [2, 3, 4, 6], "unprotected non-active background tabs discarded");
  });

  test("freeze actions never discard active/discarded tabs and no-op repeat returns 0", async () => {
    const h = await loadSlim({ tabs: freezeTabs() });
    const r1 = await sendSlim(h, { type: "action", action: "freezeOther" });
    assert.equal(r1.ok, true);
    const d = flattenDiscards(h);
    assert.ok(!d.includes(1), "active tab never discarded");
    assert.ok(!d.includes(7), "already-discarded tab not re-discarded");
    const before = h.tabsDiscardCalls.length;
    const r2 = await sendSlim(h, { type: "action", action: "freezeOther" });
    assert.equal(r2.ok, true);
    assert.equal(r2.data.freed, 0);
    assert.equal(h.tabsDiscardCalls.length, before, "no discard call when nothing eligible");
  });
});

describe("zen-slim baseline popup", () => {
  function popupState(over = {}) {
    const config = { ...DEFAULT_CONFIG, ...(over.config || {}) };
    return {
      mode: "basic",
      enabled: config.enabled,
      tabs: { total: 5, sleeping: 2, eligible: 1 },
      lastAction: null,
      ...over,
      config,
    };
  }

  async function withSlimPopup({ handler, state, clock } = {}) {
    const current = state || popupState();
    const messages = [];
    const h = createHarness({
      extDir: SLIM_EXT,
      ...(clock ? { clock } : {}),
      runtimeMessageHandler: async (msg) => {
        messages.push(msg);
        if (handler) {
          const custom = await handler(msg, current);
          if (custom !== undefined) return custom;
        }
        if (msg.type === "getState" || msg.type === "retry") return { ok: true, data: current };
        if (msg.type === "updateConfig") {
          current.config = { ...current.config, ...(msg.patch || {}) };
          current.enabled = current.config.enabled;
          return { ok: true, data: { config: current.config } };
        }
        if (msg.type === "action") {
          const freed = 1;
          current.tabs = { ...current.tabs, sleeping: current.tabs.sleeping + freed };
          current.lastAction = { kind: msg.action, freed, at: 12345 };
          return { ok: true, data: { freed, mode: "basic" } };
        }
        return { ok: true, data: {} };
      },
    });
    await h.loadPopup(SLIM_EXT);
    return { h, messages, state: current };
  }

  test("shows Zen Slim header, status pill, real tab tiles, primary freeze button, and no power/memory UI", async () => {
    const { h } = await withSlimPopup();
    const text = h.visibleText();
    assert.match(h.document.querySelector("h1").textContent, /Zen Slim/i);
    assert.equal(h.$("mode-text").textContent, "Sleeping tabs");
    assert.equal(h.$("mode-pill").getAttribute("role"), "status");
    assert.equal(h.$("stat-total").textContent, "5");
    assert.equal(h.$("stat-sleeping").textContent, "2");
    assert.equal(h.$("stat-eligible").textContent, "1");
    const freeze = h.$("freeze-hidden");
    assert.ok(freeze, "primary freeze button exists");
    assert.equal(freeze.textContent.trim(), "Freeze background tabs");
    assert.ok(freeze.classList.contains("primary"));
    assert.equal(h.$("freeze-other"), null, "no legacy freeze-other control");
    assert.equal(h.$("compact"), null, "no compact control");
    assert.equal(h.$("power-section"), null, "no power section");
    assert.equal(h.document.querySelectorAll('[id*="power"], [id*="gauge"], [id*="compact"]').length, 0);
    assert.doesNotMatch(text, /\b(PSS|Procs|MiB|GiB)\b/i, "no memory numbers");
    assert.doesNotMatch(text, /Memory manager|Compact memory|Engine offline/i);
    assert.equal(h.errors.length, 0, `popup errors: ${h.errors.map(String).join("; ")}`);
  });

  test("disabled state shows Paused pill and footer", async () => {
    const { h } = await withSlimPopup({ state: popupState({ enabled: false, config: { enabled: false } }) });
    assert.equal(h.$("mode-text").textContent, "Paused");
    assert.match(h.$("footer").textContent, /Paused — manual freeze still works/i);
    assert.equal(h.$("enabled").checked, false);
    assert.equal(h.$("freeze-hidden").disabled, false, "manual freeze still usable when paused");
  });

  test("primary freeze button sends freezeHidden action and shows background-tab toast", async () => {
    const { h, messages } = await withSlimPopup();
    const btn = h.$("freeze-hidden");
    h.click(btn);
    await h.flush();
    await h.flush();
    assert.ok(messages.some((m) => m.type === "action" && m.action === "freezeHidden"));
    assert.ok(!messages.some((m) => m.type === "action" && m.action === "freezeOther"));
    assert.match(h.$("footer").textContent, /Slept 1 background tab/i);
    assert.equal(h.errors.length, 0);
  });

  test("settings expose all controls and defaults (auto-discard on, 60 min)", async () => {
    const { h } = await withSlimPopup();
    for (const id of ["enabled", "auto-discard", "idle-minutes", "protect-pinned", "protect-audible", "allowlist", "save"]) {
      assert.ok(h.$(id), `#${id} present`);
    }
    assert.equal(h.$("enabled").checked, true);
    assert.equal(h.$("auto-discard").checked, true, "auto discard on by default");
    assert.equal(h.$("idle-minutes").value, "60");
    assert.equal(h.$("idle-minutes").getAttribute("min"), "15");
    assert.equal(h.$("idle-minutes").getAttribute("max"), "720");
    assert.equal(h.$("protect-pinned").checked, true);
    assert.equal(h.$("protect-audible").checked, true);
    assert.match(h.document.body.textContent, /Sleep background tabs after/i);
    assert.match(h.document.body.textContent, /Always keep awake/i);
    assert.match(h.document.body.textContent, /Protect pinned tabs/i);
    assert.match(h.document.body.textContent, /Protect audible tabs/i);
  });

  test("settings save sends full updateConfig, preserves unrelated fields, and keeps unsaved edits on refresh", async () => {
    const state = popupState({
      config: {
        enabled: true,
        autoDiscardHidden: true,
        idleHiddenMinutes: 60,
        protectPinned: true,
        protectAudible: false,
        allowlistHosts: ["keep.test"],
      },
    });
    const { h, messages } = await withSlimPopup({ state });
    const minutes = h.$("idle-minutes");
    const allowlist = h.$("allowlist");
    minutes.focus();
    h.setValue(minutes, "45", { fire: false });
    h.fire(minutes, "input");
    allowlist.value = "keep.test\nadded.test";
    h.fire(allowlist, "input");
    assert.equal(h.$("dirty-hint").hidden, false, "dirty hint visible");
    await h.fireStorageChanged({ config: { ...state.config, idleHiddenMinutes: 60 } });
    h.window.dispatchEvent({ type: "focus" });
    h.clock.tick(500);
    await h.flush();
    assert.equal(minutes.value, "45", "unsaved minutes preserved across refresh");
    assert.equal(allowlist.value, "keep.test\nadded.test", "unsaved allowlist preserved");

    h.click(h.$("save"));
    await h.flush();
    await h.flush();
    const call = messages.filter((m) => m.type === "updateConfig").at(-1);
    assert.ok(call, "updateConfig sent");
    assert.deepEqual(call.patch, {
      enabled: true,
      autoDiscardHidden: true,
      idleHiddenMinutes: 45,
      protectPinned: true,
      protectAudible: false,
      allowlistHosts: ["keep.test", "added.test"],
    });
    assert.equal(h.$("dirty-hint").hidden, true);
    assert.match(h.$("footer").textContent, /Settings saved/i);
    assert.equal(h.errors.length, 0);
  });

  test("save rejects invalid allowlist host with error toast and no updateConfig", async () => {
    const { h, messages } = await withSlimPopup();
    h.$("allowlist").value = "good.test\nbad host";
    h.fire(h.$("allowlist"), "input");
    h.click(h.$("save"));
    await h.flush();
    assert.equal(messages.filter((m) => m.type === "updateConfig").length, 0);
    assert.match(h.$("footer").textContent, /Invalid host/i);
    assert.equal(h.$("dirty-hint").hidden, false, "still dirty after validation error");
  });

  test("save shows friendly storage_failed error and keeps dirty state", async () => {
    const { h } = await withSlimPopup({
      handler: (msg) => {
        if (msg.type === "updateConfig") {
          return { ok: false, error: { code: "storage_failed", message: "disk full" } };
        }
        return undefined;
      },
    });
    h.setChecked(h.$("protect-pinned"), false);
    assert.equal(h.$("dirty-hint").hidden, false);
    h.click(h.$("save"));
    await h.flush();
    await h.flush();
    assert.match(h.$("footer").textContent, /Could not save settings/i);
    assert.equal(h.$("dirty-hint").hidden, false, "dirty remains after failure");
  });

  test("toggling enabled off and saving updates pill to Paused after refresh", async () => {
    const { h, messages } = await withSlimPopup();
    h.setChecked(h.$("enabled"), false);
    await h.flush();
    h.click(h.$("save"));
    await h.flush();
    await h.flush();
    assert.equal(messages.filter((m) => m.type === "updateConfig").at(-1).patch.enabled, false);
    assert.equal(h.$("mode-text").textContent, "Paused");
  });

  test("failed getState shows friendly banner and Retry recovers", async () => {
    let failed = true;
    const state = popupState();
    const { h, messages } = await withSlimPopup({
      state,
      handler: (msg) => {
        if (failed && msg.type === "getState") {
          return { ok: false, error: { code: "bridge_error", message: "background unavailable" } };
        }
        if (msg.type === "retry") {
          failed = false;
          return { ok: true, data: state };
        }
        if (msg.type === "getState") return { ok: true, data: state };
        return undefined;
      },
    });
    assert.equal(h.$("error-banner").hidden, false, "error banner visible");
    assert.match(h.$("error-text").textContent, /Couldn't reach Zen Slim background/i);
    assert.match(h.$("footer").textContent, /Background unavailable/i);
    h.click(h.$("retry-btn"));
    await h.flush();
    await h.flush();
    assert.ok(messages.some((m) => m.type === "retry"), "retry sent");
    assert.equal(h.$("error-banner").hidden, true, "banner hidden after recovery");
    assert.equal(h.errors.length, 0);
  });

  test("popup has no polling timers", async () => {
    const clock = new FakeClock();
    const { h, messages } = await withSlimPopup({ clock });
    await h.flush();
    const initial = messages.filter((m) => m.type === "getState").length;
    assert.equal(clock.created.filter((t) => t.type === "interval").length, 0);
    clock.tick(60000);
    await h.flush();
    assert.equal(messages.filter((m) => m.type === "getState").length, initial, "no periodic refresh");
  });

  test("popup html has no inline script/handlers and ids resolve", () => {
    const html = readText(path.join(SLIM_EXT, "popup.html"));
    const js = readText(path.join(SLIM_EXT, "popup.js"));
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    for (const m of scripts) {
      assert.match(m[1], /\bsrc\s*=\s*["'][^"']+["']/i, "external script");
      assert.equal(m[2].trim(), "", "no inline script body");
    }
    assert.ok(!/\son[a-z]+\s*=/i.test(html), "no inline event handlers");
    const ids = [...html.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))], [], "no duplicate ids");
    const refs = new Set();
    for (const m of js.matchAll(/getElementById\(\s*["']([^"']+)["']/g)) refs.add(m[1]);
    for (const m of js.matchAll(/\bel\(\s*["']([^"']+)["']\s*\)/g)) refs.add(m[1]);
    for (const m of js.matchAll(/querySelector(?:All)?\(\s*["']#([A-Za-z0-9_-]+)/g)) refs.add(m[1]);
    for (const ref of refs) assert.ok(ids.includes(ref), `popup.js references missing id: ${ref}`);
    for (const [, tag, attrs] of [...html.matchAll(/<(button|input|select|textarea)\b([^>]*)>/gi)]) {
      assert.match(attrs, /\bid\s*=/i, `<${tag}> control missing id`);
    }
    assert.doesNotMatch(js, /\bsetInterval\s*\(/, "no setInterval");
  });
});
