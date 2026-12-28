#!/usr/bin/env python3
"""Headless smoke test: load built unsigned XPIs into a throwaway profile.

Creates a temporary HOME + profile, sideloads the packaged zen-shield and
zen-slim baseline XPIs (plus the zen-slim power companion with --power), writes
the prefs required for local unsigned/experiment installs into user.js, launches
the browser headless on about:blank for ~20 s, then verifies:

  * profile/extensions.json lists every expected addon id with active=true and
    no appDisabled/userDisabled/manifest errors;
  * browser stdout/stderr has no extension-related JS errors/exceptions.

Exits 0 on PASS, non-zero on FAIL. The user's real profile/HOME are never used.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

SHIELD_ID = "zen-shield@neonbrowser.org"
SLIM_BASELINE_ID = "zen-slim@neonbrowser.org"
SLIM_POWER_ID = "zen-slim-power@neonbrowser.org"

XPI_PATHS = {
    SHIELD_ID: REPO_ROOT
    / "extensions"
    / "zen-shield-ext"
    / "dist"
    / f"{SHIELD_ID}.xpi",
    SLIM_BASELINE_ID: REPO_ROOT
    / "extensions"
    / "zen-slim-ext"
    / "dist"
    / f"{SLIM_BASELINE_ID}.xpi",
    SLIM_POWER_ID: REPO_ROOT
    / "extensions"
    / "zen-slim-power-ext"
    / "dist"
    / f"{SLIM_POWER_ID}.xpi",
}

BASE_PREFS = [
    'user_pref("xpinstall.signatures.required", false);',
    'user_pref("extensions.autoDisableScopes", 0);',
    'user_pref("browser.dom.window.dump.enabled", true);',
    'user_pref("devtools.console.stdout.content", true);',
    'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
    'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
    'user_pref("browser.startup.homepage", "about:blank");',
]
POWER_PREF = 'user_pref("extensions.experiments.enabled", true);'


def resolve_browser(requested: str) -> Path:
    if requested == "auto":
        for candidate in ("zen-browser", "firefox"):
            found = shutil.which(candidate)
            if found:
                return Path(found)
        raise SystemExit(
            "error: no browser found in PATH (looked for zen-browser, firefox). "
            "Pass --browser /path/to/browser."
        )
    if requested in ("zen-browser", "firefox"):
        found = shutil.which(requested)
        if not found:
            raise SystemExit(f"error: requested browser not found in PATH: {requested}")
        return Path(found)
    candidate = Path(requested).expanduser()
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return candidate
    found = shutil.which(requested)
    if found:
        return Path(found)
    raise SystemExit(f"error: browser not found: {requested}")


def terminate_group(proc: subprocess.Popen, timeout: float = 6.0) -> None:
    if proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        proc.wait(timeout=timeout)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        proc.wait(timeout=3.0)
    except subprocess.TimeoutExpired:
        pass


def write_user_js(profile: Path, power: bool) -> None:
    prefs = list(BASE_PREFS)
    if power:
        prefs.append(POWER_PREF)
    (profile / "user.js").write_text("\n".join(prefs) + "\n", encoding="utf-8")


def load_addons(extensions_json: Path) -> list[dict]:
    data = json.loads(extensions_json.read_text(encoding="utf-8"))
    if isinstance(data, dict):
        addons = data.get("addons", [])
    elif isinstance(data, list):
        addons = data
    else:
        addons = []
    return [a for a in addons if isinstance(a, dict)]


EXT_MARKERS = [
    SHIELD_ID,
    SLIM_BASELINE_ID,
    SLIM_POWER_ID,
    "moz-extension://",
    "background.js",
    "wasm_bridge.js",
    "popup.js",
    "zenslimengine",
    "zen-shield",
    "zen-slim",
]
ERROR_TOKENS = [
    "javascript error",
    "extensionerror",
    "uncaught",
    "typeerror:",
    "referenceerror:",
    "syntaxerror:",
    "rangeerror:",
    "exception",
    "error:",
    "failed to load",
    "failed to install",
    "not compatible",
    "could not be installed",
    "is invalid",
]


def find_extension_errors(log_text: str) -> list[str]:
    bad: list[str] = []
    for raw_line in log_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        low = line.lower()
        if "extensionerror" in low:
            bad.append(line)
            continue
        has_ext_marker = any(marker in low for marker in EXT_MARKERS)
        has_error_token = any(tok in low for tok in ERROR_TOKENS)
        if has_ext_marker and has_error_token:
            bad.append(line)
    return bad


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        "--browser",
        default="auto",
        help="auto (zen-browser then firefox), zen-browser, firefox, or a browser path",
    )
    ap.add_argument(
        "--power",
        action="store_true",
        help="Also load the zen-slim power companion XPI and expect it active",
    )
    ap.add_argument(
        "--wait",
        type=float,
        default=20.0,
        help="Seconds to let the headless browser run before terminating (default: 20)",
    )
    ap.add_argument(
        "--keep",
        action="store_true",
        help="Keep the temporary HOME/profile/log directory for debugging",
    )
    args = ap.parse_args(argv)

    browser = resolve_browser(args.browser)
    expected = [SHIELD_ID, SLIM_BASELINE_ID]
    if args.power:
        expected.append(SLIM_POWER_ID)

    for addon_id in expected:
        xpi = XPI_PATHS[addon_id]
        if not xpi.is_file():
            print(f"FAIL: missing packaged XPI for {addon_id}: {xpi}", file=sys.stderr)
            print(
                "      Run ./scripts/package-shield.sh, ./scripts/package-slim.sh, "
                "./scripts/package-slim-power.sh first.",
                file=sys.stderr,
            )
            return 1

    tmp = Path(tempfile.mkdtemp(prefix="zen-smoke-"))
    home = tmp / "home"
    profile = tmp / "profile"
    ext_dir = profile / "extensions"
    log_path = tmp / "browser.log"
    try:
        home.mkdir(parents=True, exist_ok=True)
        ext_dir.mkdir(parents=True, exist_ok=True)
        for addon_id in expected:
            shutil.copy2(XPI_PATHS[addon_id], ext_dir / f"{addon_id}.xpi")
        write_user_js(profile, power=args.power)

        env = os.environ.copy()
        env.update(
            {
                "HOME": str(home),
                "XDG_CONFIG_HOME": str(tmp / "xdg-config"),
                "XDG_CACHE_HOME": str(tmp / "xdg-cache"),
                "XDG_DATA_HOME": str(tmp / "xdg-data"),
                "MOZ_HEADLESS": "1",
            }
        )
        cmd = [
            str(browser),
            "--headless",
            "--profile",
            str(profile),
            "--no-remote",
            "about:blank",
        ]

        print("=== zen-shield / zen-slim headless smoke test ===")
        print(f"browser: {browser}")
        print(f"profile: {profile}")
        print(f"expected addons: {', '.join(expected)}")

        timed_out_early = False
        with open(log_path, "wb") as log_file:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                env=env,
                start_new_session=True,
            )
            try:
                deadline = time.monotonic() + max(0.1, args.wait)
                while time.monotonic() < deadline:
                    if proc.poll() is not None:
                        timed_out_early = True
                        break
                    time.sleep(0.2)
            finally:
                terminate_group(proc)

        log_text = log_path.read_text(encoding="utf-8", errors="replace")
        log_lines = log_text.splitlines()
        print(
            f"browser exit: {proc.returncode} "
            f"({'exited before wait elapsed' if timed_out_early else f'terminated after {args.wait:.0f}s'})"
        )

        # 1. extensions.json check
        extensions_json = profile / "extensions.json"
        addons_ok = True
        if not extensions_json.is_file():
            addons_ok = False
            print(f"[FAIL] extensions.json missing: {extensions_json}")
        else:
            try:
                addons = load_addons(extensions_json)
            except (OSError, ValueError) as exc:
                addons = []
                addons_ok = False
                print(f"[FAIL] could not parse extensions.json: {exc}")
            by_id = {str(a.get("id", "")): a for a in addons}
            for addon_id in expected:
                entry = by_id.get(addon_id)
                if entry is None:
                    addons_ok = False
                    print(f"[FAIL] {addon_id}: NOT FOUND in extensions.json")
                    continue
                reasons = []
                if entry.get("active") is not True:
                    reasons.append(f"active={entry.get('active')!r}")
                if entry.get("appDisabled"):
                    reasons.append("appDisabled=true")
                if entry.get("userDisabled"):
                    reasons.append("userDisabled=true")
                for err_key in (
                    "manifestErrors",
                    "validationErrors",
                    "installErrors",
                    "errors",
                ):
                    errs = entry.get(err_key)
                    if errs:
                        reasons.append(f"{err_key}={errs}")
                if reasons:
                    addons_ok = False
                    print(f"[FAIL] {addon_id}: " + "; ".join(reasons))
                else:
                    print(f"[PASS] {addon_id}: active=true, not disabled, no manifest errors")

        # 2. log scan
        ext_errors = find_extension_errors(log_text)
        if ext_errors:
            print(f"[FAIL] extension-related log errors ({len(ext_errors)}):")
            for line in ext_errors[:20]:
                print(f"  {line}")
            if len(ext_errors) > 20:
                print(f"  ... and {len(ext_errors) - 20} more")
        else:
            print(
                f"[PASS] no extension-related JS errors in browser log ({len(log_lines)} lines)"
            )

        if addons_ok and not ext_errors:
            print("RESULT: PASS")
            return 0
        print("RESULT: FAIL")
        if args.keep:
            print(f"kept temp dir: {tmp}")
        return 1
    finally:
        if not args.keep:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
