import test, { describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import vm from "node:vm";
import {
  SLIM_POWER_EXT,
  readText,
  readJson,
  listFiles,
  clone,
  loadPowerBackground,
} from "./harness.mjs";

const NOW = 1_700_000_000_000;
const MIN = 60 * 1000;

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

function makeHost(initialMemory, mutate = () => {}) {
  const memRef = {
    browser_pss_mib: 800,
    avail_mib: 4096,
    total_mib: 8192,
    pressure_some_avg10: 0.5,
    processes: 12,
    ...initialMemory,
  };
  return {
    memRef,
    handler(msg) {
      if (!msg || typeof msg !== "object") return { ok: false, error: "bad request" };
      if (msg.cmd === "ping") return { ok: true, pong: true };
      if (msg.cmd === "memory") return { ok: true, ...clone(memRef) };
      if (msg.cmd === "minimized") return { ok: true, memory: clone(memRef) };
      return { ok: true, ...clone(memRef) };
    },
  };
}

function makeEngine() {
  const calls = { minimize: 0 };
  return {
    calls,
    api: {
      async minimizeMemory() {
        calls.minimize++;
        return { ok: true, elapsed_ms: 4, dropped_preload: true };
      },
      async getTabDetails() {
        return [];
      },
    },
  };
}

function flattenDiscards(h) {
  const ids = [];
  for (const call of h.tabsDiscardCalls) {
    if (Array.isArray(call)) {
      for (const x of call) {
        if (Array.isArray(x)) ids.push(...x);
        else ids.push(x);
      }
    } else ids.push(call);
  }
  return [...new Set(ids)].sort((a, b) => a - b);
}

async function loadPower(opts = {}) {
  const engine = opts.engine || makeEngine();
  const host = opts.host || makeHost();
  const h = await loadPowerBackground({
    tabs: opts.tabs || [],
    storage: opts.storage,
    nativeHost: host,
    ...(opts.noEngine ? {} : { zenSlimEngine: engine.api }),
    externalHandlers: opts.externalHandlers,
    extensionId: "zen-slim-power@neonbrowser.org",
    ...opts.extra,
  });
  // The experiment API reports per-tab privacy metadata; derive it from the
  // harness tab set unless a test supplied its own getTabDetails.
  const tabsRef = h.tabs;
  engine.api.getTabDetails = async () =>
    tabsRef.map((t) => ({
      id: t.id,
      is_discarded: Boolean(t.discarded),
      in_active_workspace: !t.hidden,
      is_split: false,
      is_glance: false,
      is_empty_tab: false,
      is_pip: false,
      is_essential: false,
      has_webrtc: false,
      has_before_unload: false,
    }));
  await h.flush();
  h._host = host;
  h._engine = engine;
  return h;
}

async function sendPower(h, msg, { maxMs = 1000, stepMs = 25 } = {}) {
  const p = h.sendExternalMessage(msg);
  let done = false;
  let value;
  let error;
  p.then(
    (v) => { done = true; value = v; },
    (e) => { done = true; error = e; }
  );
  let elapsed = 0;
  while (!done && elapsed <= maxMs) {
    await h.flush(3);
    if (done) break;
    h.clock.tick(stepMs);
    elapsed += stepMs;
  }
  await h.flush(3);
  if (!done) throw new Error(`power message timed out: ${JSON.stringify(msg)}`);
  if (error) throw error;
  return value;
}

describe("zen-slim power companion: manifest and artifacts", () => {
  test("manifest declares power id, experiment_apis and nativeMessaging", () => {
    const manifest = readJson(path.join(SLIM_POWER_EXT, "manifest.json"));
    assert.equal(
      manifest.browser_specific_settings?.gecko?.id,
      "zen-slim-power@neonbrowser.org",
      "power companion extension id"
    );
    assert.ok(manifest.experiment_apis && typeof manifest.experiment_apis === "object", "experiment_apis declared");
    const api = manifest.experiment_apis.zenSlimEngine;
    assert.ok(api, "zenSlimEngine experiment API declared");
    assert.ok(api.schema && fs.existsSync(path.join(SLIM_POWER_EXT, api.schema)), "schema file exists");
    const parentScript = api.parent?.script;
    assert.ok(parentScript && fs.existsSync(path.join(SLIM_POWER_EXT, parentScript)), "parent script exists");
    assert.ok(api.parent?.paths?.flat().includes("zenSlimEngine"), "exposes zenSlimEngine");
    const perms = manifest.permissions || [];
    for (const p of ["tabs", "storage", "alarms", "nativeMessaging"]) {
      assert.ok(perms.includes(p), `permission ${p}`);
    }
    assert.ok(manifest.background?.scripts?.includes("background.js"), "background script");
    assert.ok(fs.existsSync(path.join(SLIM_POWER_EXT, "background.js")), "background.js exists");
    const files = listFiles(SLIM_POWER_EXT);
    assert.ok(files.some((f) => f.startsWith("experiment-apis/")), "experiment-apis files present in power ext");
  });

  test("power popup artifacts, if present, are wired without inline script", () => {
    const manifest = readJson(path.join(SLIM_POWER_EXT, "manifest.json"));
    const popupHtml = path.join(SLIM_POWER_EXT, "popup.html");
    if (!fs.existsSync(popupHtml)) {
      const declared = manifest.browser_action?.default_popup || manifest.page_action?.default_popup;
      if (declared) assert.ok(fs.existsSync(path.join(SLIM_POWER_EXT, declared)), "declared popup exists");
      return;
    }
    const html = readText(popupHtml);
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    for (const m of scripts) {
      assert.match(m[1], /\bsrc\s*=\s*["'][^"']+["']/i, "power popup script external");
      assert.equal(m[2].trim(), "", "no inline script in power popup");
    }
    assert.ok(!/\son[a-z]+\s*=/i.test(html), "no inline handlers in power popup");
    if (scripts.length) {
      const src = scripts[0][1].match(/\bsrc\s*=\s*["']([^"']+)["']/i)[1];
      assert.ok(fs.existsSync(path.join(SLIM_POWER_EXT, src)), "popup script exists");
    }
  });
});

describe("zen-slim power companion: external messages and native host", () => {
  test("powerState reports real memory from native host in envelope", async () => {
    const host = makeHost({ browser_pss_mib: 1111, avail_mib: 2222, total_mib: 3333, processes: 44, pressure_some_avg10: 0.2 });
    const h = await loadPower({ host, tabs: [tab(1, { active: true })] });
    const res = await sendPower(h, { type: "powerState" });
    assert.equal(res && res.ok, true, `powerState envelope: ${JSON.stringify(res)}`);
    const d = res.data;
    assert.equal(d.connected, true);
    assert.equal(d.error, null);
    assert.ok(d.memory, "memory object present");
    assert.equal(d.memory.browserPssMib, 1111);
    assert.equal(d.memory.availMib, 2222);
    assert.equal(d.memory.totalMib, 3333);
    assert.equal(d.memory.processes, 44);
    // Native host contact happened through connectNative or sendNativeMessage.
    assert.ok(h.nativeMessagesAll.length >= 1, "native host received messages");
    assert.ok(
      h.nativeMessagesAll.some((m) => m.cmd === "memory" || m.cmd === "ping"),
      "native host ping/memory command used"
    );
  });

  test("native host disconnect clears memory and connected=false (no stale values)", async () => {
    const host = makeHost({ browser_pss_mib: 999, avail_mib: 1500, total_mib: 8192, processes: 20 });
    const h = await loadPower({ host, tabs: [tab(1, { active: true })] });
    let res = await sendPower(h, { type: "powerState" });
    assert.equal(res.ok, true);
    assert.equal(res.data.connected, true);
    assert.ok(res.data.memory && res.data.memory.browserPssMib === 999);

    h.disconnectNative();
    await h.flush();
    // Make the host unavailable so the next query cannot silently reconnect with stale data.
    h.nativeHost = null;
    res = await sendPower(h, { type: "powerState" });
    assert.equal(res && res.ok, true, "powerState still answers after host loss");
    assert.equal(res.data.connected, false, "connected false after disconnect");
    assert.equal(res.data.memory, null, "stale memory cleared");
  });

  test("powerState reports disconnected cleanly when native host is missing", async () => {
    const h = await loadPower({ host: {}, tabs: [tab(1, { active: true })] });
    const res = await sendPower(h, { type: "powerState" });
    assert.equal(res && res.ok, true, "powerState still answers without host");
    assert.equal(res.data.connected, false);
    assert.equal(res.data.memory, null, "no stale or fabricated memory");
    assert.ok(res.data.error === null || typeof res.data.error === "string");
  });

  test("powerCompact invokes experiment minimizeMemory and returns freed number", async () => {
    const h = await loadPower({ tabs: [tab(1, { active: true })] });
    const res = await sendPower(h, { type: "powerCompact" });
    assert.equal(res && res.ok, true, `powerCompact envelope: ${JSON.stringify(res)}`);
    assert.equal(typeof res.data.freed, "number");
    assert.ok(Number.isFinite(res.data.freed) && res.data.freed >= 0);
    assert.ok(h._engine.calls.minimize >= 1, "privileged minimizeMemory called");
    assert.deepEqual(flattenDiscards(h), [], "compact does not discard tabs");
  });

  test("healthy RAM -> powerPressureDiscard discards nothing (freed 0)", async () => {
    const host = makeHost({ browser_pss_mib: 800, avail_mib: 4096, total_mib: 8192, processes: 8 });
    const h = await loadPower({
      host,
      tabs: [
        tab(1, { active: true }),
        tab(2, { url: "https://work.test/page" }),
        tab(3, { url: "https://news.test/page", hidden: true }),
      ],
    });
    const res = await sendPower(h, {
      type: "powerPressureDiscard",
      config: {
        pssCeilingMib: 1200,
        minAvailRamMib: 2048,
        protectPinned: true,
        protectAudible: true,
        allowlistHosts: [],
      },
    });
    assert.equal(res && res.ok, true, `pressure response: ${JSON.stringify(res)}`);
    assert.equal(res.data.freed, 0, "healthy RAM frees 0");
    assert.deepEqual(flattenDiscards(h), [], "no tabs discarded on healthy RAM");
  });

  test("over pss ceiling discards only eligible tabs respecting protections and allowlist", async () => {
    const host = makeHost({ browser_pss_mib: 2000, avail_mib: 4096, total_mib: 8192, processes: 18 });
    const h = await loadPower({
      host,
      tabs: [
        tab(1, { active: true, url: "https://active.test/" }),
        tab(2, { pinned: true, url: "https://pinned.test/" }),
        tab(3, { audible: true, url: "https://audio.test/" }),
        tab(4, { url: "https://sub.blocked.test/page" }),
        tab(5, { url: "https://work.test/page" }),
        tab(6, { url: "https://news.test/story", hidden: true }),
        tab(7, { discarded: true, url: "https://already.test/" }),
        tab(8, { url: "about:blank" }),
      ],
    });
    const res = await sendPower(h, {
      type: "powerPressureDiscard",
      config: {
        pssCeilingMib: 1200,
        minAvailRamMib: 2048,
        protectPinned: true,
        protectAudible: true,
        allowlistHosts: ["blocked.test"],
      },
    });
    assert.equal(res && res.ok, true, `pressure response: ${JSON.stringify(res)}`);
    assert.deepEqual(flattenDiscards(h), [5, 6], "only eligible ordinary background tabs discarded");
    assert.equal(res.data.freed, 2, "freed reports discarded tab count");
    assert.ok(res.data.memory && typeof res.data.memory === "object", "memory included in response");
    assert.equal(res.data.memory.browserPssMib, 2000);
  });

  test("low available RAM triggers pressure discard even below pss ceiling", async () => {
    const host = makeHost({ browser_pss_mib: 700, avail_mib: 512, total_mib: 8192, processes: 15 });
    const h = await loadPower({
      host,
      tabs: [
        tab(1, { active: true }),
        tab(2, { url: "https://one.test/" }),
        tab(3, { url: "https://two.test/", pinned: true }),
      ],
    });
    const res = await sendPower(h, {
      type: "powerPressureDiscard",
      config: {
        pssCeilingMib: 1200,
        minAvailRamMib: 2048,
        protectPinned: true,
        protectAudible: true,
        allowlistHosts: [],
      },
    });
    assert.equal(res && res.ok, true, `pressure response: ${JSON.stringify(res)}`);
    assert.deepEqual(flattenDiscards(h), [2], "low avail triggers discard of eligible only");
    assert.equal(res.data.freed, 1);
  });

  test("pressure discard with protect flags off includes pinned/audible; no eligible -> freed 0", async () => {
    const host = makeHost({ browser_pss_mib: 2500, avail_mib: 512, total_mib: 8192, processes: 25 });
    const h = await loadPower({
      host,
      tabs: [
        tab(1, { active: true }),
        tab(2, { pinned: true, url: "https://pinned.test/" }),
        tab(3, { audible: true, url: "https://audio.test/" }),
      ],
    });
    const res = await sendPower(h, {
      type: "powerPressureDiscard",
      config: {
        pssCeilingMib: 1200,
        minAvailRamMib: 2048,
        protectPinned: false,
        protectAudible: false,
        allowlistHosts: [],
      },
    });
    assert.equal(res && res.ok, true);
    assert.deepEqual(flattenDiscards(h), [2, 3]);
    assert.equal(res.data.freed, 2);

    const h2 = await loadPower({
      host,
      tabs: [tab(1, { active: true }), tab(2, { discarded: true })],
    });
    const res2 = await sendPower(h2, {
      type: "powerPressureDiscard",
      config: {
        pssCeilingMib: 1200,
        minAvailRamMib: 2048,
        protectPinned: true,
        protectAudible: true,
        allowlistHosts: [],
      },
    });
    assert.equal(res2 && res2.ok, true);
    assert.equal(res2.data.freed, 0);
  });

  test("no URLs/titles/page content are sent to the native host or logged", async () => {
    const secretUrl = "https://secret-bank.example/private/path?token=TOPSECRET123";
    const secretTitle = "Private Banking Page";
    const host = makeHost({ browser_pss_mib: 2500, avail_mib: 256, total_mib: 8192, processes: 30 });
    const h = await loadPower({
      host,
      tabs: [
        tab(1, { active: true, url: secretUrl, title: secretTitle }),
        tab(2, { url: secretUrl, title: secretTitle }),
        tab(3, { url: "https://second.example/other", title: "Second Tab" }),
      ],
    });
    await sendPower(h, { type: "powerState" });
    await sendPower(h, { type: "powerCompact" });
    await sendPower(h, {
      type: "powerPressureDiscard",
      config: {
        pssCeilingMib: 1200,
        minAvailRamMib: 2048,
        protectPinned: true,
        protectAudible: true,
        allowlistHosts: [],
      },
    });
    const sent = JSON.stringify(h.nativeMessagesAll);
    for (const secret of ["secret-bank.example", "private/path", "TOPSECRET123", "Private Banking Page", "https://", "second.example", "Second Tab"]) {
      assert.ok(!sent.includes(secret), `native host message leaked ${secret}: ${sent}`);
    }
    // Recursively reject obvious url/title/tab keys in host messages.
    const badKeys = new Set(["url", "title", "tabs", "page_url", "pageUrl", "favIconUrl"]);
    const walk = (v) => {
      if (!v || typeof v !== "object") return;
      for (const [k, val] of Object.entries(v)) {
        assert.ok(!badKeys.has(k), `native host message contains forbidden key ${k}: ${sent}`);
        walk(val);
      }
    };
    walk(h.nativeMessagesAll);
    const logs = JSON.stringify([...(h.consoleLogs || []), ...(h.consoleWarns || []), ...(h.consoleErrors || [])]);
    for (const secret of ["secret-bank.example", "TOPSECRET123", "Private Banking Page"]) {
      assert.ok(!logs.includes(secret), `logs leaked ${secret}: ${logs}`);
    }
    assert.ok(h.nativeMessagesAll.length >= 1, "host actually contacted");
  });

  test("powerPressureDiscard returns error envelope if memory is unavailable", async () => {
    const h = await loadPower({ tabs: [tab(1, { active: true }), tab(2, { url: "https://work.test/" })] });
    h.nativeHost = null;
    h.disconnectNative();
    await h.flush();
    const res = await sendPower(h, {
      type: "powerPressureDiscard",
      config: {
        pssCeilingMib: 1200,
        minAvailRamMib: 2048,
        protectPinned: true,
        protectAudible: true,
        allowlistHosts: [],
      },
    });
    if (res && res.ok === true) {
      assert.equal(res.data.freed, 0, "no memory -> cannot prove pressure -> no discards");
      assert.deepEqual(flattenDiscards(h), []);
    } else {
      assert.equal(res.ok, false);
      assert.equal(typeof res.error.code, "string");
      assert.equal(typeof res.error.message, "string");
    }
  });

  test("power tick pulls baseline policy via powerPolicyRequest and enforces it", async () => {
    const policyRequests = [];
    const host = makeHost({ browser_pss_mib: 2000, avail_mib: 4096, total_mib: 8192, processes: 18 });
    const h = await loadPower({
      host,
      tabs: [
        tab(1, { active: true, url: "https://active.test/" }),
        tab(2, { pinned: true, url: "https://pinned.test/" }),
        tab(3, { audible: true, url: "https://audio.test/" }),
        tab(4, { url: "https://sub.blocked.test/page" }),
        tab(5, { url: "https://work.test/page" }),
        tab(6, { url: "https://news.test/story" }),
      ],
      externalHandlers: {
        "zen-slim@neonbrowser.org": async (msg) => {
          policyRequests.push(clone(msg));
          if (msg.type === "powerPolicyRequest") {
            return {
              ok: true,
              data: {
                config: {
                  schema: 2,
                  enabled: true,
                  autoDiscardHidden: false,
                  idleHiddenMinutes: 60,
                  protectPinned: true,
                  protectAudible: true,
                  allowlistHosts: ["blocked.test"],
                },
              },
            };
          }
          return { ok: false, error: { code: "unknown", message: "unexpected" } };
        },
      },
    });
    await h.fireAlarm("zen-slim-power-tick");
    await h.flush(6);
    assert.ok(policyRequests.length >= 1, "power tick requested baseline policy");
    assert.equal(policyRequests[0].type, "powerPolicyRequest");
    assert.deepEqual(
      flattenDiscards(h),
      [5, 6],
      "tick discards only eligible tabs after honoring pulled pinned/audible/allowlist policy"
    );
  });

  test("power tick discards nothing when baseline policy is unavailable", async () => {
    const host = makeHost({ browser_pss_mib: 2500, avail_mib: 512, total_mib: 8192, processes: 20 });
    const h = await loadPower({
      host,
      tabs: [tab(1, { active: true }), tab(2, { url: "https://work.test/" }), tab(3, { url: "https://news.test/" })],
      externalHandlers: {
        "zen-slim@neonbrowser.org": async () => ({
          ok: false,
          error: { code: "unavailable", message: "baseline offline" },
        }),
      },
    });
    await h.fireAlarm("zen-slim-power-tick");
    await h.flush(6);
    assert.deepEqual(flattenDiscards(h), [], "no discard when baseline policy cannot be obtained");
  });

  test("power tick discards nothing when baseline config.enabled is false", async () => {
    const policyRequests = [];
    const host = makeHost({ browser_pss_mib: 2500, avail_mib: 512, total_mib: 8192, processes: 20 });
    const h = await loadPower({
      host,
      tabs: [tab(1, { active: true }), tab(2, { url: "https://work.test/" })],
      externalHandlers: {
        "zen-slim@neonbrowser.org": async (msg) => {
          policyRequests.push(clone(msg));
          return {
            ok: true,
            data: { config: { enabled: false, protectPinned: true, protectAudible: true, allowlistHosts: [] } },
          };
        },
      },
    });
    await h.fireAlarm("zen-slim-power-tick");
    await h.flush(6);
    assert.deepEqual(flattenDiscards(h), [], "disabled baseline suppresses power tick discards");
  });

  test("powerPolicy push is handled, normalized, and used as fallback when pull fails", async () => {
    const host = makeHost({ browser_pss_mib: 2200, avail_mib: 4096, total_mib: 8192, processes: 16 });
    const h = await loadPower({
      host,
      tabs: [
        tab(1, { active: true }),
        tab(2, { pinned: true, url: "https://pinned.test/" }),
        tab(3, { url: "https://sub.keep.test/" }),
        tab(4, { url: "https://work.test/" }),
      ],
      externalHandlers: {
        "zen-slim@neonbrowser.org": async () => ({
          ok: false,
          error: { code: "unavailable", message: "pull refused" },
        }),
      },
    });
    const push = await sendPower(h, {
      type: "powerPolicy",
      config: {
        enabled: true,
        protectPinned: true,
        protectAudible: false,
        allowlistHosts: ["KEEP.test"],
      },
    });
    assert.equal(push && push.ok, true, `powerPolicy push envelope: ${JSON.stringify(push)}`);
    assert.equal(push.data.config.enabled, true);
    assert.equal(push.data.config.protectAudible, false);
    assert.deepEqual(push.data.config.allowlistHosts, ["keep.test"]);
    await h.fireAlarm("zen-slim-power-tick");
    await h.flush(6);
    assert.deepEqual(flattenDiscards(h), [4], "tick falls back to pushed policy: pinned+allowlisted protected");

    const forbidden = await h.sendExternalMessage(
      { type: "powerPolicy", config: { enabled: false } },
      { id: "evil@example.org" }
    );
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.error.code, "forbidden");
  });

  test("missing experiment API returns engine_unavailable and never discards", async () => {
    const host = makeHost({ browser_pss_mib: 3000, avail_mib: 128, total_mib: 8192, processes: 25 });
    const h = await loadPower({
      noEngine: true,
      host,
      tabs: [tab(1, { active: true }), tab(2, { url: "https://work.test/" })],
      externalHandlers: {
        "zen-slim@neonbrowser.org": async () => ({
          ok: true,
          data: { config: { enabled: true, protectPinned: true, protectAudible: true, allowlistHosts: [] } },
        }),
      },
    });
    const st = await sendPower(h, { type: "powerState" });
    assert.equal(st.ok, true);
    assert.deepEqual(st.data, { connected: false, error: "engine_unavailable", memory: null });
    const compact = await sendPower(h, { type: "powerCompact" });
    assert.equal(compact.ok, false);
    assert.equal(compact.error.code, "engine_unavailable");
    const press = await sendPower(h, {
      type: "powerPressureDiscard",
      config: {
        pssCeilingMib: 1200,
        minAvailRamMib: 2048,
        protectPinned: true,
        protectAudible: true,
        allowlistHosts: [],
      },
    });
    assert.equal(press && press.ok, true);
    assert.equal(press.data.freed, 0);
    assert.deepEqual(flattenDiscards(h), []);
    assert.equal(h.runtimeConnectNativeCalls.length, 0, "no native host connection without experiment API");
    await h.fireAlarm("zen-slim-power-tick");
    await h.flush(4);
    assert.deepEqual(flattenDiscards(h), [], "tick never discards with engine unavailable");
  });

  test("powerConfig storage requires finite positive numbers and strict booleans", async () => {
    const baselinePolicy = async (msg) => {
      assert.equal(msg.type, "powerPolicyRequest");
      return {
        ok: true,
        data: { config: { enabled: true, protectPinned: true, protectAudible: true, allowlistHosts: [] } },
      };
    };
    // Valid numeric ceiling 5000 > 2000 PSS => healthy, no discards.
    let h = await loadPower({
      host: makeHost({ browser_pss_mib: 2000, avail_mib: 4096, total_mib: 8192, processes: 12 }),
      storage: { powerConfig: { schema: 1, enabled: true, pssCeilingMib: 5000, minAvailRamMib: 2048 } },
      tabs: [tab(1, { active: true }), tab(2, { url: "https://work.test/" })],
      externalHandlers: { "zen-slim@neonbrowser.org": baselinePolicy },
    });
    await h.fireAlarm("zen-slim-power-tick");
    await h.flush(6);
    assert.deepEqual(flattenDiscards(h), [], "valid high ceiling keeps RAM healthy");

    // String threshold must be rejected (fallback default 1200) => 2000 PSS is pressure.
    h = await loadPower({
      host: makeHost({ browser_pss_mib: 2000, avail_mib: 4096, total_mib: 8192, processes: 12 }),
      storage: { powerConfig: { schema: 1, enabled: "yes", pssCeilingMib: "5000", minAvailRamMib: "100000" } },
      tabs: [tab(1, { active: true }), tab(2, { url: "https://work.test/" })],
      externalHandlers: { "zen-slim@neonbrowser.org": baselinePolicy },
    });
    await h.fireAlarm("zen-slim-power-tick");
    await h.flush(6);
    assert.deepEqual(
      flattenDiscards(h),
      [2],
      "invalid string thresholds/enabled ignored to safe defaults (enabled true, ceiling 1200)"
    );

    // Explicit boolean enabled:false disables tick.
    h = await loadPower({
      host: makeHost({ browser_pss_mib: 3000, avail_mib: 128, total_mib: 8192, processes: 20 }),
      storage: { powerConfig: { schema: 1, enabled: false, pssCeilingMib: 100, minAvailRamMib: 100000 } },
      tabs: [tab(1, { active: true }), tab(2, { url: "https://work.test/" })],
      externalHandlers: { "zen-slim@neonbrowser.org": baselinePolicy },
    });
    await h.fireAlarm("zen-slim-power-tick");
    await h.flush(6);
    assert.deepEqual(flattenDiscards(h), [], "enabled:false disables power tick");
  });

});

