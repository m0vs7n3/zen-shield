import test, { describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import {
  SLIM_EXT,
  readText,
  readJson,
  listFiles,
  clone,
  createHarness,
  loadSlimBackground,
} from "./harness.mjs";

const NOW = 1_700_000_000_000;
const MIN = 60 * 1000;

async function loadSlim(opts = {}) {
  const h = await loadSlimBackground({ tabs: [], ...opts });
  await h.flush();
  // Let any initial companion probe / startup timers settle deterministically.
  await h.tick(500);
  return h;
}

async function sendSlim(h, msg, { maxMs = 1500, stepMs = 50 } = {}) {
  const p = h.sendMessage(msg);
  let done = false;
  let value;
  let error;
  p.then(
    (v) => { done = true; value = v; },
    (e) => { done = true; error = e; }
  );
  let elapsed = 0;
  while (!done && elapsed <= maxMs) {
    await h.flush(2);
    if (done) break;
    h.clock.tick(stepMs);
    elapsed += stepMs;
  }
  await h.flush(2);
  if (!done) throw new Error(`slim message timed out: ${JSON.stringify(msg)}`);
  if (error) throw error;
  return value;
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
    lastAccessed: NOW - 60 * MIN,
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
  const name = alarms.length ? alarms[alarms.length - 1].name : undefined;
  await h.fireAlarm(name);
  await h.flush(3);
}

describe("zen-slim baseline: manifest and purity", () => {
  test("manifest has exactly tabs, alarms, storage (no experiment/nativeMessaging)", () => {
    const manifest = readJson(path.join(SLIM_EXT, "manifest.json"));
    const perms = Array.isArray(manifest.permissions) ? [...manifest.permissions].sort() : [];
    assert.deepEqual(perms, ["alarms", "storage", "tabs"]);
    assert.ok(!("experiment_apis" in manifest), "no experiment_apis key");
    assert.ok(!("experimentApis" in manifest), "no experimentApis key");
    assert.ok(!("optional_permissions" in manifest), "no optional_permissions");
    assert.ok(!("host_permissions" in manifest), "no host_permissions");
    const raw = readJson(path.join(SLIM_EXT, "manifest.json"));
    assert.ok(!JSON.stringify(raw).includes("nativeMessaging"), "no nativeMessaging");
  });

  test("experiment-apis directory moved out of baseline extension", () => {
    const expDir = path.join(SLIM_EXT, "experiment-apis");
    const files = fs.existsSync(expDir) ? listFiles(expDir) : [];
    assert.deepEqual(files, [], "baseline extension must not contain experiment-apis files");
  });

  test("baseline background has no privileged engine/native host code paths", () => {
    const src = readText(path.join(SLIM_EXT, "background.js"));
    for (const forbidden of ["zenSlimEngine", "connectNative", "sendNativeMessage", "zen_slim_host", "experiment-apis"]) {
      assert.ok(!src.includes(forbidden), `baseline background must not reference ${forbidden}`);
    }
    assert.doesNotMatch(src, /nativeMessaging/i);
  });

  test("popup html has no inline script/handlers and ids cross-check", () => {
    const htmlPath = path.join(SLIM_EXT, "popup.html");
    const jsPath = path.join(SLIM_EXT, "popup.js");
    const html = readText(htmlPath);
    const js = readText(jsPath);
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    for (const m of scriptTags) {
      assert.match(m[1], /\bsrc\s*=\s*["'][^"']+["']/i, "script must be external");
      assert.equal(m[2].trim(), "", "no inline script body");
    }
    assert.ok(!/\son[a-z]+\s*=/i.test(html), "no inline event handlers");
    const ids = [...html.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]);
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    assert.deepEqual([...new Set(dupes)], [], "duplicate ids");
    const idSet = new Set(ids);
    const created = new Set();
    for (const m of js.matchAll(/\.id\s*=\s*["']([^"']+)["']/g)) created.add(m[1]);
    for (const m of js.matchAll(/setAttribute\(\s*["']id["']\s*,\s*["']([^"']+)["']/g)) created.add(m[1]);
    const refs = new Set();
    for (const m of js.matchAll(/getElementById\(\s*["']([^"']+)["']/g)) refs.add(m[1]);
    for (const m of js.matchAll(/\$\(\s*["']([^"']+)["']\s*\)/g)) refs.add(m[1]);
    for (const m of js.matchAll(/\bel\(\s*["']([^"']+)["']\s*\)/g)) refs.add(m[1]);
    for (const m of js.matchAll(/querySelector(?:All)?\(\s*["']#([A-Za-z0-9_-]+)/g)) refs.add(m[1]);
    for (const ref of refs) {
      assert.ok(idSet.has(ref) || created.has(ref), `slim popup.js references missing id: ${ref}`);
    }
    for (const [, tag, attrs] of [...html.matchAll(/<(button|input|select|textarea)\b([^>]*)>/gi)]) {
      assert.match(attrs, /\bid\s*=/i, `<${tag}> control missing id: ${attrs.trim()}`);
    }
  });

  test("slim popup has no polling timer loop", () => {
    const js = readText(path.join(SLIM_EXT, "popup.js"));
    assert.doesNotMatch(js, /\bsetInterval\s*\(/, "no setInterval");
    assert.doesNotMatch(js, /setTimeout\s*\(\s*refresh\s*,/, "no recursive refresh timeout");
    assert.doesNotMatch(js, /setTimeout\s*\(\s*\(\)\s*=>\s*refresh\b/, "no arrow refresh timeout");
  });
});

describe("zen-slim baseline: config and messages", () => {
  test("default config is schema 2 with autoDiscardHidden false", async () => {
    const h = await loadSlim({ tabs: [tab(1, { active: true })] });
    const res = await sendSlim(h, { type: "getState" });
    assert.equal(res.ok, true, "getState envelope ok");
    assert.equal(res.data.mode, "basic");
    const cfg = res.data.config;
    assert.equal(cfg.schema, 2);
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.autoDiscardHidden, false);
    assert.equal(cfg.idleHiddenMinutes, 60);
    assert.equal(cfg.protectPinned, true);
    assert.equal(cfg.protectAudible, true);
    assert.deepEqual(cfg.allowlistHosts, []);
  });

  test("getState shape includes real tab counts, power availability and lastAction", async () => {
    const tabs = [
      tab(1, { active: true, url: "https://a.test/" }),
      tab(2, { discarded: true, url: "https://b.test/" }),
      tab(3, { url: "https://c.test/", hidden: true }),
    ];
    const h = await loadSlim({ tabs });
    const res = await sendSlim(h, { type: "getState" });
    assert.equal(res.ok, true);
    const d = res.data;
    assert.ok(["basic", "power"].includes(d.mode));
    assert.equal(d.mode, "basic", "no power companion available");
    assert.equal(d.tabs.total, 3, "total tab count is real");
    assert.equal(d.tabs.sleeping, 1, "sleeping count matches discarded tabs");
    assert.ok(Number.isInteger(d.tabs.eligible) && d.tabs.eligible >= 0 && d.tabs.eligible <= 3);
    assert.equal(d.power.available, false);
    assert.equal(d.power.connected, false);
    assert.equal(d.power.memory, null);
    assert.ok(d.power.error === null || typeof d.power.error === "string");
    assert.ok(d.lastAction === null || (typeof d.lastAction === "object" && "kind" in d.lastAction));
  });

  test("config validation clamps idle minutes and normalizes types and allowlist", async () => {
    const h = await loadSlim({ tabs: [] });
    let cfg = await setConfig(h, { idleHiddenMinutes: 1, autoDiscardHidden: "yes", protectPinned: 0, bogus: true });
    assert.equal(cfg.schema, 2);
    assert.ok(
      cfg.idleHiddenMinutes > 1 && cfg.idleHiddenMinutes <= 60,
      `lower bound clamp expected, got ${cfg.idleHiddenMinutes}`
    );
    assert.equal(cfg.autoDiscardHidden, false, "non-boolean ignored, default false");
    assert.equal(cfg.protectPinned, true, "non-boolean ignored, default true");
    assert.ok(!("bogus" in cfg), "unknown keys dropped");
    cfg = await setConfig(h, { autoDiscardHidden: true, protectPinned: false, protectAudible: false });
    assert.equal(cfg.autoDiscardHidden, true);
    assert.equal(cfg.protectPinned, false);
    assert.equal(cfg.protectAudible, false);
    cfg = await setConfig(h, { idleHiddenMinutes: 99999 });
    assert.ok(
      cfg.idleHiddenMinutes < 99999 && cfg.idleHiddenMinutes >= 60,
      `upper bound clamp expected, got ${cfg.idleHiddenMinutes}`
    );
    cfg = await setConfig(h, { idleHiddenMinutes: "45" });
    assert.equal(cfg.idleHiddenMinutes, 60, "non-number idle minutes rejected to default 60");
    cfg = await setConfig(h, { allowlistHosts: ["Example.COM", "bad host", "", "ok.test"] });
    assert.ok(Array.isArray(cfg.allowlistHosts));
    assert.ok(cfg.allowlistHosts.some((x) => x.toLowerCase() === "example.com"));
    assert.ok(cfg.allowlistHosts.some((x) => x.toLowerCase() === "ok.test"));
    assert.ok(!cfg.allowlistHosts.includes("bad host"), "invalid host removed");
    // Persisted with schema 2
    assert.equal(h.storageStore.config.schema, 2);
  });

  test("config migration from legacy schema drops unknown/legacy keys and defaults autoDiscardHidden off", async () => {
    const h = await loadSlim({
      tabs: [],
      initialStorage: {
        config: {
          schema: 1,
          enabled: true,
          idleHiddenMinutes: 999,
          soft_minimize_mib: 900,
          pss_ceiling_mib: 1200,
          active_ws_idle_secs: 300,
          hidden_ws_idle_secs: 120,
          protect_pinned: false,
          allowlist_hosts: ["legacy.test"],
        },
      },
    });
    const res = await sendSlim(h, { type: "getState" });
    assert.equal(res.ok, true);
    const cfg = res.data.config;
    assert.equal(cfg.schema, 2);
    assert.equal(typeof cfg.autoDiscardHidden, "boolean");
    assert.equal(cfg.autoDiscardHidden, false, "old auto-discard must not be silently enabled");
    for (const bad of ["soft_minimize_mib", "pss_ceiling_mib", "active_ws_idle_secs", "hidden_ws_idle_secs", "protect_pinned", "allowlist_hosts"]) {
      assert.ok(!(bad in cfg), `legacy key dropped: ${bad}`);
    }
    assert.ok(cfg.idleHiddenMinutes >= 5 && cfg.idleHiddenMinutes <= 1440);
  });

  test("corrupt stored config values fall back to schema-2 defaults", async () => {
    for (const bad of ["{broken", 42, null, ["array"], { idleHiddenMinutes: "NaN", allowlistHosts: { bad: true }, autoDiscardHidden: "maybe" }]) {
      const h = await loadSlim({ tabs: [tab(1, { active: true })], initialStorage: { config: bad } });
      const res = await sendSlim(h, { type: "getState" });
      assert.equal(res.ok, true, `corrupt config ${JSON.stringify(bad)}: getState ok`);
      const cfg = res.data.config;
      assert.equal(cfg.schema, 2);
      assert.equal(cfg.autoDiscardHidden, false);
      assert.ok(Number.isFinite(cfg.idleHiddenMinutes) && cfg.idleHiddenMinutes >= 5 && cfg.idleHiddenMinutes <= 1440);
      assert.ok(Array.isArray(cfg.allowlistHosts));
      assert.equal(typeof cfg.enabled, "boolean");
      assert.equal(typeof cfg.protectPinned, "boolean");
      assert.equal(typeof cfg.protectAudible, "boolean");
    }
  });

  test("updateConfig returns envelope and persists; retry returns getState data", async () => {
    const h = await loadSlim({ tabs: [tab(1, { active: true })] });
    const upd = await sendSlim(h, { type: "updateConfig", patch: { protectAudible: false } });
    assert.equal(upd.ok, true);
    assert.equal(upd.data.config.protectAudible, false);
    assert.equal(h.storageStore.config.protectAudible, false);
    const retry = await sendSlim(h, { type: "retry" });
    assert.equal(retry.ok, true);
    assert.equal(retry.data.mode, "basic");
    assert.ok(retry.data.config);
    assert.ok(retry.data.tabs);
    assert.ok(retry.data.power);
  });

  test("action compact returns power_unavailable error envelope in basic mode", async () => {
    const h = await loadSlim({ tabs: [tab(1, { active: true })] });
    const res = await sendSlim(h, { type: "action", action: "compact" });
    assert.equal(res.ok, false, "compact must fail in basic mode");
    assert.equal(typeof res.error.code, "string");
    assert.equal(res.error.code, "power_unavailable");
    assert.equal(typeof res.error.message, "string");
  });

  test("external powerPolicyRequest requires power companion sender id", async () => {
    const h = await loadSlim({ tabs: [tab(1, { active: true })] });
    const okRes = await h.sendExternalMessage({ type: "powerPolicyRequest" });
    assert.equal(okRes.ok, true, `valid sender accepted: ${JSON.stringify(okRes)}`);
    assert.equal(okRes.data.config.schema, 2);
    assert.ok(Array.isArray(okRes.data.config.allowlistHosts));
    const forbidden = await h.sendExternalMessage(
      { type: "powerPolicyRequest" },
      { id: "zen-slim@neonbrowser.org" }
    );
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.error.code, "forbidden");
    const noSender = await h.sendExternalMessage({ type: "powerPolicyRequest" }, {});
    assert.equal(noSender.ok, false);
    assert.equal(noSender.error.code, "forbidden");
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

  test("power companion errors map to basic mode", async () => {
    const h = await loadSlim({
      tabs: [tab(1, { active: true })],
      powerExt: {
        handler: async (msg) => {
          if (msg.type === "powerState") {
            return { ok: true, data: { connected: false, error: "engine_unavailable", memory: null } };
          }
          return { ok: true, data: {} };
        },
      },
    });
    const res = await sendSlim(h, { type: "getState" });
    assert.equal(res.ok, true);
    assert.equal(res.data.mode, "basic", "engine_unavailable never advertises power mode");
    assert.equal(res.data.power.available, false);
    assert.equal(res.data.power.connected, false);
    assert.equal(res.data.power.error, "engine_unavailable");
    assert.equal(res.data.power.memory, null);
  });

  test("updateConfig pushes powerPolicy snapshot to the power companion", async () => {
    const pushes = [];
    const h = await loadSlim({
      tabs: [tab(1, { active: true })],
      powerExt: {
        handler: (msg) => {
          if (msg.type === "powerPolicy") pushes.push(clone(msg));
          if (msg.type === "powerState") {
            return { ok: true, data: { connected: false, error: null, memory: null } };
          }
          return { ok: true, data: { config: null } };
        },
      },
    });
    await setConfig(h, { protectPinned: false, allowlistHosts: ["keep.test"] });
    await h.flush(4);
    const last = pushes.filter((m) => m.type === "powerPolicy").at(-1);
    assert.ok(last, "powerPolicy push sent to power companion");
    assert.equal(last.config.protectPinned, false);
    assert.ok(last.config.allowlistHosts.includes("keep.test"));
  });

  test("healthy power companion state is exposed as power mode with validated memory", async () => {
    const h = await loadSlim({
      tabs: [tab(1, { active: true })],
      powerExt: {
        handler: (msg) => {
          if (msg.type === "powerState") {
            return {
              ok: true,
              data: {
                connected: true,
                error: null,
                memory: { browserPssMib: 777, availMib: 2222, totalMib: 8192, processes: 9 },
              },
            };
          }
          return { ok: true, data: { config: null } };
        },
      },
    });
    const res = await sendSlim(h, { type: "getState" });
    assert.equal(res.ok, true);
    assert.equal(res.data.mode, "power");
    assert.equal(res.data.power.available, true);
    assert.equal(res.data.power.connected, true);
    assert.deepEqual(res.data.power.memory, {
      browserPssMib: 777,
      availMib: 2222,
      totalMib: 8192,
      processes: 9,
    });
  });

  test("compact action times out after 15s when power companion never answers", async () => {
    let compactCalls = 0;
    const h = await loadSlim({
      tabs: [tab(1, { active: true })],
      powerExt: {
        handler: (msg) => {
          if (msg.type === "powerState") {
            return { ok: true, data: { connected: true, error: null, memory: { browserPssMib: 900, availMib: 3000, totalMib: 8192, processes: 12 } } };
          }
          if (msg.type === "powerCompact") {
            compactCalls++;
            return new Promise(() => {});
          }
          if (msg.type === "powerPolicy") return { ok: true, data: { config: null } };
          return { ok: true, data: {} };
        },
      },
    });
    assert.equal(compactCalls, 0);
    let settled = false;
    let result;
    const p = h.sendMessage({ type: "action", action: "compact" });
    p.then((r) => { settled = true; result = r; });
    await h.flush(4);
    assert.equal(compactCalls, 1, "compact request issued after probe");
    h.clock.tick(14900);
    await h.flush(4);
    assert.equal(settled, false, "still waiting before 15s timeout");
    h.clock.tick(200);
    await h.flush(6);
    assert.equal(settled, true, "compact action settled after 15s timeout");
    assert.equal(result.ok, false);
    assert.equal(typeof result.error.code, "string");
    assert.match(result.error.message, /respond|timeout|unavailable/i);
  });

  test("compact action succeeds with power companion response and reports freed MiB", async () => {
    const h = await loadSlim({
      tabs: [tab(1, { active: true })],
      powerExt: {
        handler: (msg) => {
          if (msg.type === "powerState") {
            return { ok: true, data: { connected: true, error: null, memory: { browserPssMib: 900, availMib: 3000, totalMib: 8192, processes: 12 } } };
          }
          if (msg.type === "powerCompact") return { ok: true, data: { freed: 123 } };
          if (msg.type === "powerPolicy") return { ok: true, data: { config: null } };
          return { ok: true, data: {} };
        },
      },
    });
    const res = await sendSlim(h, { type: "action", action: "compact" });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, { freed: 123, mode: "power" });
  });
});

describe("zen-slim baseline: idle policy", () => {
  const baseTabs = () => [
    tab(1, { active: true, url: "https://active.test/" }),
    tab(2, { discarded: true, url: "https://discarded.test/" }),
    tab(3, { pinned: true, url: "https://pinned.test/" }),
    tab(4, { audible: true, url: "https://audio.test/" }),
    tab(5, { url: "https://sub.blocked.test/", lastAccessed: NOW - 90 * MIN }),
    tab(6, { url: "https://eligible.test/article", lastAccessed: NOW - 90 * MIN }),
    tab(7, { url: "https://recent.test/", lastAccessed: NOW - 5 * MIN }),
    tab(8, { url: "https://sub.eligible2.test/", lastAccessed: NOW - 90 * MIN }),
    tab(9, { url: "https://notblocked.test/", lastAccessed: NOW - 90 * MIN }),
    tab(10, { url: "about:blank", lastAccessed: NOW - 90 * MIN }),
  ];

  test("default autoDiscardHidden=false never discards on idle tick", async () => {
    const h = await loadSlim({ tabs: baseTabs() });
    await fireTick(h);
    assert.deepEqual(flattenDiscards(h), [], "default-off must not discard");
  });

  test("idle tick discards only eligible tabs and honors protections + allowlist suffix", async () => {
    const h = await loadSlim({ tabs: baseTabs() });
    await setConfig(h, {
      enabled: true,
      autoDiscardHidden: true,
      idleHiddenMinutes: 30,
      protectPinned: true,
      protectAudible: true,
      allowlistHosts: ["blocked.test"],
    });
    await fireTick(h);
    const discarded = flattenDiscards(h);
    assert.deepEqual(discarded, [6, 8, 9], "only old, unprotected, non-allowlisted http tabs discarded");
    for (const id of [1, 2, 3, 4, 5, 7, 10]) {
      assert.ok(!discarded.includes(id), `tab ${id} must not be discarded`);
    }
  });

  test("disabled config or autoDiscardHidden=false suppresses idle discards", async () => {
    const h = await loadSlim({ tabs: baseTabs() });
    await setConfig(h, {
      enabled: false,
      autoDiscardHidden: true,
      idleHiddenMinutes: 30,
      allowlistHosts: ["blocked.test"],
    });
    await fireTick(h);
    assert.deepEqual(flattenDiscards(h), [], "enabled=false suppresses");
    await setConfig(h, { enabled: true, autoDiscardHidden: false });
    await fireTick(h);
    assert.deepEqual(flattenDiscards(h), [], "autoDiscardHidden=false suppresses");
  });

  test("protectPinned/protectAudible can be turned off to allow pinned/audible tabs", async () => {
    const h = await loadSlim({ tabs: baseTabs() });
    await setConfig(h, {
      enabled: true,
      autoDiscardHidden: true,
      idleHiddenMinutes: 30,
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
    await setConfig(h, {
      enabled: true,
      autoDiscardHidden: true,
      idleHiddenMinutes: 30,
      allowlistHosts: ["example.com"],
    });
    await fireTick(h);
    assert.deepEqual(flattenDiscards(h), [2], "only exact/subdomain allowlisted exempt");
  });

  test("idle alarm is only scheduled when auto-discard is enabled and no privileged APIs are used", async () => {
    const h = await loadSlim({ tabs: [tab(1, { active: true })] });
    assert.equal(h.alarmsCreated.length, 0, "default-off does not schedule idle alarm");
    await setConfig(h, { enabled: true, autoDiscardHidden: true, idleHiddenMinutes: 30 });
    assert.ok(h.alarmsCreated.length >= 1, "alarm created for idle tick when opted in");
    assert.ok(h.alarmsCreated.some((a) => typeof a.info.periodInMinutes === "number"), "periodic alarm");
    assert.ok(!h.accessedBrowserProps.includes("zenSlimEngine"), "baseline never touches experiment API");
    assert.ok(!h.accessedBrowserProps.includes("contentScripts"), "no content scripts");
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
    const cfg = await setConfig(h, { allowlistHosts: ["blocked.test"] });
    assert.equal(cfg.autoDiscardHidden, false, "manual action works with auto off");
    const res = await sendSlim(h, { type: "action", action: "freezeHidden" });
    assert.equal(res.ok, true);
    assert.deepEqual(flattenDiscards(h), [2, 6], "all eligible non-active tabs; tab.hidden ignored");
    assert.ok(res.data, "data present");
    assert.equal(res.data.freed, 2, "freed reports number of tabs frozen");
    assert.equal(res.data.mode, "basic");
    const st = await sendSlim(h, { type: "getState" });
    assert.equal(st.data.tabs.sleeping, 3, "previous + newly discarded");
    assert.ok(st.data.lastAction, "lastAction populated");
    assert.equal(typeof st.data.lastAction.kind, "string");
    assert.equal(st.data.lastAction.freed, 2);
    assert.equal(typeof st.data.lastAction.at, "number");
  });

  test("freezeOther is a legacy alias for the same background-tab eligibility", async () => {
    const h = await loadSlim({ tabs: freezeTabs() });
    await setConfig(h, { allowlistHosts: ["blocked.test"] });
    const res = await sendSlim(h, { type: "action", action: "freezeOther" });
    assert.equal(res.ok, true);
    assert.deepEqual(flattenDiscards(h), [2, 6], "visible background tab included; protected excluded");
    assert.equal(res.data.freed, 2);
    assert.equal(res.data.mode, "basic");
  });

  test("manual freeze respects protectPinned=false / protectAudible=false", async () => {
    const h = await loadSlim({ tabs: freezeTabs() });
    await setConfig(h, { protectPinned: false, protectAudible: false, allowlistHosts: ["blocked.test"] });
    const res = await sendSlim(h, { type: "action", action: "freezeHidden" });
    assert.equal(res.ok, true);
    assert.deepEqual(flattenDiscards(h), [2, 3, 4, 6], "unprotected non-active background tabs discarded");
  });

  test("freeze actions never discard active or already-discarded tabs", async () => {
    const h = await loadSlim({ tabs: freezeTabs() });
    const r1 = await sendSlim(h, { type: "action", action: "freezeOther" });
    assert.equal(r1.ok, true);
    const d = flattenDiscards(h);
    assert.ok(!d.includes(1), "active tab never discarded");
    assert.ok(!d.includes(7), "already-discarded tab not re-discarded");
    // Second call shouldn't re-discard either (already discarded are skipped).
    const before = h.tabsDiscardCalls.length;
    const r2 = await sendSlim(h, { type: "action", action: "freezeOther" });
    assert.equal(r2.ok, true);
    assert.equal(r2.data.freed, 0);
    assert.equal(h.tabsDiscardCalls.length, before, "no discard call when nothing eligible");
  });
});

describe("zen-slim baseline popup", () => {
  function basicState(over = {}) {
    const config = {
      schema: 2,
      enabled: true,
      autoDiscardHidden: false,
      idleHiddenMinutes: 60,
      protectPinned: true,
      protectAudible: true,
      allowlistHosts: [],
      ...(over.config || {}),
    };
    return {
      mode: "basic",
      config,
      tabs: { total: 5, sleeping: 2, eligible: 1 },
      power: { available: false, connected: false, error: null, memory: null },
      lastAction: null,
      ...over,
      ...(over.config ? { config } : {}),
    };
  }

  async function withSlimPopup({ handler, state, clock } = {}) {
    const current = state || basicState();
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
        if (msg.type === "getState" || msg.type === "retry") {
          return { ok: true, data: current };
        }
        if (msg.type === "updateConfig") {
          current.config = { ...current.config, ...(msg.patch || {}) };
          return { ok: true, data: { config: current.config } };
        }
        if (msg.type === "action") {
          const freed = msg.action === "freezeHidden" ? 1 : 2;
          current.lastAction = { kind: msg.action, freed, at: 12345 };
          return { ok: true, data: { freed, mode: current.mode } };
        }
        return { ok: true, data: {} };
      },
    });
    await h.loadPopup(SLIM_EXT);
    return { h, messages, state: current };
  }

  function findControl(h, rx) {
    for (const l of h.document.querySelectorAll("label")) {
      if (!rx.test(l.textContent) && !rx.test(l.getAttribute("aria-label") || "")) continue;
      const forId = l.getAttribute("for");
      if (forId) {
        const target = h.$(forId);
        if (target && /^(input|textarea|select)$/i.test(target.localName)) return target;
      }
      const nested = l.querySelector("input,textarea,select");
      if (nested) return nested;
    }
    for (const c of h.document.querySelectorAll("input,textarea,select")) {
      const label = c.getAttribute("aria-label") || c.getAttribute("placeholder") || "";
      if (rx.test(label)) return c;
    }
    return null;
  }

  test("basic mode shows Basic mode and hides memory gauge/numbers", async () => {
    const { h } = await withSlimPopup();
    const text = h.visibleText();
    assert.match(text, /Basic mode/i);
    assert.match(text, /Freeze background tabs/i);
    assert.doesNotMatch(text, /Freeze hidden tabs/i);
    assert.doesNotMatch(text, /Freeze other tabs/i);
    assert.equal(h.$("freeze-other"), null, "no legacy #freeze-other control");
    const primary = h.$("freeze-hidden");
    assert.ok(primary, "#freeze-hidden exists");
    assert.equal(primary.textContent.trim(), "Freeze background tabs");
    assert.ok(primary.classList.contains("primary"), "freeze button is primary");
    assert.doesNotMatch(text, /Memory manager active/i);
    assert.doesNotMatch(text, /\b(PSS|Procs|MiB|GiB)\b/i, "no memory numbers in basic mode");
    assert.doesNotMatch(text, /Measuring memory|Zen PSS/i);
    const compact = h.buttonByText(/compact memory|compact RAM/i);
    if (compact) {
      assert.ok(compact.hidden || compact.disabled || compact.closest("[hidden]"), "compact control must not be active UI");
    }
    for (const id of ["power-section", "compact-row"]) {
      const node = h.$(id);
      if (node) assert.equal(node.hidden, true, `#${id} must be hidden in basic mode`);
    }
    assert.equal(h.errors.length, 0, `popup errors: ${h.errors.map(String).join("; ")}`);
  });

  test("basic mode freeze button sends freezeHidden action and shows background-tab toast", async () => {
    const { h, messages } = await withSlimPopup();
    const backgroundBtn = h.buttonByText(/Freeze background tabs/i) || h.$("freeze-hidden");
    assert.ok(backgroundBtn, "Freeze background tabs button");
    assert.equal(h.$("freeze-other"), null, "no Freeze other tabs button");
    h.click(backgroundBtn);
    await h.flush();
    await h.flush();
    assert.ok(
      messages.some((m) => m.type === "action" && m.action === "freezeHidden"),
      "freezeHidden action sent"
    );
    assert.ok(!messages.some((m) => m.type === "action" && m.action === "freezeOther"), "no freezeOther sent");
    assert.match(h.$("footer").textContent, /background tab/i);
    assert.equal(h.errors.length, 0);
  });

  test("settings save sends updateConfig without overwriting unrelated fields", async () => {
    const state = basicState({
      config: {
        autoDiscardHidden: false,
        idleHiddenMinutes: 60,
        protectPinned: true,
        protectAudible: false,
        allowlistHosts: ["keep.test"],
      },
    });
    const { h, messages } = await withSlimPopup({ state });
    const autoToggle =
      h.$("auto-discard") ||
      h.$("autoDiscardHidden") ||
      findControl(h, /sleep hidden tabs/i);
    assert.ok(autoToggle, "autoDiscardHidden toggle exists");
    assert.equal(autoToggle.checked, false, "off by default");
    const minutes = h.$("idle-minutes") || findControl(h, /idle minutes/i) || h.document.querySelector('input[type="number"]');
    assert.ok(minutes, "idle minutes input exists");
    const allowlist = h.document.querySelector("textarea") || findControl(h, /allowlist|keep awake/i);
    assert.ok(allowlist, "allowlist control exists");

    // Edit minutes and allowlist while focused; a background refresh must not overwrite edits.
    minutes.focus();
    h.setValue(minutes, "45", { fire: false });
    h.fire(minutes, "input");
    allowlist.value = "keep.test\nadded.test";
    h.fire(allowlist, "input");
    await h.fireStorageChanged({ config: { ...state.config, idleHiddenMinutes: 60 } });
    h.window.dispatchEvent({ type: "focus" });
    h.clock.tick(500);
    await h.flush();
    assert.equal(String(minutes.value), "45", "unsaved minutes edit preserved across refresh");
    assert.equal(allowlist.value, "keep.test\nadded.test", "unsaved allowlist edit preserved");

    // Toggle auto-discard on and save (or let auto-apply fire if no save button).
    h.setChecked(autoToggle, true);
    await h.flush();
    const saveBtn = h.$("save") || h.buttonByText(/^Save/i);
    if (saveBtn && !saveBtn.hidden && !saveBtn.disabled) {
      h.click(saveBtn);
      await h.flush();
      await h.flush();
    } else {
      h.fire(allowlist, "change");
      await h.flush();
      await h.flush();
    }
    const saves = messages.filter((m) => m.type === "updateConfig");
    assert.ok(saves.length >= 1, "updateConfig sent on save");
    const patch = saves.at(-1).patch;
    assert.ok(patch && typeof patch === "object");
    assert.equal(patch.autoDiscardHidden, true, "autoDiscardHidden saved");
    assert.equal(Number(patch.idleHiddenMinutes), 45, "idle minutes saved");
    assert.equal(patch.protectAudible, false, "unrelated protectAudible preserved");
    assert.ok(Array.isArray(patch.allowlistHosts));
    assert.ok(patch.allowlistHosts.includes("keep.test") && patch.allowlistHosts.includes("added.test"));
    assert.equal(h.errors.length, 0, `popup errors: ${h.errors.map(String).join("; ")}`);
  });

  test("settings expose protect pinned, protect audible and allowlist controls", async () => {
    const { h } = await withSlimPopup();
    const pinned = h.$("protect-pinned") || findControl(h, /protect pinned/i);
    assert.ok(pinned, "protect pinned control");
    const audible = h.$("protect-audible") || findControl(h, /protect audible/i);
    assert.ok(audible, "protect audible control");
    const allow = h.$("allowlist") || h.document.querySelector("textarea") || findControl(h, /allowlist|keep awake/i);
    assert.ok(allow, "allowlist control");
    assert.match(h.document.body.textContent, /Sleep hidden tabs after/i);
  });

  test("engine_unavailable shows basic mode + banner, never Memory manager active", async () => {
    const state = basicState({
      mode: "basic",
      power: { available: false, connected: false, error: "engine_unavailable", memory: null },
    });
    const { h } = await withSlimPopup({ state });
    const text = h.visibleText();
    assert.match(text, /Basic mode/i);
    assert.match(text, /Power engine unavailable — running in basic mode\./);
    assert.doesNotMatch(text, /Memory manager active/i);
    assert.equal(h.$("power-section").hidden, true);
    assert.equal(h.$("compact-row").hidden, true);
    assert.doesNotMatch(text, /\b(PSS|Procs|MiB|GiB)\b/i);
    assert.equal(h.errors.length, 0);
  });

  test("popup handles failed getState envelope without uncaught errors or fake gauge", async () => {
    const { h } = await withSlimPopup({
      handler: (msg) => {
        if (msg.type === "getState") {
          return { ok: false, error: { code: "transport", message: "background unavailable" } };
        }
        return undefined;
      },
    });
    const text = h.visibleText();
    assert.doesNotMatch(text, /\b(PSS|Procs|MiB|GiB)\b/i, "no fake memory numbers on error");
    assert.ok(h.errors.length === 0 || h.errors.every((e) => /transport|unavailable/.test(String(e))));
  });
});
