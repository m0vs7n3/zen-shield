import test, { describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  SHIELD_EXT,
  readText,
  loadShieldBackground,
  defaultCoreResponse,
  FakeClock,
  clone,
} from "./harness.mjs";

const ACTIVE_HTTP_TAB = { id: 1, windowId: 1, active: true, url: "https://news.test/article", title: "News" };
const SITE_ORIGIN = "https://site.test/";

const SHIELD_DEFAULTS = {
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
  gpc_enabled: true,
  referer_trim_enabled: true,
  allowlist_hosts: [],
  burn_on_close_hosts: [],
  dns_timeout_ms: 25,
};

const BOOLEAN_CONFIG_KEYS = [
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

function withCore(h, overrides = {}) {
  h.coreHandler = (req, idx, harness) => {
    const fn = overrides[req && req.cmd];
    if (fn) return fn(req, harness, idx);
    return defaultCoreResponse(req, harness);
  };
}

function initiatorOf(req) {
  if (!req) return undefined;
  if (req.initiator_url !== undefined) return req.initiator_url;
  return req.origin_url;
}

function subresource(overrides = {}) {
  return {
    requestId: "r-1",
    url: "https://cdn.tracker.test/script.js",
    originUrl: "https://site.test/page",
    type: "script",
    tabId: 1,
    method: "GET",
    ...overrides,
  };
}

describe("zen-shield background: init lifecycle", () => {
  test("ready only after init returns ok:true", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    const res = await h.sendMessage({ type: "getState" });
    assert.equal(res.ok, true, "getState envelope ok");
    assert.equal(res.data.ready, true);
    assert.equal(res.data.error, null);
    const initCall = h.wasm.calls.find((c) => c.cmd === "init");
    assert.ok(initCall, "init was sent to core");
    assert.equal(initCall.config.enabled, true);
  });

  test("init without ok:true does not mark ready", async () => {
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      wasmControl: {},
      coreHandler: (req) => {
        if (req.cmd === "init") return { version: "missing-ok" };
        return { ok: true };
      },
    });
    const res = await h.sendMessage({ type: "getState" });
    assert.equal(res.ok, true);
    assert.equal(res.data.ready, false, "must not be ready when init omits ok:true");
    assert.ok(res.data.error, "error string expected");
  });

  test("init failure is fail-open, reports error, and retry recovers", async () => {
    let initCalls = 0;
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      coreHandler: (req) => {
        if (req.cmd === "init") {
          initCalls++;
          if (initCalls === 1) return { ok: false, error: "init_exploded" };
          return { ok: true };
        }
        if (req.cmd === "on_before_request") return { ok: true, before_request: {} };
        return defaultCoreResponse(req, h);
      },
    });
    await h.flush();
    const st = await h.sendMessage({ type: "getState" });
    assert.equal(st.ok, true);
    assert.equal(st.data.ready, false);
    assert.match(String(st.data.error), /init/i);

    // Request pipeline must fail-open, not cancel and not throw.
    const reqRes = await h.fireWebRequest("onBeforeRequest", subresource());
    assert.ok(!reqRes || reqRes.cancel !== true, "failed init must fail open");

    // Header pipeline also fails open.
    const hdrRes = await h.fireWebRequest("onBeforeSendHeaders", {
      ...subresource(),
      requestHeaders: [{ name: "Cookie", value: "a=b" }],
    });
    assert.ok(!hdrRes || !hdrRes.cancel, "header pipeline fail-open");

    const retry = await h.sendMessage({ type: "retry" });
    assert.equal(retry.ok, true, "retry envelope ok");
    assert.equal(retry.data.ready, true, "retry re-runs init and reports getState data");
    assert.equal(retry.data.error, null);
    assert.equal(initCalls, 2, "retry must re-run init");

    // After retry the synchronous pipeline is active again.
    const p = await h.fireWebRequest("onBeforeRequest", subresource());
    assert.ok(!p || p.cancel !== true);
    assert.ok(h.wasm.calls.some((c) => c.cmd === "on_before_request"), "core pipeline used after retry");
  });

  test("init timeout (2000ms) fails open and retry re-inits after hang", async () => {
    const clock = new FakeClock();
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      clock,
      wasmControl: { hangFetch: true },
    });
    await h.flush();

    // Start a request while init is pending; it must settle fail-open once timeout fires.
    const reqPromise = h.fireWebRequest("onBeforeRequest", subresource());
    await h.flush();
    clock.tick(1900);
    await h.flush();
    clock.tick(300);
    await h.flush();
    const reqRes = await reqPromise;
    assert.ok(!reqRes || reqRes.cancel !== true, "request must fail-open after timeout");

    const st = await h.sendMessage({ type: "getState" });
    assert.equal(st.ok, true);
    assert.equal(st.data.ready, false);
    assert.ok(st.data.error, "timeout must surface an error state");

    // Un-hang and retry: init must not remain stuck on the old cached promise.
    h.wasmControl.hangFetch = false;
    const retry = await h.sendMessage({ type: "retry" });
    assert.equal(retry.ok, true);
    assert.equal(retry.data.ready, true, "retry must recover after a timed-out init");

    // Init timeout timer must not keep firing/leak as a live timer.
    assert.equal(clock.pending().filter((t) => t.type === "interval").length, 0);
  });
});

