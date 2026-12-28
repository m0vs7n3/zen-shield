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
});