describe("zen-slim power experiment API: split-view detection", () => {
  function loadExperimentEngine(tabs) {
    const src = readText(path.join(SLIM_POWER_EXT, "experiment-apis", "zenSlimEngine.js"));
    const win = {
      closed: false,
      gZenWorkspaces: { activeWorkspace: "ws1", allStoredTabs: tabs },
    };
    const ctx = {
      ExtensionAPI: class {},
      ChromeUtils: { importESModule: () => ({}) },
      Services: {
        wm: {
          getEnumerator(kind) {
            let served = false;
            return {
              hasMoreElements: () => !served,
              getNext: () => {
                served = true;
                return win;
              },
            };
          },
        },
      },
      Cc: {},
      Ci: {},
      console,
      Date,
      URL,
      setTimeout,
      clearTimeout,
      Number,
      String,
      Boolean,
      Array,
      Object,
      Set,
      Map,
      Error,
      JSON,
    };
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(src, ctx, { filename: "zenSlimEngine.js" });
    return ctx.zenSlimEngine;
  }

  function makeEngineTab(id, { containerAttr = null, splitQuery = [] } = {}) {
    const container = containerAttr === null
      ? { getAttribute: () => null }
      : { getAttribute: (name) => (name === "zen-split" ? containerAttr : null) };
    const linkedBrowser = {
      closest(selector) {
        return selector === ".browserSidebarContainer" ? container : null;
      },
      querySelectorAll(selector) {
        return selector === ".browserSidebarContainer[zen-split]" ? splitQuery : [];
      },
      hasBeforeUnload: false,
      browsingContext: null,
      pictureinpicture: false,
    };
    return {
      tabId: id,
      linkedPanel: {},
      linkedBrowser,
      getAttribute(name) {
        return name === "zen-workspace-id" ? "ws1" : null;
      },
      hasAttribute() {
        return false;
      },
      querySelectorAll(selector) {
        return selector === ".browserSidebarContainer[zen-split]" ? splitQuery : [];
      },
      pictureinpicture: false,
    };
  }

  test("detects split view from linkedBrowser.closest('.browserSidebarContainer') zen-split attribute", async () => {
    const tabs = [
      makeEngineTab(1, { containerAttr: "true" }),
      makeEngineTab(2, { containerAttr: null }),
      makeEngineTab(3, { containerAttr: null, splitQuery: [{}] }),
    ];
    const EngineClass = loadExperimentEngine(tabs);
    assert.equal(typeof EngineClass, "function", "experiment API class exported");
    const instance = new EngineClass();
    const api = instance.getAPI({
      extension: {
        tabManager: {
          tabTracker: { getId: (tab) => tab.tabId },
        },
      },
    });
    const details = await api.zenSlimEngine.getTabDetails();
    assert.equal(details.length, 3);
    const byId = new Map(details.map((d) => [d.id, d]));
    assert.equal(byId.get(1).is_split, true, "closest .browserSidebarContainer zen-split attribute detects split");
    assert.equal(byId.get(2).is_split, false, "ordinary tab is not split");
    assert.equal(byId.get(3).is_split, true, "descendant .browserSidebarContainer[zen-split] detects split");
    assert.equal(byId.get(1).in_active_workspace, true);
    assert.equal(byId.get(1).is_discarded, false);
  });
});