describe("zen-shield background: config, state and envelopes", () => {
  test("config migration strips ua_* and canvas_noise keys and preserves allowed keys", async () => {
    const legacy = {
      enabled: true,
      heuristic_enabled: false,
      lan_guard_enabled: true,
      url_cleaner_enabled: true,
      referer_trim_enabled: true,
      gpc_enabled: false,
      strict_block_learned: true,
      ua_global: "chrome-120",
      ua_per_domain: { "example.com": "chrome" },
      canvas_noise_hosts: ["example.com"],
      allowlist_hosts: ["Example.COM"],
      burn_on_close_hosts: ["burn.test"],
      legacy_extra_key: 123,
    };
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: { config: legacy },
    });
    await h.flush();
    const res = await h.sendMessage({ type: "getState" });
    assert.equal(res.ok, true);
    const cfg = res.data.config;
    assert.equal(cfg.heuristic_enabled, false);
    assert.equal(cfg.gpc_enabled, false);
    assert.equal(cfg.strict_block_learned, true);
    for (const k of Object.keys(cfg)) {
      assert.ok(!k.startsWith("ua_"), `config must not retain ${k}`);
      assert.ok(!k.includes("canvas"), `config must not retain ${k}`);
    }
    assert.ok(Array.isArray(cfg.allowlist_hosts));
    assert.ok(cfg.allowlist_hosts.some((h) => h.toLowerCase() === "example.com"));

    // The stored config, if rewritten, must also be clean.
    if (h.storageStore.config) {
      for (const k of Object.keys(h.storageStore.config)) {
        assert.ok(!k.startsWith("ua_") && !k.includes("canvas"), `stored config retains ${k}`);
      }
    }

    // A later updateConfig carrying legacy keys still must not reintroduce them.
    const upd = await h.sendMessage({
      type: "updateConfig",
      patch: { ua_global: "firefox", canvas_noise_hosts: ["x.test"], gpc_enabled: true },
    });
    assert.equal(upd.ok, true);
    const cfg2 = (await h.sendMessage({ type: "getState" })).data.config;
    assert.equal(cfg2.gpc_enabled, true);
    assert.ok(!Object.keys(cfg2).some((k) => k.startsWith("ua_") || k.includes("canvas")));
  });

  test("schema 3 defaults include every granular toggle, threshold and dns timeout", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const res = await h.sendMessage({ type: "getState" });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.config, SHIELD_DEFAULTS, "full default config shape and values");
    assert.deepEqual(h.storageStore.config, SHIELD_DEFAULTS, "migrated defaults persisted");
    const initCall = h.wasm.calls.find((c) => c.cmd === "init");
    assert.ok(initCall && initCall.config, "init passes config");
    for (const key of BOOLEAN_CONFIG_KEYS) {
      assert.equal(initCall.config[key], SHIELD_DEFAULTS[key], `init config ${key}`);
    }
    assert.equal(initCall.config.tracking_threshold, 3);
  });

  test("schema 2/old migration preserves valid values, fills new defaults, strips legacy and repairs types", async () => {
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: {
        config: {
          schema: 2,
          enabled: true,
          heuristic_enabled: false,
          url_cleaner_enabled: false,
          referer_trim_enabled: false,
          gpc_enabled: "yes",
          strict_block_learned: true,
          allowlist_hosts: ["Example.COM", "bad host", "ok.test"],
          burn_on_close_hosts: ["burn.test"],
          ua_global: "chrome-120",
          ua_per_domain: { "example.com": "chrome" },
          canvas_noise_hosts: ["example.com"],
          unknown_key: 42,
        },
      },
    });
    await h.flush();
    const cfg = (await h.sendMessage({ type: "getState" })).data.config;
    assert.equal(cfg.schema, 3);
    assert.equal(cfg.heuristic_enabled, false, "valid old boolean preserved");
    assert.equal(cfg.url_cleaner_enabled, false);
    assert.equal(cfg.referer_trim_enabled, false);
    assert.equal(cfg.strict_block_learned, true);
    assert.equal(cfg.gpc_enabled, true, "wrong-type boolean repaired to default");
    assert.deepEqual(cfg.allowlist_hosts, ["example.com", "ok.test"], "invalid host dropped, host lowercased");
    assert.deepEqual(cfg.burn_on_close_hosts, ["burn.test"]);
    for (const key of [
      "url_strip_params",
      "url_unwrap_redirects",
      "heuristic_learn_cookies",
      "heuristic_learn_query_ids",
      "heuristic_learn_etags",
      "heuristic_learn_cname",
      "cookie_protection_enabled",
      "lan_guard_enabled",
      "lan_block_private_ips",
      "lan_block_dns_rebinding",
      "lan_block_cname_cloaking",
      "enabled",
    ]) {
      assert.equal(cfg[key], true, `new/old default ${key}`);
    }
    assert.equal(cfg.tracking_threshold, 3);
    assert.equal(cfg.dns_timeout_ms, 25);
    assert.deepEqual(Object.keys(cfg).sort(), Object.keys(SHIELD_DEFAULTS).sort(), "no legacy/unknown keys remain");
    assert.ok(h.storageStore.config && h.storageStore.config.schema === 3, "migrated config persisted");
  });

  test("updateConfig accepts every new toggle/list/number key and clamps numbers", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const patch = {
      url_strip_params: false,
      url_unwrap_redirects: false,
      heuristic_learn_cookies: false,
      heuristic_learn_query_ids: false,
      heuristic_learn_etags: false,
      heuristic_learn_cname: false,
      cookie_protection_enabled: false,
      lan_block_private_ips: false,
      lan_block_dns_rebinding: false,
      lan_block_cname_cloaking: false,
      tracking_threshold: 4,
      dns_timeout_ms: 40,
    };
    let res = await h.sendMessage({ type: "updateConfig", patch });
    assert.equal(res.ok, true);
    for (const [k, v] of Object.entries(patch)) {
      assert.equal(res.data.config[k], v, `updateConfig accepted ${k}`);
    }
    assert.equal(h.storageStore.config.url_strip_params, false);
    assert.equal(h.storageStore.config.tracking_threshold, 4);
    assert.equal(h.storageStore.config.dns_timeout_ms, 40);
    const cfg = (await h.sendMessage({ type: "getState" })).data.config;
    assert.equal(cfg.schema, 3);

    for (const [value, expected] of [[1, 2], [0, 2], [9, 5], [2, 2], [5, 5], [4, 4]]) {
      res = await h.sendMessage({ type: "updateConfig", patch: { tracking_threshold: value } });
      assert.equal(res.ok, true);
      assert.equal(res.data.config.tracking_threshold, expected, `tracking_threshold ${value} -> ${expected}`);
    }
    for (const [value, expected] of [[1, 10], [9, 10], [999, 250], [10, 10], [250, 250], [77, 77]]) {
      res = await h.sendMessage({ type: "updateConfig", patch: { dns_timeout_ms: value } });
      assert.equal(res.ok, true);
      assert.equal(res.data.config.dns_timeout_ms, expected, `dns_timeout_ms ${value} -> ${expected}`);
    }
    // Invalid numbers fall back to defaults.
    await h.sendMessage({ type: "resetConfig" });
    res = await h.sendMessage({ type: "updateConfig", patch: { tracking_threshold: "abc", dns_timeout_ms: null } });
    assert.equal(res.ok, true);
    assert.equal(res.data.config.tracking_threshold, 3, "invalid threshold falls back to 3");
    assert.equal(res.data.config.dns_timeout_ms, 25, "invalid dns timeout falls back to 25");
  });

  test("core init/update receive full config flags including new granular keys", async () => {
    const initial = {
      schema: 2,
      url_strip_params: false,
      heuristic_learn_cookies: false,
      lan_block_dns_rebinding: false,
      tracking_threshold: 5,
      dns_timeout_ms: 60,
      cookie_protection_enabled: false,
    };
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: { config: initial },
    });
    await h.flush();
    const initCall = h.wasm.calls.find((c) => c.cmd === "init");
    assert.ok(initCall);
    for (const [k, v] of Object.entries(initial)) {
      if (k === "schema") continue;
      assert.equal(initCall.config[k], v, `init core config ${k}`);
    }
    const patch = {
      url_strip_params: true,
      heuristic_learn_query_ids: false,
      lan_block_cname_cloaking: false,
      tracking_threshold: 2,
      dns_timeout_ms: 10,
    };
    const res = await h.sendMessage({ type: "updateConfig", patch });
    assert.equal(res.ok, true);
    const updCall = h.wasm.calls.filter((c) => c.cmd === "update_config" || c.cmd === "updateConfig").at(-1);
    assert.ok(updCall, "core update_config called");
    for (const [k, v] of Object.entries(patch)) {
      assert.equal(updCall.config[k], v, `update core config ${k}`);
    }
    assert.equal(updCall.config.cookie_protection_enabled, false, "unpatched flag retained in core update");
  });

  test("resetConfig resets all non-list config to defaults and clears lists; persisted and sent to core", async () => {
    const nonDefaults = {
      schema: 3,
      enabled: false,
      url_cleaner_enabled: false,
      url_strip_params: false,
      url_unwrap_redirects: false,
      heuristic_enabled: false,
      heuristic_learn_cookies: false,
      heuristic_learn_query_ids: false,
      heuristic_learn_etags: false,
      heuristic_learn_cname: false,
      tracking_threshold: 5,
      strict_block_learned: true,
      cookie_protection_enabled: false,
      lan_guard_enabled: false,
      lan_block_private_ips: false,
      lan_block_dns_rebinding: false,
      lan_block_cname_cloaking: false,
      gpc_enabled: false,
      referer_trim_enabled: false,
      allowlist_hosts: ["pause.test"],
      burn_on_close_hosts: ["burn.test"],
      dns_timeout_ms: 200,
    };
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: { config: nonDefaults },
    });
    await h.flush();
    const res = await h.sendMessage({ type: "resetConfig" });
    assert.equal(res.ok, true, "resetConfig envelope ok");
    assert.ok(res.data && res.data.config, "returns data.config");
    assert.deepEqual(res.data.config, SHIELD_DEFAULTS);
    assert.deepEqual((await h.sendMessage({ type: "getState" })).data.config, SHIELD_DEFAULTS);
    assert.deepEqual(h.storageStore.config, SHIELD_DEFAULTS, "reset persisted");
    const updCall = h.wasm.calls.filter((c) => c.cmd === "update_config" || c.cmd === "updateConfig").at(-1);
    assert.ok(updCall, "core notified of reset config");
    assert.equal(updCall.config.enabled, true);
    assert.equal(updCall.config.url_strip_params, true);
    assert.equal(updCall.config.tracking_threshold, 3);
    assert.deepEqual(updCall.config.allowlist_hosts, []);
  });

  test("updateConfig storage failure returns error envelope and keeps old config", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const origSet = h.browser.storage.local.set;
    h.browser.storage.local.set = async () => {
      throw new Error("quota");
    };
    const res = await h.sendMessage({ type: "updateConfig", patch: { gpc_enabled: false } });
    assert.equal(res.ok, false, "storage failure surfaces error");
    assert.ok(["storage_failed", "config_failed"].includes(res.error.code), `error code ${res.error.code}`);
    assert.equal(typeof res.error.message, "string");
    h.browser.storage.local.set = origSet;
    const st = await h.sendMessage({ type: "getState" });
    assert.equal(st.data.config.gpc_enabled, true, "old config retained after failed save");
  });

  test("corrupt stored config values fall back safely without crashing", async () => {
    for (const bad of ["not-an-object", 42, null, ["array"], { allowlist_hosts: "bad", burn_on_close_hosts: { x: 1 }, gpc_enabled: "yes" }]) {
      const h = await loadShieldBackground({
        tabs: [ACTIVE_HTTP_TAB],
        initialStorage: { config: bad },
      });
      await h.flush();
      const st = await h.sendMessage({ type: "getState" });
      assert.equal(st.ok, true, `corrupt config ${JSON.stringify(bad)}: getState ok`);
      assert.equal(st.data.ready, true, "core still initialized");
      assert.ok(Array.isArray(st.data.config.allowlist_hosts), "allowlist normalized to array");
      assert.ok(Array.isArray(st.data.config.burn_on_close_hosts), "burn list normalized to array");
      assert.equal(typeof st.data.config.gpc_enabled, "boolean");
      assert.ok(!Object.keys(st.data.config).some((k) => k.startsWith("ua_") || k.includes("canvas")));
    }
  });

  test("getState envelope has contract shape and aggregated blocked stat", async () => {
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      coreStats: {
        blocked_lan: 1,
        blocked_dns_rebind: 2,
        blocked_cname: 3,
        blocked_trackers: 4,
        cookieblocked: 5,
        urls_cleaned: 6,
        learned_trackers: 7,
        referers_trimmed: 8,
      },
      coreDomains: [
        { domain: "trk.test", effective_state: "block", learned_state: "block", seen_sites: 3, signals: {} },
        { domain: "cdn.test", effective_state: "allow", learned_state: "allow", seen_sites: 0, signals: {} },
      ],
    });
    await h.flush();
    const res = await h.sendMessage({ type: "getState" });
    assert.equal(res.ok, true);
    const d = res.data;
    assert.equal(d.ready, true);
    assert.equal(d.error, null);
    assert.equal(d.host, "news.test");
    assert.equal(d.isHttp, true);
    assert.equal(d.paused, false);
    assert.equal(d.burnOnClose, false);
    assert.equal(typeof d.config, "object");
    assert.deepEqual(d.stats, {
      blocked: 10,
      cookieblocked: 5,
      urlsCleaned: 6,
      learnedTrackers: 7,
    });
    assert.equal(typeof d.revision, "number", "revision is numeric");
    assert.ok(d.diagnostics && typeof d.diagnostics === "object", "diagnostics object present");
    assert.equal(d.diagnostics.engine, "zen-shield-wasm");
    assert.equal(d.diagnostics.wasmReady, true);
    assert.equal(d.diagnostics.schema, 3);
    assert.equal(d.diagnostics.statsSince, "session");
    assert.equal(d.diagnostics.lastError, null);
    assert.ok(Array.isArray(d.domains));
    const trk = d.domains.find((x) => x.domain === "trk.test");
    assert.ok(trk, "domain listed");
    assert.equal(trk.state, "auto", "learned-only domain has no user override -> state auto");
    assert.equal(trk.effectiveState, "block", "effectiveState reflects learned block");
    assert.equal(trk.seenSites, 3);
    assert.equal(typeof trk.signals, "object");
    for (const key of [
      "cookie_entropy",
      "set_cookie_entropy",
      "etag_reid",
      "query_id_entropy",
      "cname_cloaked",
    ]) {
      assert.equal(trk.signals[key], false, `signal ${key} default false`);
    }
    // Domain with user override reports user state and effective state.
    const h2 = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      coreDomains: [
        { domain: "ov.test", user_override: "cookieblock", effective_state: "cookieblock", learned_state: "allow", seen_sites: 1, signals: {} },
        { domain: "learn.test", user_override: null, effective_state: "allow", learned_state: "allow", seen_sites: 0, signals: {} },
      ],
    });
    await h2.flush();
    const d2 = (await h2.sendMessage({ type: "getState" })).data;
    const ov = d2.domains.find((x) => x.domain === "ov.test");
    assert.ok(ov, "override domain listed");
    assert.equal(ov.state, "cookieblock");
    assert.equal(ov.effectiveState, "cookieblock");
    assert.equal(d2.domains.some((x) => x.domain === "learn.test"), false,
      "empty allow-only domain is omitted");
  });

  test("getState reports Internal page for non-http active tab", async () => {
    const h = await loadShieldBackground({
      tabs: [{ id: 1, windowId: 1, active: true, url: "about:blank" }],
    });
    const res = await h.sendMessage({ type: "getState" });
    assert.equal(res.ok, true);
    assert.equal(res.data.isHttp, false);
    assert.equal(res.data.host, "");
    assert.equal(res.data.paused, false);
  });

  test("updateConfig validates whitelist and hostnames", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    const res = await h.sendMessage({
      type: "updateConfig",
      patch: {
        gpc_enabled: false,
        heuristic_enabled: false,
        unknown_setting: "evil",
        ua_global: "chrome",
        allowlist_hosts: ["Example.COM", "bad host", "*.wild.test", "", "good.test"],
        burn_on_close_hosts: ["burn.test"],
      },
    });
    assert.equal(res.ok, true);
    assert.ok(res.data && res.data.config, "updateConfig returns data.config");
    const cfg = res.data.config;
    assert.equal(cfg.gpc_enabled, false);
    assert.equal(cfg.heuristic_enabled, false);
    assert.ok(!("unknown_setting" in cfg));
    assert.ok(!Object.keys(cfg).some((k) => k.startsWith("ua_")));
    assert.ok(Array.isArray(cfg.allowlist_hosts));
    const hosts = cfg.allowlist_hosts;
    assert.ok(hosts.some((x) => x === "example.com"), "hostnames lowercased");
    assert.ok(hosts.some((x) => x === "good.test"));
    assert.ok(!hosts.includes("bad host"), "invalid hostname rejected");
    assert.ok(!hosts.includes("*.wild.test"), "wildcards must not be stored as raw host entries");
    assert.ok(cfg.burn_on_close_hosts.includes("burn.test"));
    // Persisted too
    assert.ok(h.storageStore.config);
    assert.equal(h.storageStore.config.gpc_enabled, false);
    // Core got updated config
    const upd = h.wasm.calls.filter((c) => c.cmd === "update_config" || c.cmd === "updateConfig");
    assert.ok(upd.length >= 1, "core notified of config update");
  });

  test("invalid updateConfig values return error envelope rather than corrupting config", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    const before = (await h.sendMessage({ type: "getState" })).data.config;
    const res = await h.sendMessage({
      type: "updateConfig",
      patch: { allowlist_hosts: "not-an-array", gpc_enabled: "yes" },
    });
    if (res && res.ok === false) {
      assert.equal(typeof res.error.code, "string");
      assert.equal(typeof res.error.message, "string");
    }
    const after = (await h.sendMessage({ type: "getState" })).data.config;
    assert.equal(typeof after.gpc_enabled, "boolean");
    assert.ok(Array.isArray(after.allowlist_hosts));
    assert.equal(typeof before.gpc_enabled, "boolean");
  });

  test("pause adds exact host; resume removes host and matching ancestor rules; suffix matching works", async () => {
    const h = await loadShieldBackground({
      tabs: [{ ...ACTIVE_HTTP_TAB, url: "https://sub.example.com/page" }],
      initialStorage: { config: { allowlist_hosts: ["example.com", "other.test"] } },
    });
    await h.flush();
    // Suffix match paused, notexample does not match example.com.
    let st = await h.sendMessage({ type: "getState" });
    assert.equal(st.data.paused, true, "sub.example.com paused by ancestor rule");
    h.tabs[0].url = "https://notexample.com/";
    st = await h.sendMessage({ type: "getState" });
    assert.equal(st.data.paused, false, "suffix matching must respect label boundary");

    // Resume sub.example.com removes the matching ancestor rule.
    h.tabs[0].url = "https://sub.example.com/page";
    const resume = await h.sendMessage({ type: "site", host: "sub.example.com", action: "resume" });
    assert.equal(resume.ok, true);
    let cfg = (await h.sendMessage({ type: "getState" })).data.config;
    assert.ok(!cfg.allowlist_hosts.includes("example.com"), "ancestor rule removed");
    assert.ok(cfg.allowlist_hosts.includes("other.test"), "unrelated rule preserved");
    assert.equal((await h.sendMessage({ type: "getState" })).data.paused, false);

    // Pause adds the exact host, not a parent wildcard.
    const pause = await h.sendMessage({ type: "site", host: "sub.example.com", action: "pause" });
    assert.equal(pause.ok, true);
    cfg = (await h.sendMessage({ type: "getState" })).data.config;
    assert.ok(cfg.allowlist_hosts.includes("sub.example.com"), "exact host paused");
    assert.ok(!cfg.allowlist_hosts.includes("example.com"), "pause must not add ancestor");
    assert.equal((await h.sendMessage({ type: "getState" })).data.paused, true);
  });

  test("setDomainOverride returns data.domains and forwards state to core", async () => {
    let override = null;
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      coreHandler: (req, idx, harness) => {
        if (req.cmd === "set_domain_override") {
          override = req.state === null ? "auto" : req.state;
          return { ok: true, stats: defaultCoreResponse({ cmd: "get_state" }, harness).stats };
        }
        if (req.cmd === "get_state") {
          const base = defaultCoreResponse(req, harness);
          base.domain_statuses = [
            {
              domain: "tracker.test",
              effective_state: override && override !== "auto" ? override : "allow",
              learned_state: "block",
              user_override: override && override !== "auto" ? override : null,
              seen_sites: 2,
              signals: {},
            },
          ];
          return base;
        }
        return defaultCoreResponse(req, harness);
      },
    });
    await h.flush();
    const res = await h.sendMessage({ type: "setDomainOverride", domain: "tracker.test", state: "cookieblock" });
    assert.equal(res.ok, true);
    assert.ok(Array.isArray(res.data.domains), "data.domains array");
    const entry = res.data.domains.find((d) => d.domain === "tracker.test");
    assert.ok(entry);
    assert.equal(entry.state, "cookieblock");
    assert.equal(entry.seenSites, 2);
    const call = h.wasm.calls.find((c) => c.cmd === "set_domain_override");
    assert.ok(call);
    assert.equal(call.domain, "tracker.test");
    assert.equal(call.state, "cookieblock");

    // auto maps to null for core's Option<TrackerState>
    await h.sendMessage({ type: "setDomainOverride", domain: "tracker.test", state: "auto" });
    const autoCall = h.wasm.calls.filter((c) => c.cmd === "set_domain_override").at(-1);
    assert.equal(autoCall.state, null);
  });

  test("unknown messages / malformed calls never throw across runtime boundary", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    const res = await h.sendMessage({ type: "definitelyUnknown" });
    assert.ok(res === undefined || (res.ok === false && res.error), "unknown message handled safely");
    const bad = await h.sendMessage({ type: "site", host: "", action: "pause" });
    if (bad !== undefined) {
      assert.equal(typeof bad.ok, "boolean");
      if (bad.ok === false) {
        assert.equal(typeof bad.error.code, "string");
        assert.equal(typeof bad.error.message, "string");
      }
    }
  });
});

