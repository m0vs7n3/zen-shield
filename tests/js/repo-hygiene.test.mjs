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
  SLIM_POWER_EXT,
  readText,
  readJson,
  listFiles,
} from "./harness.mjs";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeDummyXpi(file) {
  const r = spawnSync(
    "python3",
    [
      "-c",
      `import sys, zipfile\n` +
        `with zipfile.ZipFile(sys.argv[1], "w") as z:\n` +
        `    z.writestr("manifest.json", '{"browser_specific_settings":{"gecko":{"id":"zen-slim-power@neonbrowser.org"}}}')\n`,
      file,
    ],
    { encoding: "utf8" }
  );
  assert.equal(r.status, 0, `create dummy xpi: ${r.stderr}`);
}

function makeDummyHost(file) {
  fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}

describe("repo hygiene: packaging scripts", () => {
  test("package scripts exist and none use --offline", () => {
    const required = [
      "package-shield.sh",
      "package-ext.sh",
      "package-slim.sh",
      "package-slim-power.sh",
    ];
    for (const name of required) {
      const file = path.join(REPO, "scripts", name);
      assert.ok(fs.existsSync(file), `scripts/${name} exists`);
      const src = readText(file);
      assert.ok(!/--offline\b/.test(src), `scripts/${name} must not use --offline`);
    }
    // package-ext.sh is the backwards-compatible baseline slim alias.
    const alias = readText(path.join(REPO, "scripts/package-ext.sh"));
    assert.match(alias, /package-slim\.sh/, "package-ext.sh builds baseline slim");
    // package-slim.sh must not package experiment-apis; power packaging must.
    const slim = readText(path.join(REPO, "scripts/package-slim.sh"));
    const slimPy = slim.slice(slim.indexOf("files = ["));
    const slimFilesBlock = slimPy.slice(0, slimPy.indexOf("]") + 1);
    assert.ok(!/experiment-apis/.test(slimFilesBlock), "baseline slim packaging omits experiment-apis");
    const power = readText(path.join(REPO, "scripts/package-slim-power.sh"));
    assert.match(power, /experiment-apis/, "power packaging includes experiment-apis");
    // No script under scripts/ should pass cargo --offline.
    for (const f of fs.readdirSync(path.join(REPO, "scripts"))) {
      if (!/\.(sh|py|mjs)$/.test(f)) continue;
      const src = readText(path.join(REPO, "scripts", f));
      assert.ok(!/--offline\b/.test(src), `scripts/${f} must not use --offline`);
    }
  });

  test("package.json test/lint scripts are wired and contain no --offline", () => {
    const pkgPath = path.join(REPO, "package.json");
    assert.ok(fs.existsSync(pkgPath), "package.json exists");
    const pkg = readJson(pkgPath);
    assert.ok(pkg.scripts && typeof pkg.scripts === "object");
    assert.match(String(pkg.scripts.test), /node\s+--test\s+tests\/js\/\*\.test\.mjs/);
    assert.ok(pkg.scripts.lint, "lint script present");
    assert.ok(!/--offline\b/.test(JSON.stringify(pkg.scripts)), "package.json scripts use no --offline");
    assert.ok(fs.existsSync(path.join(REPO, "package-lock.json")), "package-lock.json committed");
  });

  test("zen-slim-power.py installer installs/uninstalls cleanly in a temp home/profile", () => {
    const script = path.join(REPO, "scripts/zen-slim-power.py");
    assert.ok(fs.existsSync(script), "installer script exists");
    const root = tempDir("zen-slim-power-test-");
    const home = path.join(root, "home");
    const profile = path.join(root, "profile");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, "user.js"), '// keep me\nuser_pref("browser.startup.page", 1);\n');

    // Dummy host binary + valid minimal XPI containing the required extension id.
    const dummyBin = path.join(root, "dummy-host");
    fs.writeFileSync(dummyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const dummyXpi = path.join(root, "power.xpi");
    const mk = spawnSync(
      "python3",
      [
        "-c",
        `import sys, zipfile\n` +
          `with zipfile.ZipFile(sys.argv[1], "w") as z:\n` +
          `    z.writestr("manifest.json", '{"browser_specific_settings":{"gecko":{"id":"zen-slim-power@neonbrowser.org"}}}')\n`,
        dummyXpi,
      ],
      { encoding: "utf8" }
    );
    assert.equal(mk.status, 0, `create dummy xpi: ${mk.stderr}`);

    const baseArgs = [
      "scripts/zen-slim-power.py",
      "--profile-dir",
      profile,
      "--home",
      home,
      "--xpi",
      dummyXpi,
      "--binary",
      dummyBin,
    ];
    const run = (args) =>
      spawnSync("python3", args, { cwd: REPO, encoding: "utf8", env: { ...process.env, HOME: home } });

    // Before install, status reports missing host artifacts in the temp home.
    let r = run([baseArgs[0], "status", ...baseArgs.slice(1)]);
    assert.equal(r.status, 0, `status failed: ${r.stderr}`);
    assert.match(r.stdout, /MISSING/, "status reports missing host artifacts");

    // Without --yes: refuse, no changes.
    r = run([baseArgs[0], "install", ...baseArgs.slice(1)]);
    assert.notEqual(r.status, 0, "install without --yes must refuse");
    assert.match(r.stderr, /--yes/);
    assert.ok(!fs.existsSync(path.join(profile, "extensions")), "no files written without --yes");
    assert.equal(
      fs.readFileSync(path.join(profile, "user.js"), "utf8"),
      '// keep me\nuser_pref("browser.startup.page", 1);\n'
    );

    // Install with --yes.
    r = run(["scripts/zen-slim-power.py", "install", "--yes", ...baseArgs.slice(1)]);
    assert.equal(r.status, 0, `install failed: ${r.stderr}\n${r.stdout}`);
    assert.match(r.stdout, /SECURITY WARNING/i, "prints security warning");
    assert.match(r.stdout, /extensions\.experiments\.enabled=true/);
    assert.match(r.stdout, /extensions\.autoDisableScopes=0/, "warns about autoDisableScopes");

    const hostManifest = path.join(home, ".mozilla", "native-messaging-hosts", "zen_slim_host.json");
    const hostBin = path.join(home, ".local", "libexec", "zen-slim-host");
    const profileXpi = path.join(profile, "extensions", "zen-slim-power@neonbrowser.org.xpi");
    assert.ok(fs.existsSync(hostManifest), "native messaging manifest installed in temp home");
    assert.ok(fs.existsSync(hostBin), "host binary copied into temp home");
    assert.ok(fs.existsSync(profileXpi), "power XPI copied into profile");
    const man = readJson(hostManifest);
    assert.equal(man.name, "zen_slim_host");
    assert.equal(man.type, "stdio");
    assert.ok(path.isAbsolute(man.path));
    assert.deepEqual(man.allowed_extensions, ["zen-slim-power@neonbrowser.org"]);
    const userJs = fs.readFileSync(path.join(profile, "user.js"), "utf8");
    assert.match(userJs, /extensions\.experiments\.enabled", true/);
    assert.match(userJs, /xpinstall\.signatures\.required", false/);
    assert.match(userJs, /extensions\.autoDisableScopes", 0/, "autoDisableScopes pref present");
    assert.match(userJs, /\/\/ keep me/, "existing user.js preserved");
    const afterInstall = userJs;

    // Idempotent re-install must not duplicate pref block.
    r = run(["scripts/zen-slim-power.py", "install", "--yes", ...baseArgs.slice(1)]);
    assert.equal(r.status, 0, `re-install failed: ${r.stderr}`);
    assert.equal(fs.readFileSync(path.join(profile, "user.js"), "utf8"), afterInstall, "idempotent user.js");

    // Status reports installed pieces.
    r = run(["scripts/zen-slim-power.py", "status", ...baseArgs.slice(1)]);
    assert.equal(r.status, 0, `status failed: ${r.stderr}`);
    assert.match(r.stdout, /OK.*host binary/i);
    assert.match(r.stdout, /OK\] pref extensions\.autoDisableScopes=0/);
    assert.match(r.stdout, /OK\] pref extensions\.experiments\.enabled=true/);

    // Uninstall removes exactly what it added and restores user.js.
    r = run(["scripts/zen-slim-power.py", "uninstall", ...baseArgs.slice(1)]);
    assert.equal(r.status, 0, `uninstall failed: ${r.stderr}\n${r.stdout}`);
    assert.ok(!fs.existsSync(hostManifest), "host manifest removed");
    assert.ok(!fs.existsSync(hostBin), "host binary removed");
    assert.ok(!fs.existsSync(profileXpi), "profile XPI removed");
    assert.equal(
      fs.readFileSync(path.join(profile, "user.js"), "utf8"),
      '// keep me\nuser_pref("browser.startup.page", 1);\n',
      "user.js restored with only original lines"
    );
    // Second uninstall is a clean no-op.
    r = run(["scripts/zen-slim-power.py", "uninstall", ...baseArgs.slice(1)]);
    assert.equal(r.status, 0, "repeat uninstall returns 0");
    r = run(["scripts/zen-slim-power.py", "status", ...baseArgs.slice(1)]);
    assert.equal(r.status, 0, `status after uninstall: ${r.stderr}`);
    assert.match(r.stdout, /MISSING/, "status after uninstall reports missing host");
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("installer tolerates marker substring elsewhere in user.js, is idempotent, and uninstall preserves it", () => {
    const root = tempDir("zen-slim-marker-test-");
    const home = path.join(root, "home");
    const profile = path.join(root, "profile");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(profile, { recursive: true });
    const original =
      '// note: text mentions // >>> zen-slim-power managed begin inline only\n' +
      'user_pref("example.marker", "// <<< zen-slim-power managed end");\n';
    fs.writeFileSync(path.join(profile, "user.js"), original);
    const dummyBin = path.join(root, "dummy-host");
    makeDummyHost(dummyBin);
    const dummyXpi = path.join(root, "power.xpi");
    makeDummyXpi(dummyXpi);
    const run = (args) =>
      spawnSync("python3", args, {
        cwd: REPO,
        encoding: "utf8",
        env: { ...process.env, HOME: home },
      });
    const baseArgs = [
      "scripts/zen-slim-power.py",
      "--profile-dir",
      profile,
      "--home",
      home,
      "--xpi",
      dummyXpi,
      "--binary",
      dummyBin,
    ];
    let r = run([baseArgs[0], "install", "--yes", ...baseArgs.slice(1)]);
    assert.equal(r.status, 0, `install failed: ${r.stderr}\n${r.stdout}`);
    const installed = fs.readFileSync(path.join(profile, "user.js"), "utf8");
    assert.ok(installed.startsWith(original), "original marker-substring lines retained");
    assert.equal(installed.split("\n").filter((l) => l.trim() === "// >>> zen-slim-power managed begin").length, 1);
    assert.match(installed, /extensions\.autoDisableScopes", 0/);
    assert.match(installed, /xpinstall\.signatures\.required", false/);
    assert.match(installed, /extensions\.experiments\.enabled", true/);
    // Idempotent second install.
    r = run([baseArgs[0], "install", "--yes", ...baseArgs.slice(1)]);
    assert.equal(r.status, 0, `re-install failed: ${r.stderr}`);
    assert.equal(fs.readFileSync(path.join(profile, "user.js"), "utf8"), installed, "no duplicate block");
    // Status sees all three prefs.
    r = run([baseArgs[0], "status", ...baseArgs.slice(1)]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /OK\] pref extensions\.autoDisableScopes=0/);
    assert.match(r.stdout, /OK\] pref extensions\.experiments\.enabled=true/);
    assert.match(r.stdout, /OK\] pref xpinstall\.signatures\.required=false/);
    // Uninstall removes exact managed block and all three prefs, keeping substring lines.
    r = run([baseArgs[0], "uninstall", ...baseArgs.slice(1)]);
    assert.equal(r.status, 0, `uninstall failed: ${r.stderr}`);
    assert.equal(fs.readFileSync(path.join(profile, "user.js"), "utf8"), original);
    assert.doesNotMatch(fs.readFileSync(path.join(profile, "user.js"), "utf8"), /autoDisableScopes/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("installer rolls back partial changes on failure and restores pre-existing files", () => {
    const root = tempDir("zen-slim-rollback-test-");
    const home = path.join(root, "home");
    const profile = path.join(root, "profile");
    fs.mkdirSync(path.join(home, ".local", "libexec"), { recursive: true });
    fs.mkdirSync(path.join(home, ".mozilla", "native-messaging-hosts"), { recursive: true });
    fs.mkdirSync(profile, { recursive: true });
    const oldHost = path.join(home, ".local", "libexec", "zen-slim-host");
    const oldManifest = path.join(home, ".mozilla", "native-messaging-hosts", "zen_slim_host.json");
    fs.writeFileSync(oldHost, "old-host-binary", { mode: 0o700 });
    fs.writeFileSync(oldManifest, '{"name":"old-manifest"}\n');
    const originalUserJs = 'user_pref("keep.me", true);\n';
    fs.writeFileSync(path.join(profile, "user.js"), originalUserJs);
    // Force failure during step 3: profile/extensions exists as a regular file.
    fs.writeFileSync(path.join(profile, "extensions"), "not a directory");
    const dummyBin = path.join(root, "dummy-host");
    makeDummyHost(dummyBin);
    const dummyXpi = path.join(root, "power.xpi");
    makeDummyXpi(dummyXpi);
    const r = spawnSync(
      "python3",
      [
        "scripts/zen-slim-power.py",
        "install",
        "--yes",
        "--profile-dir",
        profile,
        "--home",
        home,
        "--xpi",
        dummyXpi,
        "--binary",
        dummyBin,
      ],
      { cwd: REPO, encoding: "utf8", env: { ...process.env, HOME: home } }
    );
    assert.notEqual(r.status, 0, "install must fail");
    assert.match(r.stderr, /rolled back/i, "rollback reported");
    assert.equal(fs.readFileSync(oldHost, "utf8"), "old-host-binary", "pre-existing host binary restored");
    assert.equal(fs.readFileSync(oldManifest, "utf8"), '{"name":"old-manifest"}\n', "pre-existing manifest restored");
    assert.equal(fs.readFileSync(path.join(profile, "user.js"), "utf8"), originalUserJs, "user.js untouched");
    assert.equal(fs.readFileSync(path.join(profile, "extensions"), "utf8"), "not a directory", "blocking file untouched");
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("repo hygiene: benchmark and python scripts", () => {
  test("benchmark-zen.py isolates HOME and host manifest dir by default", () => {
    const src = readText(path.join(REPO, "scripts/benchmark-zen.py"));
    assert.ok(!/Path\.home\s*\(/.test(src), "no Path.home()");
    assert.ok(!/expanduser\(\s*["']~/.test(src), "no expanduser('~')");
    assert.match(src, /sandbox_home/, "uses isolated sandbox HOME");
    assert.match(src, /apply_env\[["']HOME["']\]\s*=\s*sandbox_home/, "passes isolated HOME to apply");
    assert.match(src, /--host-manifest-dir/, "passes temporary --host-manifest-dir");

    // Running --help with a temp HOME must not write to that HOME.
    const root = tempDir("bench-help-");
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const r = spawnSync("python3", ["scripts/benchmark-zen.py", "--help"], {
      cwd: REPO,
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    });
    assert.equal(r.status, 0, `benchmark --help failed: ${r.stderr}`);
    assert.deepEqual(fs.readdirSync(home), [], "--help writes nothing to HOME");
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("all python scripts compile with py_compile", () => {
    const pyFiles = fs
      .readdirSync(path.join(REPO, "scripts"))
      .filter((f) => f.endsWith(".py"))
      .map((f) => path.join("scripts", f));
    assert.ok(pyFiles.length >= 2, "python scripts found");
    const td = tempDir("pycompile-");
    const code = [
      "import sys, os, py_compile, tempfile",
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
    const r = spawnSync("python3", ["-c", code, td, ...pyFiles], { cwd: REPO, encoding: "utf8" });
    fs.rmSync(td, { recursive: true, force: true });
    assert.equal(r.status, 0, `py_compile failed:\n${r.stdout}\n${r.stderr}`);
  });

  test("scripts/check-sizes.sh and latency/smoke helpers exist", () => {
    for (const f of ["scripts/check-sizes.sh", "scripts/bench-latency.mjs", "scripts/smoke-zen.py"]) {
      assert.ok(fs.existsSync(path.join(REPO, f)), `${f} exists`);
    }
    const sizes = readText(path.join(REPO, "scripts/check-sizes.sh"));
    assert.match(sizes, /230/, "wasm size budget 230 KiB documented");
    assert.match(sizes, /3\s*\*\s*1024|3145728|3MiB|3 MiB/i, "host size budget 3 MiB documented");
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
    // No separate injected script files.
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

  test("baseline slim extension directory has no experiment-apis; power has them", () => {
    const slimExp = path.join(SLIM_EXT, "experiment-apis");
    assert.ok(!fs.existsSync(slimExp) || listFiles(slimExp).length === 0, "baseline has no experiment-apis files");
    const powerExp = path.join(SLIM_POWER_EXT, "experiment-apis");
    assert.ok(fs.existsSync(powerExp), "power ext has experiment-apis dir");
    assert.ok(listFiles(powerExp).length >= 2, "power experiment-apis has schema + script");
  });
});
