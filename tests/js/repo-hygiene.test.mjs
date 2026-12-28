import test, { describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import {
  REPO,
  SHIELD_EXT,
  SLIM_EXT,
  readText,
  readJson,
  listFiles,
} from "./harness.mjs";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function scriptFiles() {
  return fs
    .readdirSync(path.join(REPO, "scripts"))
    .filter((f) => !f.startsWith("__"))
    .map((f) => path.join("scripts", f));
}

function shellScripts() {
  return scriptFiles().filter((f) => f.endsWith(".sh"));
}

function pythonScripts() {
  return scriptFiles().filter((f) => f.endsWith(".py"));
}

function run(command, args, opts = {}) {
  return spawnSync(command, args, {
    cwd: REPO,
    encoding: "utf8",
    ...opts,
  });
}

describe("repo hygiene: packaging scripts", () => {
  test("packaging and slim-embed scripts exist, are executable where required, and avoid --offline", () => {
    for (const name of ["package-shield.sh", "package-ext.sh", "package-slim.sh", "embed-zen-slim.sh"]) {
      const file = path.join(REPO, "scripts", name);
      assert.ok(fs.existsSync(file), `scripts/${name} exists`);
      const src = readText(file);
      assert.ok(!/--offline\b/.test(src), `scripts/${name} must not use --offline`);
    }
    const embed = path.join(REPO, "scripts/embed-zen-slim.sh");
    const mode = fs.statSync(embed).mode;
    assert.ok((mode & 0o111) !== 0, "scripts/embed-zen-slim.sh is executable");
    const embedSrc = readText(embed);
    assert.match(embedSrc, /embed/, "embed script runs zen-slim embed");
    assert.match(embedSrc, /package-slim\.sh|zen-slim@neonbrowser\.org\.xpi/, "embed script packages/provides slim XPI");
    const alias = readText(path.join(REPO, "scripts/package-ext.sh"));
    assert.match(alias, /package-slim\.sh/, "package-ext.sh is the baseline slim alias");
    const slim = readText(path.join(REPO, "scripts/package-slim.sh"));
    const slimPy = slim.slice(slim.indexOf("files = ["));
    const slimFilesBlock = slimPy.slice(0, slimPy.indexOf("]") + 1);
    assert.ok(!/experiment-apis/.test(slimFilesBlock), "baseline slim packaging omits experiment-apis");
    for (const f of scriptFiles()) {
      if (!/\.(sh|py|mjs)$/.test(f)) continue;
      const src = readText(path.join(REPO, f));
      assert.ok(!/--offline\b/.test(src), `${f} must not use --offline`);
    }
  });

  test("power companion scripts and extension directory are removed", () => {
    for (const rel of [
      "scripts/zen-slim-power.py",
      "scripts/package-slim-power.sh",
      "extensions/zen-slim-power-ext",
    ]) {
      assert.ok(!fs.existsSync(path.join(REPO, rel)), `${rel} must be deleted`);
    }
    const slimExp = path.join(SLIM_EXT, "experiment-apis");
    assert.ok(!fs.existsSync(slimExp) || listFiles(slimExp).length === 0, "baseline slim has no experiment-apis");
    // Legacy privileged Rust modules removed by slim embedder rewrite.
    for (const rel of ["crates/zen-slim/src/host.rs", "crates/zen-slim/src/policy.rs", "crates/zen-slim/src/proc_mem.rs"]) {
      assert.ok(!fs.existsSync(path.join(REPO, rel)), `${rel} must be deleted`);
    }
  });

  test("package.json test/lint scripts are wired without power references or --offline", () => {
    const pkgPath = path.join(REPO, "package.json");
    assert.ok(fs.existsSync(pkgPath), "package.json exists");
    const pkg = readJson(pkgPath);
    assert.ok(pkg.scripts && typeof pkg.scripts === "object");
    assert.match(String(pkg.scripts.test), /node\s+--test\s+tests\/js\/\*\.test\.mjs/);
    assert.ok(pkg.scripts.lint, "lint script present");
    assert.ok(!/--offline\b/.test(JSON.stringify(pkg.scripts)), "package.json scripts use no --offline");
    assert.ok(!/power/i.test(JSON.stringify(pkg.scripts)), "package.json scripts contain no power targets");
    assert.ok(fs.existsSync(path.join(REPO, "package-lock.json")), "package-lock.json committed");
  });

  test("all shell scripts pass bash -n and all python scripts compile", () => {
    for (const rel of shellScripts()) {
      const r = run("bash", ["-n", rel]);
      assert.equal(r.status, 0, `bash -n failed for ${rel}: ${r.stderr}`);
    }
    const pyFiles = pythonScripts();
    assert.ok(pyFiles.length >= 2, "python scripts found");
    const td = tempDir("pycompile-");
    const code = [
      "import sys, os, py_compile",
      "td = sys.argv[1]",
      "errors = []",
      "for i, f in enumerate(sys.argv[2:]):",
      "    try:",
      "        py_compile.compile(f, cfile=os.path.join(td, f'{i}.pyc'), doraise=True)",
      "    except Exception as e:",
      "        errors.append(f'{f}: {e}')",
      "if errors:",
      "    print('\\n'.join(errors))",
      "    sys.exit(1)",
    ].join("\n");
    const r = run("python3", ["-c", code, td, ...pyFiles]);
    fs.rmSync(td, { recursive: true, force: true });
    assert.equal(r.status, 0, `py_compile failed:\n${r.stdout}\n${r.stderr}`);
  });

  test("smoke script and CI contain no power references and reference valid files", () => {
    const smoke = readText(path.join(REPO, "scripts/smoke-zen.py"));
    assert.ok(!/zen-slim-power|--power|POWER_XPI|power_ext|power_smoke/i.test(smoke), "smoke-zen.py has no power mode");
    assert.match(smoke, /zen-shield@neonbrowser\.org/, "smoke expects shield addon id");
    assert.match(smoke, /zen-slim@neonbrowser\.org/, "smoke expects slim addon id");

    const ciDir = path.join(REPO, ".github/workflows");
    assert.ok(fs.existsSync(ciDir), "CI workflow dir exists");
    const workflows = fs.readdirSync(ciDir).filter((f) => /\.ya?ml$/.test(f));
    assert.ok(workflows.length >= 1, "CI workflow present");
    for (const wf of workflows) {
      const src = readText(path.join(ciDir, wf));
      assert.ok(!/zen-slim-power|package-slim-power|--power|host-manifest-dir/i.test(src), `${wf} has no power refs`);
      assert.match(src, /cargo test/i, `${wf} runs cargo test`);
      assert.match(src, /npm (ci|test)/i, `${wf} runs npm test`);
      assert.match(src, /smoke-zen\.py/, `${wf} runs smoke-zen.py`);
      // Every referenced scripts/<file> must exist.
      for (const m of src.matchAll(/scripts\/([A-Za-z0-9_.-]+\.(?:sh|py|mjs))/g)) {
        assert.ok(fs.existsSync(path.join(REPO, "scripts", m[1])), `${wf} references missing scripts/${m[1]}`);
      }
    }
    // No stale references to removed power scripts in scripts/package metadata/CONTRIBUTING.
    const texts = [
      ...scriptFiles().map((f) => [f, readText(path.join(REPO, f))]),
      ["package.json", readText(path.join(REPO, "package.json"))],
      ["CONTRIBUTING.md", fs.existsSync(path.join(REPO, "CONTRIBUTING.md")) ? readText(path.join(REPO, "CONTRIBUTING.md")) : ""],
    ];
    for (const [name, src] of texts) {
      assert.ok(
        !/zen-slim-power\.py|package-slim-power\.sh|zen-slim-power@neonbrowser\.org|--host-manifest-dir|smoke-zen\.py --power/i.test(src),
        `${name} references removed power tooling`
      );
    }
  });
});

describe("repo hygiene: benchmark and latency tooling", () => {
  test("benchmark-zen.py uses embed flow, no host-manifest-dir, isolates HOME, and supports --json-out", () => {
    const src = readText(path.join(REPO, "scripts/benchmark-zen.py"));
    assert.ok(!/Path\.home\s*\(/.test(src), "no Path.home()");
    assert.ok(!/expanduser\(\s*["']~/.test(src), "no expanduser('~')");
    assert.ok(!/--host-manifest-dir/.test(src), "no removed host-manifest-dir option");
    assert.ok(!/zen-slim-power|package-slim-power|--power\b/.test(src), "no power references");
    assert.match(src, /--json-out/, "supports machine-readable --json-out");
    assert.match(src, /"embed"/, "uses zen-slim embed command");
    assert.match(src, /--scenarios/, "keeps --scenarios CLI");
    assert.match(src, /[Hh][Oo][Mm][Ee]/, "isolates HOME for temp profile");
    assert.match(src, /"profile"|--profile/, "passes temporary profile path");

    const root = tempDir("bench-help-");
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const r = run("python3", ["scripts/benchmark-zen.py", "--help"], {
      env: { ...process.env, HOME: home },
    });
    assert.equal(r.status, 0, `benchmark --help failed: ${r.stderr}`);
    assert.match(r.stdout, /--json-out/, "--help documents --json-out");
    assert.match(r.stdout, /--scenarios/, "--help documents --scenarios");
    assert.deepEqual(fs.readdirSync(home), [], "--help writes nothing to HOME");
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("bench-latency.mjs --json emits the contract shape with all required cases", () => {
    const r = run("node", ["scripts/bench-latency.mjs", "--n", "5", "--json"]);
    assert.equal(r.status, 0, `bench-latency --json failed:\n${r.stderr}`);
    let data;
    try {
      data = JSON.parse(r.stdout);
    } catch (e) {
      assert.fail(`bench-latency --json stdout is not JSON: ${e.message}\n${r.stdout}`);
    }
    assert.ok(data.meta && typeof data.meta === "object", "meta object present");
    assert.equal(data.meta.n, 5);
    assert.ok(typeof data.meta.wasm_bytes === "number" && data.meta.wasm_bytes > 0);
    assert.ok(typeof data.meta.node === "string" && data.meta.node.length > 0);
    assert.ok(Array.isArray(data.cases) && data.cases.length >= 6, "at least six latency cases");
    for (const c of data.cases) {
      assert.equal(typeof c.name, "string");
      for (const key of ["avg_us", "p50_us", "p95_us"]) {
        assert.ok(typeof c[key] === "number" && Number.isFinite(c[key]) && c[key] >= 0, `${c.name}.${key}`);
      }
    }
    const names = data.cases.map((c) => c.name);
    assert.ok(names.filter((n) => n.startsWith("on_before_request")).length >= 2, "two on_before_request cases");
    for (const expected of ["on_before_send_headers", "on_headers_received", "clean_url", "on_dns_resolved"]) {
      assert.ok(names.some((n) => n === expected || n.startsWith(expected)), `case ${expected} present`);
    }
  });

  test("check-sizes.sh and latency/smoke helpers exist with stated budgets", () => {
    for (const f of ["scripts/check-sizes.sh", "scripts/bench-latency.mjs", "scripts/smoke-zen.py", "scripts/embed-zen-slim.sh"]) {
      assert.ok(fs.existsSync(path.join(REPO, f)), `${f} exists`);
    }
    const sizes = readText(path.join(REPO, "scripts/check-sizes.sh"));
    assert.match(sizes, /230/, "wasm size budget 230 KiB documented");
    assert.match(sizes, /3\s*\*\s*1024|3145728|3MiB|3 MiB/i, "slim binary size budget 3 MiB documented");
    assert.ok(!/power/i.test(sizes), "check-sizes has no power XPI check");
  });
});

describe("repo hygiene: shield manifest permissions and CSP", () => {
  test("shield permissions drop notifications, keep required protection APIs, CSP allows wasm", () => {
    const manifest = readJson(path.join(SHIELD_EXT, "manifest.json"));
    const perms = manifest.permissions || [];
    assert.ok(Array.isArray(perms));
    for (const p of ["webRequest", "webRequestBlocking", "dns", "tabs", "storage", "browsingData", "contextMenus", "<all_urls>"]) {
      assert.ok(perms.includes(p), `permission ${p} present`);
    }
    assert.ok(!perms.includes("notifications"), "notifications permission removed");
    assert.ok(!("experiment_apis" in manifest), "shield has no experiment_apis");
    assert.ok(!("content_scripts" in manifest), "no static content script injection");
    assert.ok(!("host_permissions" in manifest), "no MV3 host_permissions");
    assert.match(String(manifest.content_security_policy), /wasm-unsafe-eval/, "CSP includes wasm-unsafe-eval");
    assert.ok(manifest.background?.scripts?.includes("wasm_bridge.js"));
    assert.ok(manifest.background?.scripts?.includes("background.js"));
    assert.equal(manifest.browser_action?.default_popup, "popup.html");
    assert.ok(fs.existsSync(path.join(SHIELD_EXT, "popup.html")));
    assert.ok(manifest.commands?.["clear-cache"], "F9 clear-cache command retained");
    assert.equal(manifest.commands["clear-cache"].suggested_key?.default, "F9");
    const files = listFiles(SHIELD_EXT);
    assert.ok(!files.some((f) => /content|inject/i.test(f)), "no injected content script files");
  });

  test("both popup stylesheets implement the shared light/dark design tokens", () => {
    for (const ext of [SHIELD_EXT, SLIM_EXT]) {
      const css = readText(path.join(ext, "popup.css"));
      for (const needle of [
        "#f6f7f9",
        "#0e1015",
        "#047857",
        "#34d399",
        "prefers-color-scheme: dark",
        "color-scheme: light dark",
        ":focus-visible",
      ]) {
        assert.ok(css.includes(needle), `${path.basename(ext)}/popup.css missing token/rule: ${needle}`);
      }
    }
  });
});