describe("zen-shield background: snapshot recovery", () => {
  test("invalid stored snapshot shapes are dropped/cleared before init", async () => {
    for (const bad of [
      "garbage-snapshot",
      42,
      [],
      { domains: [] },
      { domains: "not-an-object" },
      { domains: null },
    ]) {
      const initSnapshots = [];
      const h = await loadShieldBackground({
        tabs: [ACTIVE_HTTP_TAB],
        initialStorage: { heuristicSnapshot: bad },
        coreHandler: (req, idx, harness) => {
          if (req.cmd === "init") {
            initSnapshots.push(req.snapshot);
            return { ok: true };
          }
          return defaultCoreResponse(req, harness);
        },
      });
      await h.flush();
      assert.ok(initSnapshots.length >= 1, `init called for corrupt snapshot ${JSON.stringify(bad)}`);
      assert.equal(initSnapshots[0], null, `corrupt snapshot ${JSON.stringify(bad)} not passed to core`);
      assert.ok(
        h.storageRemoveCalls.some((keys) => keys.includes("heuristicSnapshot")) ||
          h.storageStore.heuristicSnapshot === undefined ||
          h.storageStore.heuristicSnapshot === null,
        "corrupt snapshot cleared from storage"
      );
      assert.ok(!h.storageStore.heuristicSnapshot, "no corrupt snapshot remains in storage store");
      const st = await h.sendMessage({ type: "getState" });
      assert.equal(st.ok, true);
      assert.equal(st.data.ready, true, `shield ready after corrupt snapshot ${JSON.stringify(bad)}`);
    }
  });

  test("valid stored snapshot shape is passed to init and retained", async () => {
    const snapshot = { v: 1, domains: { "tracker.test": { first_parties: ["a.test"] } } };
    const initSnapshots = [];
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: { heuristicSnapshot: snapshot },
      coreHandler: (req, idx, harness) => {
        if (req.cmd === "init") {
          initSnapshots.push(req.snapshot);
          return { ok: true };
        }
        return defaultCoreResponse(req, harness);
      },
    });
    await h.flush();
    assert.equal(initSnapshots.length, 1);
    assert.deepEqual(initSnapshots[0], snapshot);
    assert.ok(!h.storageRemoveCalls.some((keys) => keys.includes("heuristicSnapshot")));
    assert.deepEqual(h.storageStore.heuristicSnapshot, snapshot);
    assert.equal((await h.sendMessage({ type: "getState" })).data.ready, true);
  });

  test("init failure with a snapshot clears it and retries once without snapshot -> ready", async () => {
    const snapshot = { v: 1, domains: { "tracker.test": {} } };
    const initSnapshots = [];
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: { heuristicSnapshot: snapshot },
      coreHandler: (req, idx, harness) => {
        if (req.cmd === "init") {
          initSnapshots.push(req.snapshot);
          if (req.snapshot) {
            return { ok: false, error: "invalid_snapshot" };
          }
          return { ok: true };
        }
        return defaultCoreResponse(req, harness);
      },
    });
    await h.flush();
    assert.equal(initSnapshots.length, 2, "init retried once without snapshot");
    assert.deepEqual(initSnapshots[0], snapshot);
    assert.equal(initSnapshots[1], null, "retry sends snapshot:null");
    assert.ok(
      h.storageRemoveCalls.some((keys) => keys.includes("heuristicSnapshot")),
      "bad snapshot cleared from storage on retry"
    );
    assert.ok(!h.storageStore.heuristicSnapshot, "storage snapshot removed");
    const st = await h.sendMessage({ type: "getState" });
    assert.equal(st.ok, true);
    assert.equal(st.data.ready, true, "ready after snapshot-free retry");
    assert.equal(st.data.error, null);
  });

  test("init failure with snapshot clears it even if retry fails, then reports error", async () => {
    const snapshot = { v: 1, domains: {} };
    const initSnapshots = [];
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: { heuristicSnapshot: snapshot },
      coreHandler: (req, idx, harness) => {
        if (req.cmd === "init") {
          initSnapshots.push(req.snapshot);
          return req.snapshot ? { ok: false, error: "invalid_snapshot" } : { ok: false, error: "engine_down" };
        }
        return defaultCoreResponse(req, harness);
      },
    });
    await h.flush();
    assert.equal(initSnapshots.length, 2);
    assert.equal(initSnapshots[1], null);
    assert.ok(!h.storageStore.heuristicSnapshot);
    const st = await h.sendMessage({ type: "getState" });
    assert.equal(st.data.ready, false);
    assert.match(String(st.data.error), /engine_down/);
  });
});

describe("zen-shield background: promoted persistence", () => {
  test("promoted:true on a learning command persists exported snapshot", async () => {
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      coreSnapshot: { v: 1, promotedMarker: "snapshot-data" },
      coreHandler: (req, idx, harness) => {
        if (req.cmd === "on_before_send_headers") {
          return {
            ok: true,
            promoted: true,
            header_decision: { mutations: [], stripped_cookies: false, promoted_state: "cookieblock" },
          };
        }
        return defaultCoreResponse(req, harness);
      },
    });
    await h.flush();
    await h.fireWebRequest("onBeforeSendHeaders", {
      ...subresource(),
      requestHeaders: [{ name: "Cookie", value: "id=high" }],
    });
    const persisted = async () =>
      Object.entries(h.storageStore).some(
        ([k, v]) => /heuristic|snapshot|promoted/i.test(k) && v !== null && typeof v !== "undefined"
      );
    if (!(await persisted())) await h.waitFor(persisted, { maxMs: 8000, stepMs: 250 });
    assert.ok(await persisted(), "promoted state persisted to storage.local");
    const setCall = h.storageSetCalls.find((c) => c.keys && c.keys.some((k) => /heuristic|snapshot|promoted/i.test(k)));
    assert.ok(setCall, "storage.local.set recorded with snapshot key");
    assert.ok(
      h.wasm.calls.some((c) => c.cmd === "export_state"),
      "export_state requested from core"
    );
  });

  test("non-promoted learning response does not schedule persistence", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    await h.fireWebRequest("onBeforeSendHeaders", {
      ...subresource(),
      requestHeaders: [{ name: "Cookie", value: "a=b" }],
    });
    await h.tickLoop(7000, 500);
    assert.ok(!h.wasm.calls.some((c) => c.cmd === "export_state"), "no export_state without promoted");
    assert.ok(
      !h.storageSetCalls.some((c) => c.keys && c.keys.some((k) => /heuristic|snapshot|promoted/i.test(k))),
      "no snapshot written without promoted"
    );
  });
});

