import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { REPO, SHIELD_EXT, readText, readJson, listFiles } from "./harness.mjs";

const run = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { cwd: REPO, encoding: "utf8", ...opts });

// Removed-product tokens are assembled from fragments so this test file has
// no contiguous forbidden literal of its own and can be included in the scan.
const removedToken = (...parts) => parts.join("");
const forbiddenRemoved = new RegExp(
  [
    removedToken("zen", "-", "slim"),
    removedToken("zen", "_", "slim"),
    removedToken("embed", "-zen", "-", "slim"),
    removedToken("package", "-", "slim"),
    removedToken("benchmark", "-", "zen"),
    removedToken("blood", "shell"),
    removedToken("blood", "-", "browser"),
    removedToken("memory", "\\.", "json"),
  ].join("|"),
  "i"
);
const forbiddenBenchmarkFile = removedToken("memory", ".", "json");

describe("repo hygiene: single-product repository", () => {
  test("only the zen-shield extension and workspace crates remain", () => {
    const crates = fs.readdirSync(path.join(REPO, "crates")).sort();
    assert.deepEqual(crates, ["zen-shield-core", "zen-shield-wasm"]);
    const exts = fs.readdirSync(path.join(REPO, "extensions")).filter((n) => !n.startsWith("."));
    assert.deepEqual(exts, ["zen-shield-ext"]);
  });

  test("no removed browser-side / slim references remain in tracked sources and docs", () => {
    const roots = [
      "Cargo.toml",
      "package.json",
      "README.md",
      "CONTRIBUTING.md",
      "SECURITY.md",
      "docs",
      "scripts",
      "tests",
      "crates",
      "extensions",
    ].filter((p) => fs.existsSync(path.join(REPO, p)));
    const files = [];
    const walk = (rel) => {
      const full = path.join(REPO, rel);
      const st = fs.statSync(full);
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(full)) {
          if (["node_modules", "target", "dist", ".git", "__pycache__"].includes(name)) continue;
          walk(path.join(rel, name));
        }
      } else if (/\.(md|json|js|mjs|py|sh|toml|yml|yaml|svg|html|css)$/.test(rel)) {
        files.push(rel);
      }
    };
    roots.forEach(walk);
    assert.ok(files.includes("tests/js/repo-hygiene.test.mjs"), "scan includes this test file");
    const hits = files.filter((f) => forbiddenRemoved.test(readText(path.join(REPO, f))));
    assert.deepEqual(hits, [], `removed-product references found in: ${hits.join(", ")}`);
    // Scanned trees must actually include crates and extensions.
    assert.ok(files.some((f) => f.startsWith("crates/")), "crates scanned");
    assert.ok(files.some((f) => f.startsWith("extensions/")), "extensions scanned");
  });

  test("packaging script is executable, avoids --offline, and keeps required files", () => {
    const p = path.join(REPO, "scripts/package-shield.sh");
    assert.ok(fs.existsSync(p), "package-shield.sh exists");
    assert.ok((fs.statSync(p).mode & 0o111) !== 0, "package-shield.sh is executable");
    const src = readText(p);
    assert.ok(!/--offline/.test(src), "no --offline build");
    assert.match(src, /zen_shield_wasm\.wasm/);
    assert.match(src, /manifest\.json/);
    assert.match(src, /wasm_bridge\.js/);
    assert.match(src, /zen_shield\.wasm/);
  });

  test("check-sizes enforces the WASM budget and mentions shield XPI only", () => {
    const sizes = readText(path.join(REPO, "scripts/check-sizes.sh"));
    assert.match(sizes, /230 \* 1024|230 KiB/);
    assert.match(sizes, /zen-shield@neonbrowser\.org\.xpi/);
    assert.ok(!forbiddenRemoved.test(sizes));
  });

  test("smoke test targets only the zen-shield addon id and fails early exits", () => {
    const smoke = readText(path.join(REPO, "scripts/smoke-zen.py"));
    assert.match(smoke, /zen-shield@neonbrowser\.org/);
    assert.ok(!forbiddenRemoved.test(smoke));
    assert.ok(!/\bSLIM\b/.test(smoke), "no removed product name");
    assert.match(smoke, /package-shield\.sh/);
    assert.match(smoke, /timed_out_early/, "early browser exit is tracked");
    assert.match(smoke, /NOT FOUND in extensions\.json/, "missing expected addon fails");
    assert.match(smoke, /not timed_out_early/, "early exit makes smoke FAIL");
  });

  test("extension manifest is v1.0.0, strict CSP, no data collection, bounded permissions", () => {
    const manifest = readJson(path.join(SHIELD_EXT, "manifest.json"));
    assert.equal(manifest.manifest_version, 2);
    assert.equal(manifest.version, "1.0.0");
    assert.equal(manifest.browser_specific_settings.gecko.id, "zen-shield@neonbrowser.org");
    assert.ok(manifest.browser_specific_settings.gecko.strict_min_version);
    assert.deepEqual(
      manifest.browser_specific_settings.gecko.data_collection_permissions,
      { required: ["none"] },
      "AMO data collection permissions required:none"
    );
    const expectedCsp =
      "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; " +
      "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";
    assert.equal(manifest.content_security_policy, expectedCsp, "strict CSP matches contract");
    assert.ok(!manifest.permissions.includes("notifications"));
    assert.ok(!manifest.permissions.includes("nativeMessaging"));
    assert.ok(!manifest.experiment_apis);
    assert.equal(manifest.content_scripts, undefined);
    for (const key of ["webRequest", "webRequestBlocking", "dns", "storage", "browsingData", "<all_urls>"]) {
      assert.ok(manifest.permissions.includes(key), `permission ${key}`);
    }
    assert.ok(manifest.permissions.includes("tabs"), "tabs needed for query/onUpdated/executeScript");
    assert.ok(manifest.permissions.includes("contextMenus"), "context menu copy clean URL kept");
    assert.ok(manifest.permissions.includes("clipboardWrite"), "clipboard write kept for copy actions");
    assert.deepEqual(manifest.background.scripts, ["wasm_bridge.js", "background.js"]);
  });

  test("extension source files contain no remote assets, inline scripts, or innerHTML sinks", () => {
    for (const name of ["popup.html"]) {
      const html = readText(path.join(SHIELD_EXT, name));
      assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `${name}: no inline <script>`);
      assert.ok(!/on(click|load|error)=/i.test(html), `${name}: no inline handlers`);
      assert.ok(!/https?:\/\//i.test(html), `${name}: no remote assets`);
    }
    for (const name of ["background.js", "wasm_bridge.js", "popup.js"]) {
      const js = readText(path.join(SHIELD_EXT, name));
      assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML/.test(js), `${name}: no HTML injection sink`);
    }
  });

  test("package.json scripts, version and dev tooling are present", () => {
    const pkg = readJson(path.join(REPO, "package.json"));
    assert.equal(pkg.version, "1.0.0");
    assert.match(pkg.description, /zen-shield/i);
    assert.match(pkg.scripts.lint, /eslint/);
    assert.match(pkg.scripts.lint, /extensions/);
    assert.match(pkg.scripts.lint, /tests\/js/);
    assert.match(pkg.scripts.lint, /scripts\/\*\.mjs/);
    assert.ok(
      /web-ext lint/.test(pkg.scripts["lint:ext"] || "") ||
        /web-ext lint/.test(pkg.scripts["lint:ext:shield"] || ""),
      "lint:ext runs web-ext lint"
    );
    assert.equal(pkg.scripts.test, "node --test tests/js/*.test.mjs");
    assert.ok(pkg.scripts.charts && pkg.scripts.visuals);
    assert.ok(pkg.devDependencies.eslint);
    assert.ok(pkg.devDependencies["web-ext"]);
    assert.ok(pkg.devDependencies["playwright-core"]);
    assert.ok(!forbiddenRemoved.test(JSON.stringify(pkg)));
  });

  test("CI runs full gate, builds wasm before JS tests, packages only shield XPI, smoke + e2e ESR", () => {
    const wf = readText(path.join(REPO, ".github/workflows/ci.yml"));
    for (const needle of [
      "cargo fmt --all -- --check",
      "cargo clippy --workspace --all-targets -- -D warnings",
      "cargo test --workspace",
      "cargo build -p zen-shield-wasm",
      "npm ci",
      "npm run lint",
      "npm run lint:ext",
      "npm test",
      "scripts/package-shield.sh",
      "scripts/check-sizes.sh",
      "scripts/bench-latency.mjs --n 1000 --json",
      "npm run charts",
      "python3 -m py_compile scripts/*.py",
      "scripts/smoke-zen.py --browser firefox",
      "scripts/e2e-zen.py --browser firefox",
      "actions/upload-artifact@v4",
    ]) {
      assert.ok(wf.includes(needle), `CI contains: ${needle}`);
    }
    assert.ok(!forbiddenRemoved.test(wf), "CI has no removed-product refs");
    assert.ok(!new RegExp(["package", "-", "ext"].join("")).test(wf), "CI has no removed package target");
    for (const m of wf.matchAll(/scripts\/([A-Za-z0-9_.-]+)/g)) {
      assert.ok(fs.existsSync(path.join(REPO, "scripts", m[1])), `CI references existing scripts/${m[1]}`);
    }
    for (const requiredScript of ["scripts/e2e-zen.py", "scripts/bench-latency.mjs", "scripts/smoke-zen.py"]) {
      assert.ok(fs.existsSync(path.join(REPO, requiredScript)), `required script exists: ${requiredScript}`);
    }
  });

  test("latency benchmark emits the documented JSON shape", () => {
    const r = run("node", ["scripts/bench-latency.mjs", "--n", "5", "--json"]);
    assert.equal(r.status, 0, `bench-latency --json failed:\n${r.stderr}`);
    const data = JSON.parse(r.stdout);
    assert.ok(data.meta && data.meta.n === 5, "meta.n");
    const names = new Set(data.cases.map((c) => c.name));
    for (const required of [
      "on_before_request_clean_url",
      "on_before_request_plain",
      "on_before_send_headers",
      "on_headers_received",
      "clean_url",
      "on_dns_resolved_rebinding",
    ]) {
      assert.ok(names.has(required), `case ${required}`);
    }
    for (const c of data.cases) {
      assert.ok(Number.isFinite(c.avg_us) && Number.isFinite(c.p50_us) && Number.isFinite(c.p95_us));
    }
  });

  test("committed benchmark JSON and README assets are consistent and present", () => {
    const dataDir = path.join(REPO, "docs/benchmarks");
    const lat = readJson(path.join(dataDir, "latency.json"));
    assert.ok(Array.isArray(lat.cases) && lat.cases.length === 6);
    assert.equal(lat.meta.n, 1000, "latency.json generated with --n 1000");
    assert.ok(lat.meta.wasm_bytes > 0);
    const cleanCase = lat.cases.find((c) => c.name === "on_before_request_clean_url");
    assert.ok(cleanCase && cleanCase.p95_us > 0, "clean URL case present");
    assert.ok(!fs.existsSync(path.join(dataDir, forbiddenBenchmarkFile)), "no stale memory benchmark data remains");
    for (const asset of [
      "docs/assets/banner.svg",
      "docs/assets/architecture.svg",
      "docs/assets/bench-latency.svg",
      "docs/assets/bench-sizes.svg",
      "docs/assets/showcase.png",
      "docs/assets/shield-overview-light.png",
      "docs/assets/shield-overview-dark.png",
      "docs/assets/shield-settings-light.png",
      "docs/assets/shield-settings-dark.png",
    ]) {
      const full = path.join(REPO, asset);
      assert.ok(fs.existsSync(full) && fs.statSync(full).size > 200, `${asset} exists and is non-empty`);
    }
    const readme = readText(path.join(REPO, "README.md"));
    assert.match(readme, /docs\/assets\/showcase\.png/);
    assert.match(readme, /docs\/benchmarks\/latency\.json/);
  });

  test("scripts syntax check: shell and Python", () => {
    for (const f of fs.readdirSync(path.join(REPO, "scripts"))) {
      if (f.endsWith(".py")) {
        const r = run("python3", ["-m", "py_compile", path.join("scripts", f)]);
        assert.equal(r.status, 0, `py_compile ${f}: ${r.stderr}`);
      }
      if (f.endsWith(".sh")) {
        const r = run("bash", ["-n", path.join("scripts", f)]);
        assert.equal(r.status, 0, `bash -n ${f}: ${r.stderr}`);
      }
      if (f.endsWith(".mjs")) {
        const r = run("node", ["--check", path.join("scripts", f)]);
        assert.equal(r.status, 0, `node --check ${f}: ${r.stderr}`);
      }
    }
    // unused var guard for os import in case future tests use tmp dirs
    assert.ok(os.tmpdir().length > 0);
    assert.ok(listFiles(path.join(REPO, "scripts")).length > 0);
  });

  test("e2e script is executable, stdlib/help/list works and covers contract cases", () => {
    const e2ePath = path.join(REPO, "scripts/e2e-zen.py");
    assert.ok(fs.existsSync(e2ePath), "scripts/e2e-zen.py exists");
    assert.ok((fs.statSync(e2ePath).mode & 0o111) !== 0, "e2e-zen.py executable");
    const src = readText(e2ePath);
    for (const needle of [
      "Marionette:SetContext",
      "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS",
      "WebExtensionPolicy.getByID",
      "mozExtensionHostname",
      "xpinstall.signatures.required",
      "extensions.autoDisableScopes",
      "--only",
      "--keep",
      "--browser",
      "clearLearned",
      "importSettings",
      "exportSettings",
      "resetStats",
      "resetConfig",
      "retry",
    ]) {
      assert.ok(src.includes(needle), `e2e-zen.py mentions ${needle}`);
    }
    assert.ok(!/(^|\n)\s*(import|from)\s+(requests|selenium|playwright|websocket|urllib\.request)\b/.test(src),
      "e2e-zen.py uses Python stdlib only (no third-party/HTTP-client shortcut)");
    const list = run("python3", ["scripts/e2e-zen.py", "--list"]);
    assert.equal(list.status, 0, `e2e --list failed: ${list.stderr}`);
    for (const testName of [
      "url-cleaning",
      "headers-gpc-referer-allowlist",
      "tracker-learning-toggles",
      "site-wipe-cache",
      "wasm-failure-failopen",
      "backup-import-reset",
      "toggle-matrix",
    ]) {
      assert.ok(list.stdout.includes(testName), `e2e test listed: ${testName}`);
    }
    const help = run("python3", ["scripts/e2e-zen.py", "--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--browser/);
    assert.match(help.stdout, /--only/);
  });

  test("bench script clean-URL case uses main-frame GET and verifies redirect_url", () => {
    const bench = readText(path.join(REPO, "scripts/bench-latency.mjs"));
    assert.match(bench, /is_main_frame:\s*true/);
    assert.match(bench, /method:\s*"GET"/);
    assert.match(bench, /redirect_url/);
    assert.match(bench, /did not produce a redirect_url/);
  });
});
