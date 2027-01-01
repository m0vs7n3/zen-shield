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
      "oauth_exact_segment_bypassed",
      "google_redirector_unwrapped_and_cleaned",
      "signed_url_bypassed",
      "redirector_unwrap_disabled_untouched",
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
      if (c.changed) {
        assert.notEqual(c.cleaned, c.input, `${c.name}: changed case must change URL`);
      } else {
        assert.equal(c.cleaned, c.input, `${c.name}: unchanged case must preserve URL`);
      }
    }
    const byName = new Map(fixture.cases.map((c) => [c.name, c]));
    assert.equal(
      byName.get("google_redirector_unwrapped_and_cleaned").cleaned,
      "https://example.com/page?keep=1",
      "redirector target is unwrapped and tracking params stripped"
    );
    assert.equal(byName.get("google_redirector_unwrapped_and_cleaned").unwrapped, true);
    assert.equal(byName.get("redirector_unwrap_disabled_untouched").cleaned,
      byName.get("redirector_unwrap_disabled_untouched").input,
      "unwrap disabled leaves redirector untouched");
    assert.equal(byName.get("signed_url_bypassed").bypassed, true);
    assert.equal(byName.get("oauth_exact_segment_bypassed").bypassed, true);
    assert.equal(byName.get("authorized_dealers_path_not_bypassed").bypassed, false);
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

describe("v1.0 core contract regressions", () => {
  const engine = () => readText(path.join(REPO, "crates/zen-shield-core/src/engine.rs"));
  const heuristic = () => readText(path.join(REPO, "crates/zen-shield-core/src/heuristic.rs"));
  const lan = () => readText(path.join(REPO, "crates/zen-shield-core/src/lan_guard.rs"));

  test("engine covers new request methods, snapshot validation, stats and wipe-adjacent contracts", () => {
    const src = engine();
    for (const required of [
      "ClearLearned",
      "ResetStats",
      "ImportState",
      "ExportState",
      "invalid_snapshot",
      "on_before_request_method_only_cleans_main_frame_get",
      "unsafe_redirect_targets_are_cancelled",
      "main_frame_block_allowlist_and_header_skip_cases",
      "set_cookie_stripping_counts_cookieblocked_once_per_response",
      "learned_trackers_excludes_allow_overrides_and_counts_active",
      "cname_learning_uses_static_suffix_only_and_does_not_poison_victim",
      "clear_learned_preserves_overrides_and_clears_etag_index",
      "reset_stats_zeroes_counters_and_init_update_preserve_stats",
      "ttl_prunes_getstate_export_and_lookup_cleans_expired_records",
    ]) {
      assert.ok(src.includes(required), `engine.rs missing v1.0 contract item: ${required}`);
    }
    assert.match(src, /method\.eq_ignore_ascii_case\("GET"\)/);
    assert.match(src, /unsafe_redirect/);
    assert.match(src, /RECORD_TTL_MS|TTL/);
  });

  test("heuristic TTL, bounded etag LRU and snapshot versioning are implemented", () => {
    const src = heuristic();
    for (const required of [
      "RECORD_TTL_MS",
      "MIN_TRACKING_THRESHOLD",
      "MAX_TRACKING_THRESHOLD",
      "MAX_ETAG_ENTRIES",
      "MAX_TRACKER_DOMAINS",
      "clear_learned",
      "etag_index_is_bounded_lru_and_pruned_on_domain_removal",
      "respects_and_clamps_tracking_threshold",
      "expires_old_records_and_caps_snapshot_domains",
    ]) {
      assert.ok(src.includes(required), `heuristic.rs missing: ${required}`);
    }
    assert.match(src, /version\s*:\s*1|snapshot_version|version: u32/);
  });

  test("LAN guard implements NAT64, 6to4 and private-range regressions", () => {
    const src = lan();
    assert.ok(src.includes("detects_nat64_and_6to4_embedded_private_ipv4"));
    assert.ok(src.includes("64:ff9b") || /64,\s*0xff9b/.test(src), "NAT64 prefix present");
    assert.ok(src.includes("2002") || src.includes("6to4"), "6to4 handling present");
  });
});