describe("zen-shield background: DNS guard", () => {
  test("both DNS sub-toggles off: zero dns.resolve calls, no timers, no core on_dns_resolved; literal guard stays sync", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    let beforeRequestCalls = 0;
    let dnsDecisionCalls = 0;
    withCore(h, {
      on_before_request: (req) => {
        beforeRequestCalls++;
        return {
          ok: true,
          before_request: req.url.includes("127.0.0.1") ? { cancel: true } : {},
        };
      },
      on_dns_resolved: () => {
        dnsDecisionCalls++;
        return { ok: true, before_request: { cancel: true } };
      },
    });
    let dnsCalls = 0;
    h.dnsHandler = async () => {
      dnsCalls++;
      return { addresses: ["127.0.0.1"], canonicalName: "" };
    };
    const upd = await h.sendMessage({
      type: "updateConfig",
      patch: {
        lan_block_dns_rebinding: false,
        lan_block_cname_cloaking: false,
        heuristic_learn_cname: false,
      },
    });
    assert.equal(upd.ok, true);
    assert.equal(upd.data.config.lan_block_dns_rebinding, false);
    assert.equal(upd.data.config.lan_block_cname_cloaking, false);
    assert.equal(h.clock.pending().length, 0, "no timer before request");

    const res = await h.fireWebRequest("onBeforeRequest", subresource({ requestId: "both-off" }));
    assert.ok(!res || res.cancel !== true, "non-literal target allowed when both DNS sub-guards off");
    assert.equal(dnsCalls, 0, "browser.dns.resolve not called");
    assert.equal(h.dnsCalls.length, 0, "no DNS call recorded");
    assert.equal(dnsDecisionCalls, 0, "core on_dns_resolved not called");
    assert.equal(beforeRequestCalls, 1, "core before_request still evaluated");
    assert.equal(h.clock.pending().length, 0, "no pending DNS timeout timer/delay");

    // Literal/private checks remain synchronous through core even with DNS sub-guards off.
    const literal = await h.fireWebRequest(
      "onBeforeRequest",
      subresource({ requestId: "both-off-literal", url: "http://127.0.0.1/admin", originUrl: "https://site.test/" })
    );
    assert.equal(literal && literal.cancel, true, "literal private target still blocked synchronously");
    assert.equal(beforeRequestCalls, 2);
    assert.equal(dnsCalls, 0);
    assert.equal(dnsDecisionCalls, 0);
    assert.equal(h.clock.pending().length, 0, "literal checks create no DNS timer");
  });

  test("either DNS sub-toggle on resolves and can block", async () => {
    for (const patch of [
      { lan_block_dns_rebinding: true, lan_block_cname_cloaking: false },
      { lan_block_dns_rebinding: false, lan_block_cname_cloaking: true },
    ]) {
      const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
      await h.flush();
      let dnsDecisionCalls = 0;
      withCore(h, {
        on_dns_resolved: () => {
          dnsDecisionCalls++;
          return { ok: true, before_request: { cancel: true } };
        },
      });
      h.dnsHandler = async () => ({
        addresses: ["127.0.0.1"],
        canonicalName: "cloak.tracker.test",
      });
      await h.sendMessage({ type: "updateConfig", patch });
      const res = await h.fireWebRequest(
        "onBeforeRequest",
        subresource({ requestId: `one-on-${patch.lan_block_dns_rebinding}` })
      );
      assert.equal(res && res.cancel, true, `resolved DNS blocks for ${JSON.stringify(patch)}`);
      assert.equal(h.dnsCalls.length, 1, "dns.resolve called when either sub-toggle is on");
      assert.equal(dnsDecisionCalls, 1, "core on_dns_resolved called");
      assert.equal(h.clock.pending().length, 0, "timer cleared");
    }
  });

  test("cached DNS entry is ignored when both DNS sub-toggles are turned off", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    let dnsDecisionCalls = 0;
    let cancelNext = false;
    withCore(h, {
      on_dns_resolved: () => {
        dnsDecisionCalls++;
        return { ok: true, before_request: cancelNext ? { cancel: true } : {} };
      },
    });
    let dnsCalls = 0;
    h.dnsHandler = async () => {
      dnsCalls++;
      return { addresses: ["93.184.216.34"], canonicalName: "" };
    };
    // Prime the cache with both sub-guards on.
    await h.fireWebRequest("onBeforeRequest", subresource({ requestId: "prime" }));
    assert.equal(dnsCalls, 1, "cache primed");
    assert.equal(dnsDecisionCalls, 1, "core called on cache-miss path");
    await h.sendMessage({
      type: "updateConfig",
      patch: {
        lan_block_dns_rebinding: false,
        lan_block_cname_cloaking: false,
        heuristic_learn_cname: false,
      },
    });
    cancelNext = true; // would cancel if cached entry were still applied
    const res = await h.fireWebRequest("onBeforeRequest", subresource({ requestId: "cached-ignored" }));
    assert.ok(!res || res.cancel !== true, "cached entry not applied with both sub-toggles off");
    assert.equal(dnsCalls, 1, "no extra dns.resolve for cached entry");
    assert.equal(dnsDecisionCalls, 1, "core on_dns_resolved not called for ignored cache");
    assert.equal(h.clock.pending().length, 0, "no timers");
  });

  test("both DNS sub-toggles off skips core on_dns_resolved even when a negative cache entry exists", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    let dnsDecisionCalls = 0;
    withCore(h, {
      on_dns_resolved: () => {
        dnsDecisionCalls++;
        return { ok: true, before_request: { cancel: true } };
      },
    });
    h.dnsHandler = async () => ({ addresses: [], canonicalName: "" });
    // First resolve creates a negative cache entry.
    await h.fireWebRequest("onBeforeRequest", subresource({ requestId: "neg" }));
    assert.equal(dnsDecisionCalls, 1);
    assert.equal(h.dnsCalls.length, 1);
    await h.sendMessage({
      type: "updateConfig",
      patch: {
        lan_block_dns_rebinding: false,
        lan_block_cname_cloaking: false,
        heuristic_learn_cname: false,
      },
    });
    const res = await h.fireWebRequest("onBeforeRequest", subresource({ requestId: "neg-off" }));
    assert.ok(!res || res.cancel !== true);
    assert.equal(h.dnsCalls.length, 1, "negative cache does not trigger resolve");
    assert.equal(dnsDecisionCalls, 1, "core on_dns_resolved skipped for negative cache when both off");
    assert.equal(h.clock.pending().length, 0);
  });

  test("cache hit skips dns.resolve and still runs core on_dns_resolved", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    h.dnsHandler = async () => ({ addresses: ["93.184.216.34"], canonicalName: "" });
    let dnsDecisions = 0;
    withCore(h, {
      on_dns_resolved: () => {
        dnsDecisions++;
        return { ok: true, before_request: {} };
      },
    });
    const r1 = await h.fireWebRequest("onBeforeRequest", subresource());
    assert.ok(!r1 || r1.cancel !== true);
    assert.equal(h.dnsCalls.length, 1);
    const r2 = await h.fireWebRequest("onBeforeRequest", subresource({ requestId: "r-2" }));
    assert.ok(!r2 || r2.cancel !== true);
    assert.equal(h.dnsCalls.length, 1, "cached host must not re-resolve");
    assert.equal(dnsDecisions, 2, "core on_dns_resolved still consulted on cache hit");
    assert.equal(h.clock.pending().length, 0, "no leaked DNS timeout timer");
  });

  test("cache miss is single-flight for concurrent same-host requests", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    let resolveDns;
    h.dnsHandler = () =>
      new Promise((resolve) => {
        resolveDns = resolve;
      });
    const p1 = h.fireWebRequest("onBeforeRequest", subresource({ requestId: "a" }));
    const p2 = h.fireWebRequest("onBeforeRequest", subresource({ requestId: "b" }));
    await h.flush();
    assert.equal(h.dnsCalls.length, 1, "two concurrent same-host lookups share one dns.resolve");
    assert.ok(typeof resolveDns === "function", "dns.resolve was invoked");
    resolveDns({ addresses: ["93.184.216.34"], canonicalName: "" });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.ok(!r1 || r1.cancel !== true);
    assert.ok(!r2 || r2.cancel !== true);
    assert.equal(h.dnsCalls.length, 1);
    // Timer used by the 25ms timeout race must be cleared once resolved.
    await h.flush();
    assert.equal(h.clock.pending().length, 0, "timeout timer cleared after resolution");
  });

  test("slow DNS > 25ms fails open and does not leak the timeout timer", async () => {
    const clock = new FakeClock();
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB], clock });
    await h.flush();
    let resolveDns;
    h.dnsHandler = () =>
      new Promise((resolve) => {
        resolveDns = resolve;
      });
    let dnsDecisionCalls = 0;
    withCore(h, {
      on_dns_resolved: () => {
        dnsDecisionCalls++;
        return { ok: true, before_request: { cancel: true } };
      },
    });
    const p = h.fireWebRequest("onBeforeRequest", subresource());
    await h.flush();
    clock.tick(24);
    await h.flush();
    clock.tick(6);
    await h.flush();
    const res = await p;
    assert.ok(!res || res.cancel !== true, "request allowed after 25ms cap");
    assert.equal(dnsDecisionCalls, 0, "late DNS result must not block after fail-open");
    // Resolve the underlying lookup late; nothing should cancel retroactively.
    resolveDns({ addresses: ["127.0.0.1"], canonicalName: "" });
    await h.flush();
    clock.tick(50);
    await h.flush();
    assert.equal(clock.pending().length, 0, "no lingering DNS timer after timeout path");
  });

  test("DNS race uses configured small dns_timeout_ms (10ms) not hard-coded 25ms", async () => {
    const clock = new FakeClock();
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB], clock });
    await h.flush();
    await h.sendMessage({ type: "updateConfig", patch: { dns_timeout_ms: 10 } });
    let resolveDns;
    h.dnsHandler = () =>
      new Promise((resolve) => {
        resolveDns = resolve;
      });
    let settled = false;
    const p = h.fireWebRequest("onBeforeRequest", subresource({ requestId: "fast-timeout" }));
    p.then(() => { settled = true; });
    await h.flush();
    clock.tick(9);
    await h.flush();
    assert.equal(settled, false, "not settled before configured 10ms timeout");
    clock.tick(3);
    await h.flush();
    assert.equal(settled, true, "settled once configured 10ms timeout elapses");
    const res = await p;
    assert.ok(!res || res.cancel !== true, "configured timeout fails open");
    if (resolveDns) resolveDns({ addresses: ["93.184.216.34"], canonicalName: "" });
    await h.flush();
    clock.tick(50);
    await h.flush();
    assert.equal(clock.pending().length, 0, "no leaked configured DNS timeout timer");
  });

  test("DNS race uses configured large dns_timeout_ms (100ms) beyond old 25ms cap", async () => {
    const clock = new FakeClock();
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB], clock });
    await h.flush();
    await h.sendMessage({ type: "updateConfig", patch: { dns_timeout_ms: 100 } });
    h.dnsHandler = () => new Promise(() => {});
    let settled = false;
    const p = h.fireWebRequest("onBeforeRequest", subresource({ requestId: "slow-timeout" }));
    p.then(() => { settled = true; });
    await h.flush();
    clock.tick(30);
    await h.flush();
    assert.equal(settled, false, "must still wait past old 25ms default");
    clock.tick(80);
    await h.flush();
    assert.equal(settled, true, "settles after configured 100ms timeout");
    const res = await p;
    assert.ok(!res || res.cancel !== true, "large timeout eventually fails open");
    assert.equal(clock.pending().length, 0, "timer cleared after timeout path");
  });

  test("stored dns_timeout_ms is applied to DNS race at startup", async () => {
    const clock = new FakeClock();
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      clock,
      initialStorage: { config: { dns_timeout_ms: 15 } },
    });
    await h.flush();
    h.dnsHandler = () => new Promise(() => {});
    let settled = false;
    const p = h.fireWebRequest("onBeforeRequest", subresource({ requestId: "stored-timeout" }));
    p.then(() => { settled = true; });
    await h.flush();
    clock.tick(14);
    await h.flush();
    assert.equal(settled, false);
    clock.tick(3);
    await h.flush();
    assert.equal(settled, true);
    const res = await p;
    assert.ok(!res || res.cancel !== true);
  });

  test("blocked DNS cancels and negative cache prevents repeated resolves", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    h.dnsHandler = async () => ({ addresses: ["127.0.0.1"], canonicalName: "localhost" });
    withCore(h, {
      on_dns_resolved: () => ({ ok: true, before_request: { cancel: true } }),
    });
    const res = await h.fireWebRequest("onBeforeRequest", subresource());
    assert.equal(res && res.cancel, true, "blocked DNS must cancel request");
    assert.equal(h.dnsCalls.length, 1);

    const res2 = await h.fireWebRequest("onBeforeRequest", subresource({ requestId: "r2" }));
    assert.equal(res2 && res2.cancel, true, "cached blocked DNS cancels again");
    assert.equal(h.dnsCalls.length, 1, "cache hit skips resolve");
    assert.equal(h.clock.pending().length, 0);
  });

  test("DNS errors fail open and are NOT negative-cached", async () => {
    const clock = new FakeClock();
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB], clock });
    await h.flush();
    let calls = 0;
    h.dnsHandler = async () => {
      calls++;
      throw new Error("dns failure");
    };
    const res = await h.fireWebRequest("onBeforeRequest", subresource());
    assert.ok(!res || res.cancel !== true, "DNS error fails open");
    assert.equal(calls, 1);
    await h.fireWebRequest("onBeforeRequest", subresource({ requestId: "r2" }));
    assert.equal(calls, 2, "rejected DNS must not be negative-cached; next request retries");
    assert.equal(clock.pending().length, 0, "no leaked timers after DNS errors");
  });

  test("hung DNS inflight is evicted after timeout and later requests retry", async () => {
    const clock = new FakeClock();
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB], clock });
    await h.flush();
    let calls = 0;
    let resolveFirst = null;
    h.dnsHandler = (host) => {
      calls++;
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveFirst = () => resolve({ addresses: ["93.184.216.34"], canonicalName: "" });
        });
      }
      return Promise.resolve({ addresses: ["93.184.216.34"], canonicalName: "" });
    };
    const p1 = h.fireWebRequest("onBeforeRequest", subresource({ requestId: "hung1" }));
    await h.flush();
    clock.tick(60); // dns_timeout_ms default 25
    await h.flush();
    const r1 = await p1;
    assert.ok(!r1 || r1.cancel !== true, "timed out DNS fails open");
    assert.equal(calls, 1);
    assert.equal(clock.pending().length, 0, "timeout timer cleared");

    const r2 = await h.fireWebRequest("onBeforeRequest", subresource({ requestId: "hung2" }));
    assert.ok(!r2 || r2.cancel !== true);
    assert.equal(calls, 2, "second request retries after hung inflight eviction");
    // Late resolution of abandoned lookup must not cache stale/negative data.
    if (resolveFirst) resolveFirst();
    await h.flush();
    assert.equal(clock.pending().length, 0);
  });

  test("distinct hosts are resolved independently (single-flight is per-host)", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const pending = [];
    h.dnsHandler = (host) =>
      new Promise((resolve) => {
        pending.push(() => resolve({ addresses: ["93.184.216.34"], canonicalName: "" }));
      });
    const p1 = h.fireWebRequest("onBeforeRequest", subresource({ url: "https://a.test/x.js", requestId: "a" }));
    const p2 = h.fireWebRequest("onBeforeRequest", subresource({ url: "https://b.test/y.js", requestId: "b" }));
    await h.flush();
    assert.equal(h.dnsCalls.length, 2, "different hosts do not share single-flight");
    pending.forEach((fn) => fn());
    await Promise.all([p1, p2]);
  });
});

describe("zen-shield background: request/header pipelines", () => {
  test("main-frame request forwards public initiator to core and WAF-style cancel blocks it", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    withCore(h, {
      on_before_request: (req, harness) => {
        const hasPublicEvilInitiator =
          (req.initiator_url || req.origin_url || "").startsWith("https://evil-initiator.test/");
        return { ok: true, before_request: hasPublicEvilInitiator ? { cancel: true } : {} };
      },
    });
    const mainDetails = {
      requestId: "m1",
      url: "http://192.168.1.1/router",
      originUrl: "https://evil-initiator.test/page",
      type: "main_frame",
      tabId: 2,
      method: "GET",
    };
    const res = await h.fireWebRequest("onBeforeRequest", mainDetails);
    const call = h.wasm.calls.filter((c) => c.cmd === "on_before_request").at(-1);
    assert.ok(call, "main_frame request evaluated by core");
    assert.equal(call.url, "http://192.168.1.1/router");
    assert.equal(initiatorOf(call), "https://evil-initiator.test/page");
    assert.equal(Boolean(call.is_main_frame), true);
    assert.equal(res && res.cancel, true, "core cancel on main_frame propagates");

    // Address-bar navigation (no origin/document URL) is allowed.
    const directDetails = {
      requestId: "m2",
      url: "https://public.test/",
      type: "main_frame",
      tabId: 3,
      method: "GET",
    };
    const direct = await h.fireWebRequest("onBeforeRequest", directDetails);
    assert.ok(!direct || direct.cancel !== true, "direct navigation allowed");
    const directCall = h.wasm.calls.filter((c) => c.cmd === "on_before_request").at(-1);
    assert.equal(initiatorOf(directCall) || "", "", "empty initiator for direct navigation");
  });

  test("main-frame documentUrl fallback and subresource tabUrl fallback fill initiator", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    await h.fireWebRequest("onBeforeRequest", {
      requestId: "m1",
      url: "https://news.test/frame",
      documentUrl: "https://news.test/",
      type: "main_frame",
      tabId: 1,
      method: "GET",
    });
    const mainCall = h.wasm.calls.filter((c) => c.cmd === "on_before_request").at(-1);
    assert.equal(initiatorOf(mainCall), "https://news.test/");

    // Populate tab URL via tabs.onUpdated, then request without originUrl.
    await h.fireTabUpdated(1, { url: "https://site.test/from-tab" });
    const subRes = await h.fireWebRequest("onBeforeRequest", {
      requestId: "s1",
      url: "https://cdn.tracker.test/a.js",
      type: "script",
      tabId: 1,
      method: "GET",
    });
    assert.ok(!subRes || subRes.cancel !== true);
    const subCall = h.wasm.calls.filter((c) => c.cmd === "on_before_request").at(-1);
    assert.equal(initiatorOf(subCall), "https://site.test/from-tab");
  });

  test("header pipeline forwards initiator and applies core mutations", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    withCore(h, {
      on_before_send_headers: () => ({
        ok: true,
        header_decision: {
          mutations: [
            { name: "Sec-GPC", value: "1" },
            { name: "Referer", value: null },
          ],
          stripped_cookies: false,
        },
      }),
    });
    const res = await h.fireWebRequest("onBeforeSendHeaders", {
      requestId: "h1",
      url: "https://news.test/api",
      originUrl: "https://news.test/",
      type: "main_frame",
      tabId: 1,
      requestHeaders: [
        { name: "Referer", value: "https://news.test/page" },
        { name: "Accept", value: "*/*" },
      ],
    });
    const call = h.wasm.calls.filter((c) => c.cmd === "on_before_send_headers").at(-1);
    assert.ok(call, "header pipeline called core");
    assert.equal(initiatorOf(call), "https://news.test/");
    assert.ok(Array.isArray(res.requestHeaders), "mutated headers returned");
    const names = res.requestHeaders.map((x) => x.name.toLowerCase());
    assert.ok(!names.includes("referer"), "stripped header removed");
    assert.ok(res.requestHeaders.some((x) => x.name === "Sec-GPC" && x.value === "1"));
    assert.ok(res.requestHeaders.some((x) => x.name === "Accept"));
  });

  test("ws:// and wss:// requests are evaluated by core and can be cancelled", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const reg = h.webRequestRegistrations.onBeforeRequest || [];
    const filterUrls = reg.flatMap((r) => r.filter?.urls || []);
    assert.ok(filterUrls.some((u) => u.startsWith("ws://")), "onBeforeRequest matches ws://");
    assert.ok(filterUrls.some((u) => u.startsWith("wss://")), "onBeforeRequest matches wss://");
    withCore(h, {
      on_before_request: () => ({ ok: true, before_request: { cancel: true } }),
    });
    const res = await h.fireWebRequest("onBeforeRequest", {
      requestId: "ws1",
      url: "wss://socket.tracker.test/ws",
      originUrl: SITE_ORIGIN,
      type: "websocket",
      tabId: 1,
      method: "GET",
    });
    assert.equal(res && res.cancel, true, "ws request cancelled by core");
    const call = h.wasm.calls.filter((c) => c.cmd === "on_before_request").at(-1);
    assert.equal(call.url, "wss://socket.tracker.test/ws");
    assert.equal(initiatorOf(call), SITE_ORIGIN);
  });

  test("headers received forwards Set-Cookie/ETag to core and applies response mutations", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    withCore(h, {
      on_headers_received: (req) => {
        assert.ok(req.headers.some((x) => x.name.toLowerCase() === "set-cookie"));
        return {
          ok: true,
          header_decision: {
            mutations: [{ name: "Set-Cookie", value: null }],
            stripped_cookies: true,
          },
        };
      },
    });
    const res = await h.fireWebRequest("onHeadersReceived", {
      requestId: "hr1",
      url: "https://news.test/img",
      originUrl: SITE_ORIGIN,
      type: "image",
      tabId: 1,
      responseHeaders: [
        { name: "Set-Cookie", value: "track=1; Path=/" },
        { name: "ETag", value: "\"abc\"" },
        { name: "Content-Type", value: "image/png" },
      ],
    });
    assert.ok(Array.isArray(res.responseHeaders));
    assert.ok(!res.responseHeaders.some((x) => x.name.toLowerCase() === "set-cookie"));
    assert.ok(res.responseHeaders.some((x) => x.name.toLowerCase() === "content-type"));
  });
});

