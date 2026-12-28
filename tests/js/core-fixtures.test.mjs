import test, { describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { REPO, readText, readJson } from "./harness.mjs";

describe("core fixture expectations", () => {
  test("URL cleaner fixture cases are tied to Rust regression tests", () => {
    const fixture = readJson(path.join(REPO, "tests/fixtures/url_cleaner_cases.json"));
    assert.ok(Array.isArray(fixture.cases) && fixture.cases.length >= 6);
    const rust = readText(path.join(REPO, "crates/zen-shield-core/src/url_cleaner.rs"));
    const names = new Set(fixture.cases.map((c) => c.name));
    for (const required of [
      "netflix_s_t_preserved",
      "dropbox_s_t_preserved",
      "amazon_th_variant_kept",
      "spotify_subdomain_strips_si",
      "authorized_dealers_path_not_bypassed",
    ]) {
      assert.ok(names.has(required), `fixture case missing: ${required}`);
    }
    for (const c of fixture.cases) {
      assert.equal(typeof c.input, "string");
      assert.ok(c.input.startsWith("https://"));
      assert.equal(typeof c.cleaned, "string");
      assert.equal(typeof c.changed, "boolean");
      assert.match(c.rust_test, /^[a-z0-9_]+$/);
      assert.ok(
        rust.includes(`fn ${c.rust_test}(`),
        `Rust test ${c.rust_test} for fixture case ${c.name} is present`
      );
    }
    // Critical regression literals must remain in the Rust test suite.
    for (const needle of [
      "th=1&psc=1",
      "spotify.com",
      "open.spotify.com",
      "/posts/authorized-dealers?utm_source=x&keep=1",
      "/oauth/token",
      "https://www.netflix.com/watch/123?s=track&t=42&keep=1",
      "https://www.dropbox.com/s/abc/file?t=123&s=456",
    ]) {
      assert.ok(rust.includes(needle), `url_cleaner.rs tests must include expectation: ${needle}`);
    }
    // Ensure amazon tracking list no longer strips the `th` variant parameter.
    const amazonBlock = rust.slice(rust.indexOf("fn is_tracking_param"), rust.indexOf("fn is_tracking_param") + 2500);
    assert.ok(amazonBlock.includes('"ref_")') || amazonBlock.includes('"ref"'), "amazon trailing list present");
    const amazonMatch = amazonBlock.match(/"ref"[\s\S]*?\)\s*\)/);
    if (amazonMatch) {
      assert.ok(!/"th"/.test(amazonMatch[0]), "amazon `th` param must not be listed as tracking");
    }
  });

  test("granular schema 3 toggle fixture is wired to core fields", () => {
    const fixture = readJson(path.join(REPO, "tests/fixtures/core_toggle_cases.json"));
    assert.ok(Array.isArray(fixture.cases) && fixture.cases.length >= 11);
    const files = {
      "crates/zen-shield-core/src/engine.rs": readText(
        path.join(REPO, "crates/zen-shield-core/src/engine.rs")
      ),
      "crates/zen-shield-core/src/heuristic.rs": readText(
        path.join(REPO, "crates/zen-shield-core/src/heuristic.rs")
      ),
      "crates/zen-shield-core/src/url_cleaner.rs": readText(
        path.join(REPO, "crates/zen-shield-core/src/url_cleaner.rs")
      ),
      "crates/zen-shield-core/src/lan_guard.rs": readText(
        path.join(REPO, "crates/zen-shield-core/src/lan_guard.rs")
      ),
    };
    const expectedFeatures = new Set([
      "url_strip_params",
      "url_unwrap_redirects",
      "heuristic_learn_cookies",
      "heuristic_learn_query_ids",
      "heuristic_learn_etags",
      "heuristic_learn_cname",
      "tracking_threshold",
      "cookie_protection_enabled",
      "lan_block_private_ips",
      "lan_block_dns_rebinding",
      "lan_block_cname_cloaking",
    ]);
    const seen = new Set();
    for (const c of fixture.cases) {
      assert.equal(typeof c.name, "string");
      assert.equal(typeof c.feature, "string");
      assert.equal(typeof c.expected, "string");
      assert.ok(files[c.source], `fixture source exists: ${c.source}`);
      if (expectedFeatures.has(c.feature)) seen.add(c.feature);
      const src = files[c.source];
      const allCore = Object.values(files).join("\n");
      if (c.feature === "serde(default)") {
        assert.ok(src.includes("serde(default)"), "Serde defaults present for old configs");
      } else {
        assert.ok(allCore.includes(c.feature), `core source references toggle ${c.feature}`);
      }
      assert.equal(typeof c.rust_test, "string", `fixture case ${c.name} names a Rust regression test`);
      assert.ok(
        Object.values(files).some((srcText) => srcText.includes(`fn ${c.rust_test}(`)),
        `Rust regression test ${c.rust_test} for ${c.name} exists`
      );
    }
    for (const feature of expectedFeatures) {
      assert.ok(seen.has(feature), `toggle fixture covers ${feature}`);
    }
    // The URL cleaner option API must exist with both parameters.
    assert.match(files["crates/zen-shield-core/src/url_cleaner.rs"], /pub fn clean_url_with_options\s*\(\s*\w+:\s*&str\s*,\s*strip_params:\s*bool\s*,\s*unwrap_redirects:\s*bool\s*,?\s*\)/);
    // Threshold clamping bounds and defaults must be present in heuristic.rs.
    const h = files["crates/zen-shield-core/src/heuristic.rs"];
    assert.match(h, /MIN_TRACKING_THRESHOLD\s*:\s*usize\s*=\s*2/);
    assert.match(h, /MAX_TRACKING_THRESHOLD\s*:\s*usize\s*=\s*5/);
  });
});
