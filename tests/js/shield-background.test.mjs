import test, { describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  SHIELD_EXT,
  readText,
  loadShieldBackground,
  defaultCoreResponse,
  FakeClock,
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
    assert.ok(Array.isArray(d.domains));
    const trk = d.domains.find((x) => x.domain === "trk.test");
    assert.ok(trk, "domain listed");
    assert.equal(trk.state, "block");
    assert.equal(trk.seenSites, 3);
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

  test("DNS errors fail open and are negative-cached for 60s", async () => {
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
    assert.equal(calls, 1, "negative cache suppresses immediate re-resolve");
    clock.tick(61000);
    await h.flush();
    await h.fireWebRequest("onBeforeRequest", subresource({ requestId: "r3" }));
    assert.equal(calls, 2, "negative cache expires after 60s");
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

  test("handleSiteAction pause/resume rolls back WASM config on storage failure and checks update_config ok", async () => {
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

    // Fail storage.local.set during pause -> WASM must roll back to empty allowlist.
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
    assert.ok(wasmConfigs.length >= 2, "update_config called for apply and rollback");
    assert.deepEqual(wasmConfigs[wasmConfigs.length - 1].allowlist_hosts, []);

    // Restore storage, pause succeeds, then fail storage during resume -> rolls back to ["site.test"].
    h.browser.storage.local.set = origSet;
    const pauseOk = await h.sendMessage({
      type: "site",
      action: "pause",
      host: "site.test",
    });
    assert.equal(pauseOk.ok, true);
    assert.deepEqual(wasmConfigs[wasmConfigs.length - 1].allowlist_hosts, ["site.test"]);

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

    // Restore storage, fail WASM update_config -> saveConfig throws and returns config_failed.
    h.browser.storage.local.set = origSet;
    failUpdateConfig = true;
    const wasmFail = await h.sendMessage({
      type: "site",
      action: "resume",
      host: "site.test",
    });
    assert.equal(wasmFail.ok, false);
    assert.equal(wasmFail.error.code, "config_failed");
  });
});