describe("zen-shield background: site actions (wipe / clearCache / retry)", () => {
  test("site wipe uses one fixed browsingData hostnames call and reports success", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const res = await h.sendMessage({ type: "site", host: "example.com", action: "wipe" });
    assert.equal(res.ok, true, "wipe envelope ok on success");
    assert.notEqual(res.data && res.data.ok, false);
    assert.equal(h.browsingDataCalls.length, 1, "one browsingData.remove call");
    const call = h.browsingDataCalls[0];
    assert.deepEqual(call.options, { hostnames: ["example.com"] }, "valid hostnames API, no origins split");
    assert.deepEqual(
      call.types,
      { cookies: true, localStorage: true, indexedDB: true, serviceWorkers: true },
      "valid dataTypes; no unsupported cacheStorage"
    );
    assert.ok(!("origins" in call.options), "must not use origins split");
    assert.ok(!call.types.cacheStorage, "cacheStorage not part of site wipe API");
  });

  test("site wipe reports failure when browsingData rejects (no false success)", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    h.browsingDataHandler = async () => {
      throw new Error("browsingData denied");
    };
    const res = await h.sendMessage({ type: "site", host: "example.com", action: "wipe" });
    assert.equal(res.ok, false, "wipe must fail when browsingData rejects");
    assert.equal(res.error.code, "wipe_failed");
    assert.equal(typeof res.error.message, "string");
    assert.equal(h.browsingDataCalls.length, 1, "single hostnames removal attempted");
  });

  test("burn-on-close uses the fixed hostnames API and suppresses wipe failures", async () => {
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: { config: { burn_on_close_hosts: ["burn.test"] } },
      browsingDataHandler: async () => {
        throw new Error("browsingData denied");
      },
    });
    await h.flush();
    await h.fireTabUpdated(2, { url: "https://burn.test/page" });
    await h.fireTabRemoved(2);
    await h.flush(6);
    assert.equal(h.browsingDataCalls.length, 1);
    assert.deepEqual(h.browsingDataCalls[0].options, { hostnames: ["burn.test"] });
    assert.deepEqual(h.browsingDataCalls[0].types, {
      cookies: true,
      localStorage: true,
      indexedDB: true,
      serviceWorkers: true,
    });
    assert.equal(h.errors.length, 0, "burn-on-close failure is swallowed");
  });

  test("clearCache clears cache and reloads active http(s) tab, not internal pages", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const res = await h.sendMessage({ type: "site", host: "news.test", action: "clearCache" });
    assert.equal(res.ok, true);
    assert.ok(
      h.browsingDataCalls.some((c) => c.types.cache === true),
      "cache cleared"
    );
    assert.ok(h.tabsReloadCalls.some((r) => r.tabId === 1), "active http tab reloaded");
    const reload = h.tabsReloadCalls.at(-1);
    assert.equal(reload.reloadProperties.bypassCache, true, "reload bypasses cache");

    // Internal active tab must not be reloaded.
    const h2 = await loadShieldBackground({
      tabs: [{ id: 9, windowId: 1, active: true, url: "about:blank" }],
    });
    await h2.flush();
    const res2 = await h2.sendMessage({ type: "site", host: "", action: "clearCache" });
    assert.equal(res2.ok, true);
    assert.equal(h2.tabsReloadCalls.length, 0, "internal tab not reloaded");
  });

  test("burn-on-close wipes only when the last tab for an allowlisted host closes", async () => {
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: { config: { burn_on_close_hosts: ["burn.test"] } },
    });
    await h.flush();
    await h.fireTabUpdated(2, { url: "https://burn.test/page" });
    await h.fireTabUpdated(3, { url: "https://burn.test/other" });
    await h.fireTabRemoved(2);
    assert.equal(h.browsingDataCalls.length, 0, "not wiped while another tab for host is open");
    await h.fireTabRemoved(3);
    await h.flush(6);
    assert.equal(h.browsingDataCalls.length, 1, "last close wipes site data once");
    assert.deepEqual(h.browsingDataCalls[0].options, { hostnames: ["burn.test"] });
    assert.deepEqual(h.browsingDataCalls[0].types, {
      cookies: true,
      localStorage: true,
      indexedDB: true,
      serviceWorkers: true,
    });
  });

  test("F9 clear-cache command clears cache and reloads active tab", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    await h.fireCommand("clear-cache");
    await h.flush();
    assert.ok(h.browsingDataCalls.some((c) => c.types.cache === true));
    assert.ok(h.tabsReloadCalls.some((r) => r.tabId === 1));
  });

  test("retry returns refreshed getState data envelope and re-runs init", async () => {
    let inits = 0;
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      coreHandler: (req) => {
        if (req.cmd === "init") {
          inits++;
          return inits === 1 ? { ok: false, error: "bad" } : { ok: true };
        }
        return { ok: true, stats: {}, domain_statuses: [] };
      },
    });
    await h.flush();
    assert.equal((await h.sendMessage({ type: "getState" })).data.ready, false);
    const retry = await h.sendMessage({ type: "retry" });
    assert.equal(retry.ok, true);
    assert.equal(retry.data.ready, true);
    assert.equal(retry.data.host, "news.test");
    assert.equal(inits, 2);
    assert.ok(Array.isArray(retry.data.domains));
    assert.equal(typeof retry.data.config, "object");
  });
});

describe("zen-shield background: removed features and no polling", () => {
  test("no dynamic content-script / UA / canvas code paths and no unused permission API access", async () => {
    const src = readText(path.join(SHIELD_EXT, "background.js"));
    for (const forbidden of [
      "contentScripts",
      "buildInjectedScriptCode",
      "wrappedJSObject",
      "getImageData",
      "toDataURL",
      "uaProfiles",
      "uaGlobal",
      "uaPerDomain",
      "canvasSeed",
      "notifications",
    ]) {
      assert.ok(!src.includes(forbidden), `background.js still references removed feature: ${forbidden}`);
    }
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: {
        config: {
          enabled: true,
          ua_global: "chrome",
          ua_per_domain: { "example.com": "chrome" },
          canvas_noise_hosts: ["example.com"],
        },
      },
    });
    await h.flush();
    await h.sendMessage({ type: "updateConfig", patch: { ua_global: "safari", canvas_noise_hosts: ["x.test"] } });
    await h.flush();
    assert.ok(!h.accessedBrowserProps.includes("contentScripts"), "contentScripts never accessed");
    assert.ok(!h.accessedBrowserProps.includes("notifications"), "notifications never accessed");
    assert.equal((h.contentScriptRegistrations || []).length, 0, "no content script registered");
  });

  test("event-driven refresh: no setInterval polling, tabs/storage listeners registered", async () => {
    const src = readText(path.join(SHIELD_EXT, "background.js"));
    assert.ok(!/setInterval\s*\(/.test(src), "background must not use setInterval polling");
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    assert.equal(h.clock.created.filter((t) => t.type === "interval").length, 0, "no intervals scheduled");
    assert.ok(h.browser.tabs.onActivated.listeners.length >= 1, "tabs.onActivated listener");
    assert.ok(h.browser.tabs.onUpdated.listeners.length >= 1, "tabs.onUpdated listener");
    assert.ok(h.browser.storage.onChanged._listenersRegistered.length >= 1, "storage.onChanged listener");
  });

  test("context menu copy-clean-url uses core clean_url without notifications", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    withCore(h, {
      clean_url: (req) => ({ ok: true, cleaned_url: "https://clean.test/path" }),
    });
    const menu = h.contextMenusCreated.find((m) => m.id === "zen-shield-copy-clean-url");
    assert.ok(menu, "clean URL context menu created");
    await h.fireContextMenuClick(
      { menuItemId: "zen-shield-copy-clean-url", linkUrl: "https://clean.test/path?utm_source=x" },
      ACTIVE_HTTP_TAB
    );
    await h.flush();
    assert.ok(h.clipboardCalls && h.clipboardCalls.includes("https://clean.test/path"), "clean URL copied");
    assert.ok(!h.notificationCalls, "no notifications created");
  });

  test("heuristic_learn_cname keeps DNS observation active when LAN DNS guard is off", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    let dnsDecisionCalls = 0;
    let sawIsMainFrame = null;
    withCore(h, {
      on_dns_resolved: (req) => {
        dnsDecisionCalls++;
        sawIsMainFrame = req.is_main_frame;
        return { ok: true, before_request: { cancel: false } };
      },
    });
    h.dnsHandler = async () => ({
      addresses: ["93.184.216.34"],
      canonicalName: "sub.online-metrix.net.",
    });
    await h.sendMessage({
      type: "updateConfig",
      patch: {
        lan_guard_enabled: false,
        lan_block_dns_rebinding: false,
        lan_block_cname_cloaking: false,
        heuristic_enabled: true,
        heuristic_learn_cname: true,
      },
    });
    await h.fireWebRequest("onBeforeRequest", subresource({ requestId: "cname-learn-only" }));
    assert.equal(h.dnsCalls.length, 1, "dns.resolve runs for CNAME learning");
    assert.equal(dnsDecisionCalls, 1, "core on_dns_resolved called for CNAME learning");
    assert.equal(sawIsMainFrame, false, "subresource sends is_main_frame=false");
  });

  test("handleSiteAction pause/resume persists before core and rolls back on storage/WASM failure", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const wasmConfigs = [];
    let failUpdateConfig = false;
    withCore(h, {
      update_config: (req) => {
        if (failUpdateConfig) return { ok: false, error: "wasm_reject" };
        wasmConfigs.push(JSON.parse(JSON.stringify(req.config)));
        return { ok: true };
      },
    });

    // Storage failure during pause: persist-first means core is not mutated and config unchanged.
    const origSet = h.browser.storage.local.set;
    h.browser.storage.local.set = async () => {
      throw new Error("storage quota");
    };
    const pauseFail = await h.sendMessage({
      type: "site",
      action: "pause",
      host: "site.test",
    });
    assert.equal(pauseFail.ok, false);
    assert.equal(pauseFail.error.code, "config_failed");
    assert.equal(wasmConfigs.length, 0, "core not updated before storage succeeds");
    assert.deepEqual((await h.sendMessage({ type: "getState" })).data.config.allowlist_hosts, []);

    // Restore storage, pause succeeds.
    h.browser.storage.local.set = origSet;
    const pauseOk = await h.sendMessage({
      type: "site",
      action: "pause",
      host: "site.test",
    });
    assert.equal(pauseOk.ok, true);
    assert.deepEqual(wasmConfigs[wasmConfigs.length - 1].allowlist_hosts, ["site.test"]);
    assert.equal(typeof pauseOk.data.revision, "number", "pause returns revision");

    // Storage failure during resume: core unchanged, config stays paused.
    h.browser.storage.local.set = async () => {
      throw new Error("storage quota");
    };
    const resumeFail = await h.sendMessage({
      type: "site",
      action: "resume",
      host: "site.test",
    });
    assert.equal(resumeFail.ok, false);
    assert.equal(resumeFail.error.code, "config_failed");
    assert.deepEqual(wasmConfigs[wasmConfigs.length - 1].allowlist_hosts, ["site.test"]);
    assert.deepEqual((await h.sendMessage({ type: "getState" })).data.config.allowlist_hosts, ["site.test"]);

    // Restore storage, fail WASM update_config -> storage rolled back to previous config, config unchanged.
    h.browser.storage.local.set = origSet;
    failUpdateConfig = true;
    const wasmFail = await h.sendMessage({
      type: "site",
      action: "resume",
      host: "site.test",
    });
    assert.equal(wasmFail.ok, false);
    assert.equal(wasmFail.error.code, "config_failed");
    assert.deepEqual((await h.sendMessage({ type: "getState" })).data.config.allowlist_hosts, ["site.test"]);
    assert.deepEqual(h.storageStore.config.allowlist_hosts, ["site.test"]);
  });
});

