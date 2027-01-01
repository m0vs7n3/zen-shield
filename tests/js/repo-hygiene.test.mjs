import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { REPO, SHIELD_EXT, readText, readJson, listFiles } from "./harness.mjs";

const run = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { cwd: REPO, encoding: "utf8", ...opts });

describe("repo hygiene: single-product repository", () => {
  test("only the zen-shield extension and workspace crates remain", () => {
    const crates = fs.readdirSync(path.join(REPO, "crates")).sort();
    assert.deepEqual(crates, ["zen-shield-core", "zen-shield-wasm"]);
    const exts = fs.readdirSync(path.join(REPO, "extensions")).filter((n) => !n.startsWith("."));
    assert.deepEqual(exts, ["zen-shield-ext"]);
  });

  test("no removed browser-side / slim references remain in tracked sources and docs", () => {
    const roots = ["Cargo.toml", "package.json", "README.md", "CONTRIBUTING.md", "SECURITY.md", "docs", "scripts", "tests"]
      .filter((p) => fs.existsSync(path.join(REPO, p)));
    const forbidden = /zen-slim|zen_slim|embed-zen-slim|package-slim|benchmark-zen|bloodshell|blood-browser|memory\.json/i;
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
        if (rel === "tests/js/repo-hygiene.test.mjs") return;
        files.push(rel);
      }
    };
    roots.forEach(walk);
    const hits = files.filter((f) => forbidden.test(readText(path.join(REPO, f))));
    assert.deepEqual(hits, [], `removed-product references found in: ${hits.join(", ")}`);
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
    assert.ok(!/zen-slim/.test(sizes));
  });

  test("smoke test targets only the zen-shield addon id", () => {
    const smoke = readText(path.join(REPO, "scripts/smoke-zen.py"));
    assert.match(smoke, /zen-shield@neonbrowser\.org/);
    assert.ok(!/zen-slim|SLIM/.test(smoke));
    assert.match(smoke, /package-shield\.sh/);
  });

  test("extension manifest is bounded and private: no spoofing/content scripts, no unnecessary permissions", () => {
    const manifest = readJson(path.join(SHIELD_EXT, "manifest.json"));
    assert.equal(manifest.manifest_version, 2);
    assert.equal(manifest.browser_specific_settings.gecko.id, "zen-shield@neonbrowser.org");
    assert.match(manifest.content_security_policy, /wasm-unsafe-eval/);
    assert.ok(!manifest.permissions.includes("notifications"));
    assert.ok(!manifest.permissions.includes("nativeMessaging"));
    assert.ok(!manifest.experiment_apis);
    assert.equal(manifest.content_scripts, undefined);
    for (const key of ["webRequest", "webRequestBlocking", "dns", "storage", "browsingData", "<all_urls>"]) {
      assert.ok(manifest.permissions.includes(key), `permission ${key}`);
    }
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

  test("package.json scripts and dev tooling are present", () => {
    const pkg = readJson(path.join(REPO, "package.json"));
    assert.match(pkg.scripts.lint, /eslint/);
    assert.equal(pkg.scripts.test, "node --test tests/js/*.test.mjs");
    assert.ok(pkg.scripts.charts && pkg.scripts.visuals);
    assert.ok(pkg.devDependencies.eslint);
    assert.ok(pkg.devDependencies["web-ext"]);
    assert.ok(pkg.devDependencies["playwright-core"]);
    assert.ok(!/zen-slim/.test(JSON.stringify(pkg)));
  });

  test("CI runs full gate, builds wasm before JS tests, packages only shield XPI, smoke ESR", () => {
    const wf = readText(path.join(REPO, ".github/workflows/ci.yml"));
    for (const needle of [
      "cargo fmt --all -- --check",
      "cargo clippy --workspace --all-targets -- -D warnings",
      "cargo test --workspace",
      "cargo build -p zen-shield-wasm",
      "npm ci",
      "npm run lint",
      "npm test",
      "scripts/package-shield.sh",
      "scripts/check-sizes.sh",
      "scripts/smoke-zen.py --browser firefox",
    ]) {
      assert.ok(wf.includes(needle), `CI contains: ${needle}`);
    }
    assert.ok(!/zen-slim|package-slim|package-ext/.test(wf), "CI has no browser-side refs");
    for (const m of wf.matchAll(/scripts\/([A-Za-z0-9_.-]+)/g)) {
      assert.ok(fs.existsSync(path.join(REPO, "scripts", m[1])), `CI references existing scripts/${m[1]}`);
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
    assert.ok(!fs.existsSync(path.join(dataDir, "memory.json")), "no memory benchmark data remains");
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
});
