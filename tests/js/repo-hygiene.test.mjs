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

function findSlimCli() {
  for (const rel of ["target/release/zen-slim", "target/debug/zen-slim"]) {
    const file = path.join(REPO, rel);
    if (fs.existsSync(file)) return file;
  }
  return null;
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
    assert.match(src, /proxy-lab/i, "documents that the privacy scenario is a proxy-lab memory load");
    assert.match(
      src,
      /request-filtering checks are not reported|not reported/i,
      "does not misreport shield request filtering in the memory benchmark"
    );
    assert.ok(!/\[FAIL\]|\bFAIL\b/.test(src), "no misleading privacy request-check FAIL table");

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


describe("repo hygiene: zen-slim CLI regressions", () => {
  test("CLI rejects nonexistent profile, resolves quoted profiles.ini paths, refuses malformed managed block", (t) => {
    const cli = findSlimCli();
    if (!cli) {
      t.skip("zen-slim binary not built; Rust profile tests cover these regressions");
      return;
    }
    const root = tempDir("zen-slim-cli-test-");
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const env = { ...process.env, HOME: home };
    delete env.ZEN_PROFILE_DIR;

    // 1. Nonexistent explicit --profile fails and does not create the directory.
    const missing = path.join(root, "does-not-exist");
    let r = run(cli, ["embed", "--profile", missing, "--dry-run"], { env });
    assert.notEqual(r.status, 0, "nonexistent --profile must fail");
    assert.match(r.stderr, /does not exist|not a directory|profile/i);
    assert.ok(!fs.existsSync(missing), "nonexistent profile directory is not created");

    // 2. Quoted profiles.ini Path/Default resolve to the real profile directory.
    const zenDir = path.join(home, ".config", "zen");
    const realProfile = path.join(zenDir, "Profiles", "Quoted Profile");
    fs.mkdirSync(realProfile, { recursive: true });
    fs.writeFileSync(path.join(realProfile, "prefs.js"), "");
    fs.writeFileSync(
      path.join(zenDir, "profiles.ini"),
      '[Profile0]\nName=quoted\nIsRelative=1\nPath="Profiles/Quoted Profile"\nDefault="1"\n\n' +
        '[Profile1]\nName=other\nIsRelative=1\nPath="Profiles/Other Profile"\n'
    );
    r = run(cli, ["embed", "--dry-run"], { env });
    assert.equal(r.status, 0, `quoted profiles.ini dry-run failed: ${r.stderr}\n${r.stdout}`);
    assert.ok(
      r.stdout.includes(path.join(realProfile, "user.js")),
      `resolved quoted path in output: ${r.stdout}`
    );
    assert.ok(!r.stdout.includes('"Profiles/Quoted Profile"'), "profile path is unquoted");
    assert.ok(!fs.existsSync(path.join(realProfile, "user.js")), "dry-run leaves user.js untouched");
    assert.match(r.stdout, /zen-slim managed block \(start\)/, "dry-run prints managed block");
    assert.match(r.stdout, /xpinstall\.signatures\.required", false/, "unsigned pref present");
    assert.match(r.stdout, /extensions\.autoDisableScopes", 0/, "autoDisableScopes pref present");
    assert.doesNotMatch(r.stdout, /extensions\.experiments\.enabled/, "no experiments pref in slim embed");

    // 3. Malformed (unterminated) managed block fails and leaves user.js byte-identical.
    const malformedProfile = path.join(root, "malformed-profile");
    fs.mkdirSync(malformedProfile);
    const original =
      'user_pref("custom.before", 1);\n' +
      "// >>> zen-slim managed block (start)\n" +
      'user_pref("custom.after", 2);\n';
    const userJs = path.join(malformedProfile, "user.js");
    fs.writeFileSync(userJs, original);
    for (const args of [
      ["embed", "--profile", malformedProfile, "--dry-run"],
      ["embed", "--profile", malformedProfile],
    ]) {
      r = run(cli, args, { env });
      assert.notEqual(r.status, 0, `malformed block must fail for ${args.join(" ")}`);
      assert.match(r.stderr, /unterminated/i, "clear unterminated-block error");
      assert.equal(fs.readFileSync(userJs, "utf8"), original, "user.js untouched on failure");
      assert.ok(!fs.existsSync(path.join(malformedProfile, "extensions")), "no extension copied on failure");
    }
    // Revert on a malformed/unterminated block is a safe no-op (never truncates user prefs).
    r = run(cli, ["revert", "--profile", malformedProfile], { env });
    assert.equal(r.status, 0, "revert safely no-ops on malformed block");
    assert.equal(fs.readFileSync(userJs, "utf8"), original, "user.js untouched by revert on malformed block");
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("repo hygiene: README, benchmark JSON and visual assets", () => {
  test("README memory/benchmark sections, benchmark JSON files and assets are consistent", () => {
    const readme = readText(path.join(REPO, "README.md"));
    assert.match(readme, /## Benchmarks/, "README has benchmarks section");
    assert.match(readme, /Memory benchmark/i, "README has memory benchmark section");
    assert.match(readme, /docs\/benchmarks\/memory\.json/, "README references memory benchmark JSON");
    assert.match(readme, /proxy-lab|proxy lab/i, "README explains proxy-lab privacy scenario honestly");
    assert.match(readme, /zen-slim embed|embed-zen-slim\.sh/, "README documents slim embed flow");
    // Every image referenced from README exists.
    let imageRefs = 0;
    for (const m of readme.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
      if (/^(https?:|data:)/i.test(m[1])) continue;
      imageRefs++;
      const imgPath = path.join(REPO, m[1]);
      assert.ok(fs.existsSync(imgPath), `README image exists: ${m[1]}`);
      assert.ok(fs.statSync(imgPath).size > 0, `README image nonempty: ${m[1]}`);
    }
    for (const m of readme.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
      if (/^(https?:|data:)/i.test(m[1])) continue;
      imageRefs++;
      const imgPath = path.join(REPO, m[1].split(/\s+/)[0]);
      assert.ok(fs.existsSync(imgPath), `README markdown image exists: ${m[1]}`);
    }
    assert.ok(imageRefs >= 3, "README embeds banner/architecture/benchmark images");

    const latencyPath = path.join(REPO, "docs/benchmarks/latency.json");
    assert.ok(fs.existsSync(latencyPath), "docs/benchmarks/latency.json exists");
    const latency = readJson(latencyPath);
    assert.ok(latency.meta && typeof latency.meta === "object");
    assert.ok(typeof latency.meta.n === "number" && latency.meta.n > 0);
    assert.ok(typeof latency.meta.wasm_bytes === "number" && latency.meta.wasm_bytes > 0);
    assert.equal(typeof latency.meta.node, "string");
    assert.ok(Array.isArray(latency.cases) && latency.cases.length >= 6);
    const latencyNames = [];
    for (const c of latency.cases) {
      assert.equal(typeof c.name, "string");
      latencyNames.push(c.name);
      for (const key of ["avg_us", "p50_us", "p95_us"]) {
        assert.ok(typeof c[key] === "number" && Number.isFinite(c[key]) && c[key] > 0, `${c.name}.${key}`);
      }
    }
    for (const required of ["on_before_request", "on_before_send_headers", "on_headers_received", "clean_url", "on_dns_resolved"]) {
      assert.ok(latencyNames.some((n) => n.startsWith(required)), `latency.json has ${required} case`);
    }

    const memoryPath = path.join(REPO, "docs/benchmarks/memory.json");
    assert.ok(fs.existsSync(memoryPath), "docs/benchmarks/memory.json exists");
    const memory = readJson(memoryPath);
    assert.ok(memory.meta && typeof memory.meta === "object");
    assert.equal(typeof memory.meta.generated_at, "string");
    assert.ok(Array.isArray(memory.meta.modes) && memory.meta.modes.includes("stock") && memory.meta.modes.includes("slim"));
    assert.match(String(memory.meta.note || ""), /proxy-lab/i, "memory JSON note explains proxy-lab scenario");
    assert.ok(memory.scenarios && typeof memory.scenarios === "object");
    for (const sc of ["idle", "churn", "mixed", "privacy"]) {
      assert.ok(memory.scenarios[sc], `memory scenario ${sc} present`);
      for (const mode of ["stock", "slim"]) {
        const row = memory.scenarios[sc][mode];
        assert.ok(row && typeof row === "object", `memory ${sc}/${mode} present`);
        for (const key of ["pss_mib", "uss_mib", "rss_mib", "swap_mib", "total_mib", "procs", "cpu_pct"]) {
          assert.ok(typeof row[key] === "number" && Number.isFinite(row[key]), `${sc}/${mode}.${key}`);
        }
      }
    }

    for (const rel of [
      "docs/assets/banner.svg",
      "docs/assets/architecture.svg",
      "docs/assets/showcase.png",
      "docs/assets/bench-latency.svg",
      "docs/assets/bench-memory.svg",
      "docs/assets/bench-sizes.svg",
      "docs/assets/shield-overview-light.png",
      "docs/assets/shield-overview-dark.png",
      "docs/assets/shield-settings-light.png",
      "docs/assets/shield-settings-dark.png",
      "docs/assets/slim-light.png",
      "docs/assets/slim-dark.png",
    ]) {
      const file = path.join(REPO, rel);
      assert.ok(fs.existsSync(file), `asset exists: ${rel}`);
      assert.ok(fs.statSync(file).size > 0, `asset nonempty: ${rel}`);
    }
  });
});