describe("zen-shield background: v1.0 revision queue, backup, learned state", () => {
  test("revision increments on config mutations and stale baseRevision is rejected", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const r0 = (await h.sendMessage({ type: "getState" })).data.revision;
    assert.equal(typeof r0, "number");
    const up = await h.sendMessage({
      type: "updateConfig",
      patch: { gpc_enabled: false },
      baseRevision: r0,
    });
    assert.equal(up.ok, true);
    assert.equal(up.data.revision, r0 + 1);
    assert.equal(up.data.config.gpc_enabled, false);
    assert.equal(typeof up.data.stats, "object");

    const stale = await h.sendMessage({
      type: "updateConfig",
      patch: { gpc_enabled: true },
      baseRevision: r0,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, "stale_revision");
    const st = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(st.config.gpc_enabled, false, "stale patch must not apply");
    assert.equal(st.revision, r0 + 1);

    const badRev = await h.sendMessage({
      type: "updateConfig",
      patch: { gpc_enabled: true },
      baseRevision: "1",
    });
    assert.equal(badRev.ok, false);
    assert.equal(badRev.error.code, "stale_revision");

    // No-op update keeps revision stable.
    const noop = await h.sendMessage({
      type: "updateConfig",
      patch: { gpc_enabled: false },
      baseRevision: r0 + 1,
    });
    assert.equal(noop.ok, true);
    assert.equal(noop.data.revision, r0 + 1);
  });

  test("mutations serialize through one queue: concurrent same baseRevision yields one stale", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const r0 = (await h.sendMessage({ type: "getState" })).data.revision;
    const [a, b] = await Promise.all([
      h.sendMessage({ type: "updateConfig", patch: { gpc_enabled: false }, baseRevision: r0 }),
      h.sendMessage({ type: "updateConfig", patch: { referer_trim_enabled: false }, baseRevision: r0 }),
    ]);
    const results = [a, b];
    const ok = results.filter((x) => x.ok === true);
    const stale = results.filter((x) => x.ok === false && x.error.code === "stale_revision");
    assert.equal(ok.length, 1, "exactly one concurrent mutation with same baseRevision commits");
    assert.equal(stale.length, 1, "the other is rejected stale_revision");
    const st = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(st.revision, r0 + 1);
    assert.equal(st.config.gpc_enabled, false);
    assert.equal(st.config.referer_trim_enabled, true, "stale mutation did not leak");
  });

  test("storage is written before core update_config; rollback preserves revision", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const order = [];
    const origSet = h.browser.storage.local.set;
    h.browser.storage.local.set = async (obj) => {
      order.push("storage:" + Object.keys(obj).join(","));
      return origSet(obj);
    };
    withCore(h, {
      update_config: (req) => {
        order.push("core");
        return { ok: true };
      },
    });
    const r0 = (await h.sendMessage({ type: "getState" })).data.revision;
    const res = await h.sendMessage({ type: "updateConfig", patch: { gpc_enabled: false } });
    assert.equal(res.ok, true);
    const storageIdx = order.findIndex((x) => x.startsWith("storage:"));
    const coreIdx = order.indexOf("core");
    assert.ok(storageIdx >= 0 && coreIdx >= 0 && storageIdx < coreIdx, `storage must precede core: ${order}`);
    assert.equal(res.data.revision, r0 + 1);

    // Storage failure: config_failed, revision unchanged, core never updated.
    h.browser.storage.local.set = async () => {
      throw new Error("quota");
    };
    const coreBefore = h.wasm.calls.filter((c) => c.cmd === "update_config").length;
    const fail = await h.sendMessage({ type: "updateConfig", patch: { gpc_enabled: true } });
    assert.equal(fail.ok, false);
    assert.equal(fail.error.code, "config_failed");
    assert.equal(h.wasm.calls.filter((c) => c.cmd === "update_config").length, coreBefore);
    const st = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(st.revision, r0 + 1);
    assert.equal(st.config.gpc_enabled, false);

    // WASM failure after storage: rollback storage + core, revision unchanged.
    h.browser.storage.local.set = origSet;
    let rejectNext = true;
    withCore(h, {
      update_config: (req) => {
        if (rejectNext) {
          rejectNext = false;
          return { ok: false, error: "wasm_reject" };
        }
        return { ok: true };
      },
    });
    const wasmFail = await h.sendMessage({ type: "updateConfig", patch: { gpc_enabled: true } });
    assert.equal(wasmFail.ok, false);
    assert.equal(wasmFail.error.code, "config_failed");
    const st2 = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(st2.revision, r0 + 1);
    assert.equal(st2.config.gpc_enabled, false);
    assert.equal(h.storageStore.config.gpc_enabled, false, "storage rolled back to previous config");
    assert.ok(h.storageSetCalls.some((c) => c.obj && c.obj.config && c.obj.config.gpc_enabled === false));
  });

  test("resetConfig supports only scope settings; stale baseRevision rejected; lists reset", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB], coreStats: { blocked_trackers: 4, learned_trackers: 2 } });
    await h.flush();
    const r0 = (await h.sendMessage({ type: "getState" })).data.revision;
    const badScope = await h.sendMessage({ type: "resetConfig", scope: "all" });
    assert.equal(badScope.ok, false);
    assert.equal(badScope.error.code, "invalid_config");
    const stale = await h.sendMessage({ type: "resetConfig", scope: "settings", baseRevision: r0 - 1 });
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, "stale_revision");
    await h.sendMessage({ type: "updateConfig", patch: { allowlist_hosts: ["a.test"], burn_on_close_hosts: ["b.test"], gpc_enabled: false } });
    const revBefore = (await h.sendMessage({ type: "getState" })).data.revision;
    const reset = await h.sendMessage({ type: "resetConfig", scope: "settings", baseRevision: revBefore });
    assert.equal(reset.ok, true);
    assert.equal(reset.data.revision, revBefore + 1);
    assert.equal(reset.data.config.gpc_enabled, true);
    assert.deepEqual(reset.data.config.allowlist_hosts, []);
    assert.deepEqual(reset.data.config.burn_on_close_hosts, []);
    const st = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(st.stats.blocked, 4, "resetConfig keeps stats");
    assert.equal(st.stats.learnedTrackers, 2, "resetConfig keeps learner count");
    assert.equal(h.wasm.calls.filter((c) => c.cmd === "clear_learned" || c.cmd === "reset_stats").length, 0,
      "resetConfig must not clear learned/learned stats");
  });

  test("clearLearned calls core then persists override-preserving snapshot and bumps revision", async () => {
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: {
        heuristicSnapshot: {
          domains: {
            "learned.test": {
              first_parties: ["a.test", "b.test"],
              signals: { cookie_entropy: true },
              learned_state: "cookieblock",
              user_override: null,
              last_seen_ms: 123,
            },
            "manual.test": {
              first_parties: [],
              signals: {},
              learned_state: "allow",
              user_override: "block",
              last_seen_ms: 456,
            },
          },
        },
      },
    });
    await h.flush();
    const calls = [];
    const snapshot = {
      domains: {
        "manual.test": {
          first_parties: [],
          signals: {},
          learned_state: "allow",
          user_override: "block",
          last_seen_ms: 999,
        },
      },
    };
    const statsAfter = {
      requests_evaluated: 0,
      blocked_lan: 0,
      blocked_dns_rebind: 0,
      blocked_cname: 0,
      blocked_trackers: 0,
      cookieblocked: 0,
      urls_cleaned: 0,
      params_stripped: 0,
      redirects_unwrapped: 0,
      referers_trimmed: 0,
      learned_trackers: 0,
    };
    withCore(h, {
      clear_learned: (req) => {
        calls.push(req.cmd);
        return { ok: true, stats: statsAfter };
      },
      export_state: (req) => {
        calls.push(req.cmd);
        return { ok: true, snapshot, stats: statsAfter };
      },
      get_state: () => ({ ok: true, stats: statsAfter, domain_statuses: [] }),
    });
    const r0 = (await h.sendMessage({ type: "getState" })).data.revision;
    const res = await h.sendMessage({ type: "clearLearned" });
    assert.equal(res.ok, true);
    assert.deepEqual(calls, ["export_state", "clear_learned", "export_state"],
      "pre-clear snapshot, clear_learned, then post-clear export_state");
    assert.equal(res.data.revision, r0 + 1);
    assert.equal(typeof res.data.stats, "object");
    assert.ok(h.storageStore.heuristicSnapshot, "snapshot persisted");
    assert.ok(h.storageStore.heuristicSnapshot.domains["manual.test"], "manual override kept in snapshot");
    assert.equal(h.storageStore.heuristicSnapshot.domains["learned.test"], undefined, "learned record cleared");
    assert.equal(h.storageStore.revision, r0 + 1);
    // Config + stats untouched by clearLearned.
    assert.equal(h.wasm.calls.filter((c) => c.cmd === "reset_stats").length, 0);
    assert.ok(h.storageSetCalls.some((c) => c.obj && "heuristicSnapshot" in c.obj));

    // clearLearned not_ready when WASM unavailable.
    const hOff = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      coreHandler: (req) => (req.cmd === "init" ? { ok: false, error: "boom" } : defaultCoreResponse(req, hOff)),
    });
    await hOff.flush();
    const offRes = await hOff.sendMessage({ type: "clearLearned" });
    assert.equal(offRes.ok, false);
    assert.equal(offRes.error.code, "not_ready");
  });

  test("resetStats calls core reset_stats only and returns zeroed stats + revision", async () => {
    let resetCalls = 0;
    const zero = {
      requests_evaluated: 0,
      blocked_lan: 0,
      blocked_dns_rebind: 0,
      blocked_cname: 0,
      blocked_trackers: 0,
      cookieblocked: 0,
      urls_cleaned: 0,
      params_stripped: 0,
      redirects_unwrapped: 0,
      referers_trimmed: 0,
      learned_trackers: 0,
    };
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      coreStats: { blocked_lan: 3, cookieblocked: 2, urls_cleaned: 1 },
      coreHandler: (req, idx, harness) => {
        if (req.cmd === "reset_stats") {
          resetCalls++;
          return { ok: true, stats: zero };
        }
        return defaultCoreResponse(req, harness);
      },
    });
    await h.flush();
    const r0 = (await h.sendMessage({ type: "getState" })).data.revision;
    const res = await h.sendMessage({ type: "resetStats" });
    assert.equal(res.ok, true);
    assert.equal(resetCalls, 1);
    assert.deepEqual(res.data.stats, { blocked: 0, cookieblocked: 0, urlsCleaned: 0, learnedTrackers: 0 });
    assert.equal(res.data.revision, r0, "resetStats does not bump config revision");
    // init/retry/updateConfig must never call reset_stats.
    await h.sendMessage({ type: "updateConfig", patch: { gpc_enabled: false } });
    await h.sendMessage({ type: "retry" });
    assert.equal(resetCalls, 1, "no unintended reset_stats calls");
  });

  test("exportSettings/importSettings validate strictly and commit atomically", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    await h.sendMessage({
      type: "updateConfig",
      patch: {
        gpc_enabled: false,
        tracking_threshold: 4,
        dns_timeout_ms: 40,
        allowlist_hosts: ["paused.example"],
        burn_on_close_hosts: ["burn.example"],
      },
    });
    const exp = await h.sendMessage({ type: "exportSettings" });
    assert.equal(exp.ok, true);
    const backup = exp.data.backup;
    assert.equal(backup.schema, 1);
    assert.equal(backup.config.gpc_enabled, false);
    assert.equal(backup.config.tracking_threshold, 4);
    assert.deepEqual(backup.config.allowlist_hosts, ["paused.example"]);
    assert.equal(typeof backup.exportedAt, "string");
    assert.equal(typeof exp.data.json, "string");
    assert.deepEqual(JSON.parse(exp.data.json), backup);
    assert.ok(!("domains" in backup) && !("heuristicSnapshot" in backup), "config-only backup");

    // Mutate then import valid JSON.
    await h.sendMessage({ type: "updateConfig", patch: { gpc_enabled: true, tracking_threshold: 3, allowlist_hosts: [], burn_on_close_hosts: [] } });
    const revBefore = (await h.sendMessage({ type: "getState" })).data.revision;
    const okImport = await h.sendMessage({ type: "importSettings", json: exp.data.json });
    assert.equal(okImport.ok, true);
    assert.equal(okImport.data.config.gpc_enabled, false);
    assert.equal(okImport.data.config.tracking_threshold, 4);
    assert.deepEqual(okImport.data.config.allowlist_hosts, ["paused.example"]);
    assert.equal(okImport.data.revision, revBefore + 1);
    assert.deepEqual(h.storageStore.config, okImport.data.config);

    // Import via backup object.
    const okImport2 = await h.sendMessage({ type: "importSettings", backup });
    assert.equal(okImport2.ok, true);
    assert.equal(okImport2.data.config.dns_timeout_ms, 40);

    // Invalid imports are atomic: no config/revision/storage/core changes.
    const stBefore = (await h.sendMessage({ type: "getState" })).data;
    const configBefore = JSON.stringify(stBefore.config);
    const revNow = stBefore.revision;
    const coreBefore = h.wasm.calls.filter((c) => c.cmd === "update_config").length;
    const storageBefore = h.storageSetCalls.length;
    const goodConfig = backup.config;
    const invalid = [
      "not json",
      JSON.stringify({ schema: 2, config: goodConfig }),
      JSON.stringify({ schema: 1, config: "bad" }),
      JSON.stringify({ schema: 1, config: goodConfig, extra: true }),
      JSON.stringify({ schema: 1, config: { ...goodConfig, unknown_key: 1 } }),
      JSON.stringify({ schema: 1, config: { ...goodConfig, enabled: "yes" } }),
      JSON.stringify({ schema: 1, config: { ...goodConfig, tracking_threshold: 99 } }),
      JSON.stringify({ schema: 1, config: { ...goodConfig, tracking_threshold: 3.5 } }),
      JSON.stringify({ schema: 1, config: { ...goodConfig, dns_timeout_ms: 1 } }),
      JSON.stringify({ schema: 1, config: { ...goodConfig, allowlist_hosts: "x.test" } }),
      JSON.stringify({ schema: 1, config: { ...goodConfig, allowlist_hosts: ["bad host"] } }),
      JSON.stringify({ schema: 1, config: { ...goodConfig, allowlist_hosts: [123] } }),
      JSON.stringify({ schema: 1, config: goodConfig, exportedAt: {} }),
    ];
    for (const raw of invalid) {
      const r = await h.sendMessage({ type: "importSettings", json: raw });
      assert.equal(r.ok, false, `invalid import accepted: ${raw}`);
      assert.equal(r.error.code, "invalid_backup");
    }
    const stAfter = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(JSON.stringify(stAfter.config), configBefore, "invalid import changed config");
    assert.equal(stAfter.revision, revNow, "invalid import bumped revision");
    assert.equal(h.wasm.calls.filter((c) => c.cmd === "update_config").length, coreBefore);
    assert.equal(h.storageSetCalls.length, storageBefore);

    // Storage failure during valid import -> config_failed, unchanged.
    const origSet = h.browser.storage.local.set;
    h.browser.storage.local.set = async () => {
      throw new Error("quota");
    };
    const failImport = await h.sendMessage({
      type: "importSettings",
      json: JSON.stringify({ schema: 1, config: { ...goodConfig, gpc_enabled: true } }),
    });
    assert.equal(failImport.ok, false);
    assert.equal(failImport.error.code, "config_failed");
    h.browser.storage.local.set = origSet;
    const stFinal = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(JSON.stringify(stFinal.config), configBefore);
    assert.equal(stFinal.revision, revNow);
  });

  test("invalid_snapshot from core clears stored snapshot and retries once without snapshot", async () => {
    const snapshot = {
      domains: {
        "bad.test": {
          first_parties: ["a.test"],
          signals: {},
          learned_state: "cookieblock",
          user_override: null,
          last_seen_ms: 123,
        },
      },
    };
    const initCalls = [];
    const handler = (req, idx, harness) => {
      if (req.cmd === "init") {
        initCalls.push(clone(req));
        if (req.snapshot) return { ok: false, error: "invalid_snapshot" };
        return { ok: true, stats: {} };
      }
      return defaultCoreResponse(req, harness);
    };
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: { heuristicSnapshot: snapshot },
      coreHandler: handler,
    });
    await h.flush();
    const st = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(st.ready, true, "recovers by retrying without snapshot");
    assert.equal(st.error, null);
    assert.equal(initCalls.length, 2, "init attempted twice");
    assert.ok(initCalls[0].snapshot, "first init carried snapshot");
    assert.equal(initCalls[1].snapshot, null, "retry omits snapshot");
    assert.equal(h.storageStore.heuristicSnapshot, undefined, "stored snapshot cleared");
    assert.ok(h.storageRemoveCalls.some((ks) => ks.includes("heuristicSnapshot")));
  });

  test("malformed or oversized stored snapshots are rejected before init", async () => {
    const oversized = { domains: {} };
    for (let i = 0; i < 501; i++) {
      oversized.domains[`t${i}.test`] = {
        first_parties: [],
        signals: {},
        learned_state: "allow",
        user_override: null,
        last_seen_ms: 1,
      };
    }
    for (const badSnapshot of [
      { domains: "not-object" },
      { domains: { "bad host": { first_parties: [], signals: {}, learned_state: "allow", user_override: null, last_seen_ms: 1 } } },
      { domains: { "ok.test": { first_parties: "nope" } } },
      { domains: { "ok.test": { learned_state: "weird" } } },
      { domains: { "ok.test": { user_override: "weird" } } },
      oversized,
    ]) {
      const initCalls = [];
      const handler = (req, idx, harness) => {
        if (req.cmd === "init") {
          initCalls.push(clone(req));
          return { ok: true, stats: {} };
        }
        return defaultCoreResponse(req, harness);
      };
      const h = await loadShieldBackground({
        tabs: [ACTIVE_HTTP_TAB],
        initialStorage: { heuristicSnapshot: badSnapshot },
        coreHandler: handler,
      });
      await h.flush();
      const st = (await h.sendMessage({ type: "getState" })).data;
      assert.equal(st.ready, true, "still ready after dropping bad snapshot");
      assert.equal(initCalls.length, 1);
      assert.equal(initCalls[0].snapshot, null, "bad snapshot not passed to core init");
      assert.equal(h.storageStore.heuristicSnapshot, undefined);
    }
  });

  test("late resolution after init timeout cannot mark ready; retry recovers", async () => {
    const clock = new FakeClock();
    let releaseFetch = null;
    let fetchCount = 0;
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      clock,
      coreHandler: (req, idx, harness) => (req.cmd === "init" ? { ok: true } : defaultCoreResponse(req, harness)),
      wasmControl: {
        fetchHook: () => {
          fetchCount++;
          if (fetchCount === 1) {
            return {
              ok: true,
              status: 200,
              arrayBuffer: () =>
                new Promise((resolve) => {
                  releaseFetch = () => resolve(new ArrayBuffer(8));
                }),
            };
          }
          return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) };
        },
      },
    });
    await h.flush();
    clock.tick(2100);
    await h.flush();
    let st = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(st.ready, false);
    assert.equal(st.error, "init_timeout");
    releaseFetch();
    await h.flush();
    await h.flush();
    st = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(st.ready, false, "late timed-out init must not become ready");
    const retry = await h.sendMessage({ type: "retry" });
    assert.equal(retry.ok, true);
    assert.equal(retry.data.ready, true);
  });
});

describe("zen-shield background: v1.0 pipeline and wipe additions", () => {
  test("request method is forwarded (POST preserved, missing defaults GET)", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    withCore(h, {
      on_before_request: () => ({ ok: true, before_request: {} }),
    });
    await h.fireWebRequest("onBeforeRequest", {
      requestId: "post1",
      url: "https://news.test/form?utm_source=x",
      originUrl: "https://news.test/",
      type: "main_frame",
      tabId: 1,
      method: "POST",
    });
    let call = h.wasm.calls.filter((c) => c.cmd === "on_before_request").at(-1);
    assert.equal(call.method, "POST", "POST method forwarded");
    assert.equal(call.is_main_frame, true);
    await h.fireWebRequest("onBeforeRequest", subresource({ requestId: "get1", method: undefined }));
    call = h.wasm.calls.filter((c) => c.cmd === "on_before_request").at(-1);
    assert.equal(call.method, "GET", "missing method defaults to GET");
  });

  test("main_frame flag forwarded to header handlers including headers received", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const seen = {};
    withCore(h, {
      on_before_send_headers: (req) => {
        seen.send = req;
        return { ok: true, header_decision: {} };
      },
      on_headers_received: (req) => {
        seen.recv = req;
        return { ok: true, header_decision: {} };
      },
    });
    await h.fireWebRequest("onBeforeSendHeaders", {
      requestId: "hm1",
      url: "https://allowed.test/page",
      originUrl: "",
      type: "main_frame",
      tabId: 7,
      requestHeaders: [{ name: "Accept", value: "*/*" }],
    });
    assert.ok(seen.send, "on_before_send_headers called for main frame");
    assert.equal(seen.send.is_main_frame, true);
    assert.equal(initiatorOf(seen.send), "");
    await h.fireWebRequest("onHeadersReceived", {
      requestId: "hr2",
      url: "https://allowed.test/page",
      originUrl: "",
      type: "main_frame",
      tabId: 7,
      responseHeaders: [{ name: "Set-Cookie", value: "a=b; Path=/" }],
    });
    assert.ok(seen.recv, "on_headers_received called for main frame");
    assert.equal(seen.recv.is_main_frame, true);
    assert.equal(initiatorOf(seen.recv), "");
  });

  test("restored startup tab URL fills initiator fallback for subresources", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    await h.fireWebRequest("onBeforeRequest", {
      requestId: "restored-1",
      url: "https://cdn.tracker.test/x.js",
      type: "script",
      tabId: 1,
      method: "GET",
    });
    const call = h.wasm.calls.filter((c) => c.cmd === "on_before_request").at(-1);
    assert.equal(initiatorOf(call), "https://news.test/article");
  });

  test("site wipe expands suffix-matched open tabs, clears via executeScript, never touches other hosts", async () => {
    const tabs = [
      ACTIVE_HTTP_TAB,
      { id: 2, windowId: 1, active: false, url: "http://example.com/a" },
      { id: 3, windowId: 1, active: false, url: "http://sub.example.com/b" },
      { id: 4, windowId: 1, active: false, url: "http://notexample.com/c" },
      { id: 5, windowId: 1, active: false, url: "about:blank" },
    ];
    const h = await loadShieldBackground({ tabs });
    await h.flush();
    const res = await h.sendMessage({ type: "site", action: "wipe", host: "example.com" });
    assert.equal(res.ok, true, `wipe failed: ${JSON.stringify(res)}`);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.hosts, 2, "host + matching subdomain host");
    assert.equal(h.browsingDataCalls.length, 1);
    const hostnames = h.browsingDataCalls[0].options.hostnames;
    assert.ok(hostnames.includes("example.com") && hostnames.includes("sub.example.com"));
    assert.ok(!hostnames.includes("notexample.com"), "suffix lookalike host must not be wiped");
    assert.deepEqual(h.browsingDataCalls[0].types, {
      cookies: true,
      localStorage: true,
      indexedDB: true,
      serviceWorkers: true,
    });
    const executedTabs = h.tabsExecuteScriptCalls.map((c) => c.tabId).sort();
    assert.deepEqual(executedTabs, [2, 3], "executeScript only on matching http tabs");
    for (const call of h.tabsExecuteScriptCalls) {
      assert.match(call.details.code, /localStorage\.clear/);
      assert.match(call.details.code, /sessionStorage\.clear/);
      assert.match(call.details.code, /caches/);
      assert.match(call.details.code, /indexedDB/);
      assert.match(call.details.code, /deleteDatabase/);
    }
    assert.equal(res.data.results.length, 2);
    assert.ok(res.data.results.every((r) => r.ok === true));
  });

  test("site wipe ignores executeScript failures but fails when browsingData rejects", async () => {
    const tabs = [
      ACTIVE_HTTP_TAB,
      { id: 2, windowId: 1, active: false, url: "http://example.com/a" },
      { id: 3, windowId: 1, active: false, url: "http://sub.example.com/b" },
    ];
    const h = await loadShieldBackground({ tabs, tabsExecuteScriptFailFor: [2] });
    await h.flush();
    const ok = await h.sendMessage({ type: "site", action: "wipe", host: "example.com" });
    assert.equal(ok.ok, true, "browsingData resolved so wipe reports ok");
    assert.equal(h.tabsExecuteScriptCalls.length, 2, "attempted both tabs");
    const failed = ok.data.results.find((r) => r.tabId === 2);
    const passed = ok.data.results.find((r) => r.tabId === 3);
    assert.equal(failed.ok, false);
    assert.equal(passed.ok, true);

    const h2 = await loadShieldBackground({
      tabs,
      browsingDataHandler: async () => {
        throw new Error("browsingData failed");
      },
    });
    await h2.flush();
    const err = await h2.sendMessage({ type: "site", action: "wipe", host: "example.com" });
    assert.equal(err.ok, false);
    assert.equal(err.error.code, "wipe_failed");
    assert.equal(h2.tabsExecuteScriptCalls.length, 2, "still best-effort executes cleanup");
  });

  test("burn-on-close suffix matching keeps parent/sibling tab until last matching closes", async () => {
    const h = await loadShieldBackground({
      tabs: [
        ACTIVE_HTTP_TAB,
        { id: 2, windowId: 1, active: false, url: "http://sub.example.com/a" },
        { id: 3, windowId: 1, active: false, url: "https://example.com/" },
        { id: 4, windowId: 1, active: false, url: "https://other.test/" },
      ],
      initialStorage: { config: { burn_on_close_hosts: ["example.com"] } },
    });
    await h.flush();
    // Closing sub.example.com while parent example.com is still open must not wipe.
    await h.fireTabRemoved(2);
    await h.flush(6);
    assert.equal(h.browsingDataCalls.length, 0, "not wiped while parent example.com tab remains");
    // Closing unrelated other.test does nothing.
    await h.fireTabRemoved(4);
    await h.flush(6);
    assert.equal(h.browsingDataCalls.length, 0, "unrelated host close does not wipe");
    // Closing the last matching tab (example.com) wipes.
    await h.fireTabRemoved(3);
    await h.flush(8);
    assert.equal(h.browsingDataCalls.length, 1, "last matching tab close wipes");
    const hosts = h.browsingDataCalls[0].options.hostnames;
    assert.ok(hosts.includes("example.com"), `entry host wipes: ${hosts}`);
    assert.deepEqual(h.browsingDataCalls[0].types, {
      cookies: true,
      localStorage: true,
      indexedDB: true,
      serviceWorkers: true,
    });
  });

  test("burn-on-close wipes subdomain closed alone when entry matches suffix", async () => {
    const h = await loadShieldBackground({
      tabs: [
        ACTIVE_HTTP_TAB,
        { id: 2, windowId: 1, active: false, url: "http://sub.example.com/a" },
      ],
      initialStorage: { config: { burn_on_close_hosts: ["example.com"] } },
    });
    await h.flush();
    await h.fireTabRemoved(2);
    await h.flush(8);
    assert.equal(h.browsingDataCalls.length, 1);
    const hosts = h.browsingDataCalls[0].options.hostnames;
    assert.ok(hosts.includes("example.com") && hosts.includes("sub.example.com"),
      `expected entry + closed subdomain, got ${JSON.stringify(hosts)}`);
  });

  test("late DNS resolution after timeout is not cached by timed-out lookup", async () => {
    const clock = new FakeClock();
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB], clock });
    await h.flush();
    const resolvers = [];
    h.dnsHandler = () =>
      new Promise((resolve) => {
        resolvers.push(resolve);
      });
    const p1 = h.fireWebRequest("onBeforeRequest", subresource({ requestId: "late1" }));
    await h.flush();
    clock.tick(30);
    await h.flush();
    await p1;
    assert.equal(resolvers.length, 1);
    // Resolve the abandoned lookup late; it must not populate the cache.
    resolvers[0]({ addresses: ["93.184.216.34"], canonicalName: "" });
    await h.flush();
    const p2 = h.fireWebRequest("onBeforeRequest", subresource({ requestId: "late2" }));
    await h.flush();
    clock.tick(30);
    await h.flush();
    await p2;
    assert.equal(resolvers.length, 2, "second request performs a fresh resolve");
  });
});

describe("zen-shield background: v1.0 startup revision and allowlisted main-frame", () => {
  test("stored revision is restored at startup and subsequent mutation increments it", async () => {
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: { revision: 5, config: { gpc_enabled: true } },
    });
    await h.flush();
    const st = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(st.revision, 5);
    const up = await h.sendMessage({
      type: "updateConfig",
      patch: { gpc_enabled: false },
      baseRevision: 5,
    });
    assert.equal(up.ok, true);
    assert.equal(up.data.revision, 6);
    assert.equal(h.storageStore.revision, 6);
  });

  test("allowlisted main-frame direct navigation forwards empty initiator and config", async () => {
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: { config: { allowlist_hosts: ["allowed.test"] } },
    });
    await h.flush();
    let seen = null;
    withCore(h, {
      on_before_request: (req) => {
        seen = req;
        return { ok: true, before_request: { cancel: false, redirect_url: null } };
      },
    });
    const res = await h.fireWebRequest("onBeforeRequest", {
      requestId: "allow-mf",
      url: "https://allowed.test/page?utm_source=keep",
      type: "main_frame",
      tabId: 9,
      method: "GET",
    });
    assert.ok(!res || res.cancel !== true, "allowlisted main-frame not blocked");
    assert.ok(seen, "core consulted");
    assert.equal(seen.url, "https://allowed.test/page?utm_source=keep");
    assert.equal(initiatorOf(seen) || "", "");
    assert.equal(seen.is_main_frame, true);
    assert.equal(seen.method, "GET");
    const init = h.wasm.calls.find((c) => c.cmd === "init");
    assert.ok(init.config.allowlist_hosts.includes("allowed.test"), "allowlist passed to core init");
  });
});

describe("zen-shield background: v1.0 Wave 3 regressions", () => {
  test("clearLearned storage failure rolls back core learner, snapshot, revision and returns error", async () => {
    const oldSnapshot = {
      version: 1,
      domains: {
        "learned.test": {
          first_parties: ["a.test", "b.test"],
          signals: { cookie_entropy: true },
          learned_state: "cookieblock",
          user_override: null,
          last_seen_ms: 111,
        },
        "manual.test": {
          first_parties: [],
          signals: {},
          learned_state: "allow",
          user_override: "block",
          last_seen_ms: 222,
        },
      },
    };
    const statsFor = (domains) => ({
      requests_evaluated: 0,
      blocked_lan: 0,
      blocked_dns_rebind: 0,
      blocked_cname: 0,
      blocked_trackers: 0,
      cookieblocked: 0,
      urls_cleaned: 0,
      params_stripped: 0,
      redirects_unwrapped: 0,
      referers_trimmed: 0,
      learned_trackers: domains.filter((d) => d.effective_state !== "allow").length,
    });
    const statusesFor = (snapshot) =>
      Object.entries((snapshot && snapshot.domains) || {}).map(([domain, rec]) => ({
        domain,
        effective_state: rec.user_override || rec.learned_state || "allow",
        learned_state: rec.learned_state || "allow",
        user_override: rec.user_override || null,
        seen_sites: (rec.first_parties || []).length,
        signals: rec.signals || {},
      }));
    let currentSnapshot = clone(oldSnapshot);
    let currentDomains = statusesFor(currentSnapshot);
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      initialStorage: { heuristicSnapshot: oldSnapshot, revision: 3, config: { gpc_enabled: true } },
      coreHandler: (req, idx, harness) => {
        if (req.cmd === "init") {
          if (req.snapshot) {
            currentSnapshot = clone(req.snapshot);
            currentDomains = statusesFor(currentSnapshot);
          }
          return { ok: true, stats: statsFor(currentDomains) };
        }
        if (req.cmd === "export_state") {
          return { ok: true, snapshot: clone(currentSnapshot), stats: statsFor(currentDomains) };
        }
        if (req.cmd === "clear_learned") {
          const manual = currentSnapshot.domains["manual.test"];
          currentSnapshot = manual
            ? { version: 1, domains: { "manual.test": clone(manual) } }
            : { version: 1, domains: {} };
          currentDomains = statusesFor(currentSnapshot);
          return { ok: true, stats: statsFor(currentDomains) };
        }
        if (req.cmd === "import_state") {
          currentSnapshot = clone(req.snapshot || { version: 1, domains: {} });
          currentDomains = statusesFor(currentSnapshot);
          return { ok: true, stats: statsFor(currentDomains) };
        }
        if (req.cmd === "get_state") {
          return { ok: true, stats: statsFor(currentDomains), domain_statuses: clone(currentDomains) };
        }
        return defaultCoreResponse(req, harness);
      },
    });
    await h.flush();
    const baseline = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(baseline.revision, 3);
    assert.ok(baseline.domains.some((d) => d.domain === "learned.test" && d.effectiveState === "cookieblock"));
    assert.equal(baseline.stats.learnedTrackers, 2);

    // Fail the snapshot/revision persistence write during clearLearned.
    const origSet = h.browser.storage.local.set;
    h.browser.storage.local.set = async () => {
      throw new Error("quota");
    };
    const res = await h.sendMessage({ type: "clearLearned" });
    h.browser.storage.local.set = origSet;
    assert.equal(res.ok, false, "storage failure returns error envelope");
    assert.equal(res.error.code, "config_failed");
    assert.equal(typeof res.error.message, "string");

    // Core learner rolled back from the pre-clear export snapshot.
    const rollbackCall = h.wasm.calls.filter((c) => c.cmd === "import_state").at(-1);
    assert.ok(rollbackCall, "core import_state rollback called");
    assert.ok(rollbackCall.snapshot && rollbackCall.snapshot.domains["learned.test"],
      "rollback snapshot restores learned.test");
    assert.ok(rollbackCall.snapshot.domains["manual.test"], "rollback snapshot keeps override");

    const after = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(after.revision, 3, "revision unchanged after failed clearLearned");
    assert.ok(after.domains.some((d) => d.domain === "learned.test" && d.effectiveState === "cookieblock"),
      "getState baseline restored after rollback");
    assert.equal(after.stats.learnedTrackers, 2, "learned tracker count restored");
    assert.deepEqual(h.storageStore.heuristicSnapshot, oldSnapshot, "persisted old snapshot intact");
    assert.equal(h.storageStore.revision, 3, "persisted revision intact");
  });

  test("updateConfig/importSettings reject >256 list entries atomically (256 allowed)", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const before = (await h.sendMessage({ type: "getState" })).data;
    const configBefore = JSON.stringify(before.config);
    const revBefore = before.revision;
    const coreBefore = h.wasm.calls.filter((c) => c.cmd === "update_config").length;
    const storageBefore = h.storageSetCalls.length;
    const hosts = Array.from({ length: 257 }, (_, i) => `h${i}.example`);
    for (const key of ["allowlist_hosts", "burn_on_close_hosts"]) {
      const res = await h.sendMessage({ type: "updateConfig", patch: { [key]: hosts } });
      assert.equal(res.ok, false, `${key} >256 updateConfig rejected`);
      assert.equal(res.error.code, "invalid_config");
      const st = (await h.sendMessage({ type: "getState" })).data;
      assert.equal(JSON.stringify(st.config), configBefore, `${key} rejected atomically`);
      assert.equal(st.revision, revBefore);
    }
    assert.equal(h.wasm.calls.filter((c) => c.cmd === "update_config").length, coreBefore);
    assert.equal(h.storageSetCalls.length, storageBefore);

    // importSettings rejects >256 entries with invalid_backup, no state change.
    const baseConfig = clone(before.config);
    for (const key of ["allowlist_hosts", "burn_on_close_hosts"]) {
      const backup = { schema: 1, config: { ...baseConfig, [key]: hosts } };
      const res = await h.sendMessage({ type: "importSettings", json: JSON.stringify(backup) });
      assert.equal(res.ok, false, `${key} >256 import rejected`);
      assert.equal(res.error.code, "invalid_backup");
      const st = (await h.sendMessage({ type: "getState" })).data;
      assert.equal(JSON.stringify(st.config), configBefore);
      assert.equal(st.revision, revBefore);
    }
    assert.equal(h.wasm.calls.filter((c) => c.cmd === "update_config").length, coreBefore);
    assert.equal(h.storageSetCalls.length, storageBefore);

    // Boundary: 256 entries are accepted.
    const ok = await h.sendMessage({ type: "updateConfig", patch: { allowlist_hosts: hosts.slice(0, 256) } });
    assert.equal(ok.ok, true, `256 entries accepted: ${JSON.stringify(ok.error || "")}`);
    assert.equal(ok.data.config.allowlist_hosts.length, 256);
  });

  test("background forwards now_ms to clear/reset/update/import core payloads", async () => {
    const h = await loadShieldBackground({ tabs: [ACTIVE_HTTP_TAB] });
    await h.flush();
    const assertNowMs = (req, label) => {
      assert.ok(req, `${label} call present`);
      assert.ok(
        Number.isInteger(req.now_ms) && req.now_ms > 0,
        `${label} payload has positive integer now_ms: ${JSON.stringify(req.now_ms)}`
      );
    };

    assertNowMs(h.wasm.calls.find((c) => c.cmd === "init"), "startup init");
    for (const call of h.wasm.calls.filter((c) => c.cmd === "export_state")) {
      assertNowMs(call, "export_state");
    }

    const up = await h.sendMessage({ type: "updateConfig", patch: { gpc_enabled: false } });
    assert.equal(up.ok, true);
    assertNowMs(h.wasm.calls.filter((c) => c.cmd === "update_config").at(-1), "updateConfig");

    const reset = await h.sendMessage({ type: "resetConfig", scope: "settings" });
    assert.equal(reset.ok, true);
    assertNowMs(h.wasm.calls.filter((c) => c.cmd === "update_config").at(-1), "resetConfig");

    const pause = await h.sendMessage({ type: "site", action: "pause", host: "paused.test" });
    assert.equal(pause.ok, true);
    assertNowMs(h.wasm.calls.filter((c) => c.cmd === "update_config").at(-1), "site pause");

    const cl = await h.sendMessage({ type: "clearLearned" });
    assert.equal(cl.ok, true);
    assertNowMs(h.wasm.calls.filter((c) => c.cmd === "clear_learned").at(-1), "clearLearned");
    assertNowMs(h.wasm.calls.filter((c) => c.cmd === "export_state").at(-1), "clearLearned export_state");

    const rs = await h.sendMessage({ type: "resetStats" });
    assert.equal(rs.ok, true);
    assertNowMs(h.wasm.calls.filter((c) => c.cmd === "reset_stats").at(-1), "resetStats");

    const exp = await h.sendMessage({ type: "exportSettings" });
    assert.equal(exp.ok, true);
    const backup = clone(exp.data.backup);
    backup.config.gpc_enabled = false;
    const imp = await h.sendMessage({ type: "importSettings", json: JSON.stringify(backup) });
    assert.equal(imp.ok, true);
    assertNowMs(h.wasm.calls.filter((c) => c.cmd === "update_config").at(-1), "importSettings");
  });

  test("getState passes now_ms and surfaces core TTL-pruned domains/learned_trackers", async () => {
    const h = await loadShieldBackground({
      tabs: [ACTIVE_HTTP_TAB],
      coreHandler: (req, idx, harness) => {
        if (req.cmd === "get_state") {
          assert.ok(Number.isInteger(req.now_ms) && req.now_ms > 0, "get_state carries now_ms");
          return {
            ok: true,
            stats: {
              requests_evaluated: 1,
              blocked_lan: 0,
              blocked_dns_rebind: 0,
              blocked_cname: 0,
              blocked_trackers: 0,
              cookieblocked: 0,
              urls_cleaned: 0,
              params_stripped: 0,
              redirects_unwrapped: 0,
              referers_trimmed: 0,
              learned_trackers: 1,
            },
            domain_statuses: [
              {
                domain: "active.test",
                effective_state: "cookieblock",
                learned_state: "cookieblock",
                user_override: null,
                seen_sites: 2,
                signals: { query_id_entropy: true },
              },
              {
                // Expired record pruned by core TTL: effective Allow, zero sites.
                domain: "expired.test",
                effective_state: "allow",
                learned_state: "allow",
                user_override: null,
                seen_sites: 0,
                signals: {},
              },
            ],
          };
        }
        return defaultCoreResponse(req, harness);
      },
    });
    await h.flush();
    const st = (await h.sendMessage({ type: "getState" })).data;
    assert.equal(st.stats.learnedTrackers, 1, "TTL-pruned learned_trackers from core");
    assert.ok(st.domains.some((d) => d.domain === "active.test" && d.effectiveState === "cookieblock"));
    assert.equal(st.domains.some((d) => d.domain === "expired.test"), false,
      "expired allow-only domain omitted from state");
  });
});
