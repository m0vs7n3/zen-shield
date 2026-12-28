#!/usr/bin/env python3
"""Install / uninstall / inspect the optional zen-slim power companion.

Power mode is an explicit opt-in, per-profile install:
  - copies the zen-slim host binary to <libexec-dir>/zen-slim-host (chmod 755)
  - writes a native messaging host manifest in <host-dir>/zen_slim_host.json
  - copies the power extension XPI into <profile>/extensions/
  - appends a marked, three-pref block to <profile>/user.js:
        extensions.experiments.enabled = true
        xpinstall.signatures.required = false
        extensions.autoDisableScopes = 0

`uninstall` reverses exactly those changes (removing only the marked block from
user.js). Nothing touches the user's default profile unless --profile-dir points
at it. Install requires --yes because it weakens signature enforcement for that
profile and enables local experiment APIs.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import stat
import sys
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
EXT_ID = "zen-slim-power@neonbrowser.org"
HOST_NAME = "zen_slim_host"
BLOCK_BEGIN = "// >>> zen-slim-power managed begin"
BLOCK_END = "// <<< zen-slim-power managed end"
PREF_EXPERIMENTS = 'user_pref("extensions.experiments.enabled", true);'
PREF_SIGNATURES = 'user_pref("xpinstall.signatures.required", false);'
PREF_AUTODISABLE = 'user_pref("extensions.autoDisableScopes", 0);'
PREF_LINES = [PREF_EXPERIMENTS, PREF_SIGNATURES, PREF_AUTODISABLE]

DEFAULT_XPI = (
    REPO_ROOT
    / "extensions"
    / "zen-slim-power-ext"
    / "dist"
    / f"{EXT_ID}.xpi"
)
DEFAULT_BINARY = REPO_ROOT / "target" / "release" / "zen-slim"

SECURITY_WARNING = (
    "SECURITY WARNING: power mode installs an unsigned local extension and writes to\n"
    "  this profile's user.js:\n"
    "    extensions.experiments.enabled=true (local experiment APIs)\n"
    "    xpinstall.signatures.required=false (allow unsigned add-ons)\n"
    "    extensions.autoDisableScopes=0 (allow sideloaded profile add-ons to stay enabled)\n"
    "  These prefs weaken add-on signature/auto-disable protections for the whole\n"
    "  profile. The native host exposes browser memory statistics / pressure signals\n"
    "  only (never URLs, titles, or page content). Restart the browser after\n"
    "  installing or uninstalling. Revert with: zen-slim-power.py uninstall --profile-dir ..."
)


def paths_from_args(args: argparse.Namespace) -> dict[str, Path]:
    home = Path(args.home).expanduser().resolve() if args.home else Path.home()
    host_dir = (
        Path(args.host_dir).expanduser().resolve()
        if args.host_dir
        else home / ".mozilla" / "native-messaging-hosts"
    )
    libexec_dir = (
        Path(args.libexec_dir).expanduser().resolve()
        if args.libexec_dir
        else home / ".local" / "libexec"
    )
    xpi = Path(args.xpi).expanduser().resolve() if args.xpi else DEFAULT_XPI
    binary = Path(args.binary).expanduser().resolve() if args.binary else DEFAULT_BINARY
    profile = Path(args.profile_dir).expanduser().resolve()
    host_bin = libexec_dir / "zen-slim-host"
    manifest = host_dir / f"{HOST_NAME}.json"
    profile_ext_dir = profile / "extensions"
    profile_xpi = profile_ext_dir / f"{EXT_ID}.xpi"
    user_js = profile / "user.js"
    return {
        "home": home,
        "host_dir": host_dir,
        "libexec_dir": libexec_dir,
        "host_bin": host_bin,
        "manifest": manifest,
        "profile": profile,
        "profile_ext_dir": profile_ext_dir,
        "profile_xpi": profile_xpi,
        "user_js": user_js,
        "xpi_src": xpi,
        "binary_src": binary,
    }


def read_manifest_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def find_managed_block(stripped_lines: list[str]) -> tuple[int, int] | None:
    """Locate the managed block using line-exact marker matching.

    `stripped_lines` must already have surrounding whitespace stripped per line.
    Returns (begin_index, end_index) inclusive or None when no markers exist.
    Raises RuntimeError on malformed/nested/duplicate/unterminated markers.
    """
    begin_idx: int | None = None
    end_idx: int | None = None
    for idx, line in enumerate(stripped_lines):
        if line == BLOCK_BEGIN:
            if begin_idx is not None:
                raise RuntimeError("nested/duplicate zen-slim-power managed begin marker")
            begin_idx = idx
        elif line == BLOCK_END:
            if begin_idx is None:
                raise RuntimeError("zen-slim-power managed end marker without begin")
            if end_idx is not None:
                raise RuntimeError("duplicate zen-slim-power managed end marker")
            end_idx = idx
    if begin_idx is not None and end_idx is None:
        raise RuntimeError("unterminated zen-slim-power managed begin marker")
    if begin_idx is None:
        return None
    assert end_idx is not None
    return begin_idx, end_idx


def user_js_block_state(user_js: Path) -> dict[str, bool]:
    result = {
        "file": user_js.exists(),
        "block": False,
        "experiments_pref": False,
        "signatures_pref": False,
        "auto_disable_pref": False,
    }
    if not user_js.exists():
        return result
    try:
        text = user_js.read_text(encoding="utf-8")
    except OSError:
        return result
    lines = [line.strip() for line in text.splitlines()]
    try:
        block = find_managed_block(lines)
    except RuntimeError:
        return result
    if block is None:
        return result
    start, end = block
    block_lines = lines[start + 1 : end]
    result["block"] = True
    result["experiments_pref"] = PREF_EXPERIMENTS in block_lines
    result["signatures_pref"] = PREF_SIGNATURES in block_lines
    result["auto_disable_pref"] = PREF_AUTODISABLE in block_lines
    return result


def validate_user_js_markers(user_js: Path) -> None:
    """Validate existing markers (line-exact) before touching any files."""
    if not user_js.exists():
        return
    text = user_js.read_text(encoding="utf-8")
    find_managed_block([line.strip() for line in text.splitlines()])


def validate_xpi(path: Path) -> str | None:
    if not path.is_file():
        return f"power extension XPI not found: {path}"
    try:
        with zipfile.ZipFile(path, "r") as zf:
            try:
                manifest = zf.read("manifest.json").decode("utf-8", errors="replace")
            except KeyError:
                return f"XPI has no manifest.json: {path}"
    except (OSError, zipfile.BadZipFile) as exc:
        return f"invalid XPI {path}: {exc}"
    if EXT_ID not in manifest:
        return f"XPI manifest does not declare extension id {EXT_ID}: {path}"
    return None


def render_pref_block() -> str:
    return "\n".join([BLOCK_BEGIN, *PREF_LINES, BLOCK_END]) + "\n"


def append_pref_block(user_js: Path) -> bool:
    """Append/upgrade the marked pref block. Returns True if user.js was written.

    Marker detection is line-exact, matching uninstall/status. A line that merely
    mentions marker text is treated as ordinary content. Existing managed blocks
    are upgraded in place (no duplicate block) when a required pref is missing.
    """
    existing = ""
    if user_js.exists():
        existing = user_js.read_text(encoding="utf-8")
        raw_lines = existing.splitlines(keepends=True)
        stripped = [line.strip() for line in raw_lines]
        block = find_managed_block(stripped)
        if block is not None:
            start, end = block
            block_lines = stripped[start + 1 : end]
            if all(pref in block_lines for pref in PREF_LINES):
                return False
            new_lines = (
                raw_lines[:start]
                + [BLOCK_BEGIN + "\n"]
                + [pref + "\n" for pref in PREF_LINES]
                + [BLOCK_END + "\n"]
                + raw_lines[end + 1 :]
            )
            user_js.write_text("".join(new_lines), encoding="utf-8")
            return True
    user_js.parent.mkdir(parents=True, exist_ok=True)
    if existing and not existing.endswith("\n"):
        existing += "\n"
    user_js.write_text(existing + render_pref_block(), encoding="utf-8")
    return True


def strip_pref_block(user_js: Path) -> tuple[int, bool]:
    """Remove only the marked managed block. Returns (lines_removed, file_changed)."""
    if not user_js.exists():
        return 0, False
    text = user_js.read_text(encoding="utf-8")
    raw_lines = text.splitlines(keepends=True)
    block = find_managed_block([line.strip() for line in raw_lines])
    if block is None:
        return 0, False
    start, end = block
    new_lines = raw_lines[:start] + raw_lines[end + 1 :]
    user_js.write_text("".join(new_lines), encoding="utf-8")
    return end - start + 1, True


def backup_file(backups: dict[Path, tuple], path: Path) -> None:
    """Record a file's prior state before the installer modifies/removes it."""
    if path in backups:
        return
    if path.is_symlink():
        backups[path] = ("symlink", os.readlink(path))
    elif path.is_file():
        backups[path] = ("file", path.read_bytes(), stat.S_IMODE(path.stat().st_mode))
    else:
        backups[path] = ("absent",)


def restore_file(path: Path, saved: tuple) -> None:
    kind = saved[0]
    if kind == "absent":
        if path.exists() or path.is_symlink():
            path.unlink()
    elif kind == "symlink":
        if path.exists() or path.is_symlink():
            path.unlink()
        path.parent.mkdir(parents=True, exist_ok=True)
        os.symlink(saved[1], path)
    else:
        _, data, mode = saved
        if path.is_symlink():
            path.unlink()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        os.chmod(path, mode)


def rollback_install(
    backups: dict[Path, tuple], created_dirs: set[Path]
) -> list[str]:
    errors: list[str] = []
    for path, saved in backups.items():
        try:
            restore_file(path, saved)
        except OSError as exc:
            errors.append(f"failed to restore {path}: {exc}")
    for directory in sorted(created_dirs, key=lambda d: len(d.parts), reverse=True):
        try:
            directory.rmdir()
        except OSError:
            pass
    return errors


def ensure_dir(path: Path, created_dirs: set[Path]) -> None:
    """mkdir -p while remembering which directories did not exist before."""
    missing: list[Path] = []
    cur = path
    while not cur.exists():
        missing.append(cur)
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    path.mkdir(parents=True, exist_ok=True)
    created_dirs.update(missing)


def cmd_install(args: argparse.Namespace) -> int:
    p = paths_from_args(args)
    print(SECURITY_WARNING)
    if not args.yes:
        print(
            "\nRefusing to modify files without --yes. Nothing was changed.\n"
            "Re-run with --yes to install into the specified profile:",
            file=sys.stderr,
        )
        print(
            f"  zen-slim-power.py install --yes --profile-dir {p['profile']}",
            file=sys.stderr,
        )
        return 2

    if not p["profile"].is_dir():
        print(
            f"error: profile directory does not exist or is not a directory: {p['profile']}",
            file=sys.stderr,
        )
        return 1
    if not p["binary_src"].is_file():
        print(
            f"error: zen-slim host binary not found: {p['binary_src']}\n"
            "       Build it first: cargo build --release --bin zen-slim",
            file=sys.stderr,
        )
        return 1
    xpi_err = validate_xpi(p["xpi_src"])
    if xpi_err:
        print(f"error: {xpi_err}", file=sys.stderr)
        return 1
    try:
        validate_user_js_markers(p["user_js"])
    except (OSError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    backups: dict[Path, tuple] = {}
    created_dirs: set[Path] = set()
    try:
        # 1. Host binary copy (fresh copy to avoid replacing a running executable in place).
        ensure_dir(p["libexec_dir"], created_dirs)
        backup_file(backups, p["host_bin"])
        if p["host_bin"].exists() or p["host_bin"].is_symlink():
            p["host_bin"].unlink()
        shutil.copy2(p["binary_src"], p["host_bin"])
        os.chmod(
            p["host_bin"],
            stat.S_IRWXU | stat.S_IRGRP | stat.S_IXGRP | stat.S_IROTH | stat.S_IXOTH,
        )

        # 2. Native messaging host manifest with absolute executable path.
        ensure_dir(p["host_dir"], created_dirs)
        backup_file(backups, p["manifest"])
        manifest_obj = {
            "name": HOST_NAME,
            "description": "zen-slim power companion native host (memory stats and pressure signals only)",
            "path": str(p["host_bin"].resolve()),
            "type": "stdio",
            "allowed_extensions": [EXT_ID],
        }
        p["manifest"].write_text(
            json.dumps(manifest_obj, indent=2) + "\n", encoding="utf-8"
        )

        # 3. Power extension XPI sideloaded into the target profile.
        ensure_dir(p["profile_ext_dir"], created_dirs)
        backup_file(backups, p["profile_xpi"])
        shutil.copy2(p["xpi_src"], p["profile_xpi"])

        # 4. Marked prefs block in user.js (idempotent / upgraded in place).
        backup_file(backups, p["user_js"])
        prefs_written = append_pref_block(p["user_js"])
    except (OSError, RuntimeError, shutil.Error) as exc:
        rollback_errors = rollback_install(backups, created_dirs)
        print(
            f"error: install failed and partial changes were rolled back: {exc}",
            file=sys.stderr,
        )
        for err in rollback_errors:
            print(f"  rollback problem: {err}", file=sys.stderr)
        return 1

    print("\nInstalled zen-slim power mode:")
    print(f"  host binary : {p['host_bin']}")
    print(f"  host manifest: {p['manifest']}")
    print(f"  extension   : {p['profile_xpi']}")
    print(
        f"  user.js     : {p['user_js']} "
        f"({'managed block added' if prefs_written else 'managed block already present'})"
    )
    print("\nRestart the browser for the extension and prefs to take effect.")
    print(
        "Uninstall with: python3 scripts/zen-slim-power.py uninstall "
        f"--profile-dir {p['profile']}"
    )
    return 0


def cmd_uninstall(args: argparse.Namespace) -> int:
    p = paths_from_args(args)
    removed_any = False

    for label, path in (
        ("host manifest", p["manifest"]),
        ("host binary", p["host_bin"]),
        ("extension XPI", p["profile_xpi"]),
    ):
        if path.exists() or path.is_symlink():
            try:
                path.unlink()
            except OSError as exc:
                print(f"error: failed to remove {label} {path}: {exc}", file=sys.stderr)
                return 1
            print(f"Removed {label}: {path}")
            removed_any = True
        else:
            print(f"Not present ({label}): {path}")

    try:
        removed_lines, changed = strip_pref_block(p["user_js"])
    except (OSError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    if changed:
        print(
            f"Removed zen-slim-power managed block from {p['user_js']} ({removed_lines} lines)"
        )
        removed_any = True
    else:
        print(f"No zen-slim-power managed block found in {p['user_js']}")

    if removed_any:
        print("Uninstalled zen-slim power mode. Restart the browser to apply.")
    else:
        print("Nothing to uninstall. Restart the browser if you removed files manually.")
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    p = paths_from_args(args)
    print(f"Profile: {p['profile']} ({'exists' if p['profile'].is_dir() else 'missing'})")

    host_ok = p["host_bin"].is_file() and os.access(p["host_bin"], os.X_OK)
    print(
        f"[{'OK' if host_ok else 'MISSING'}] host binary: {p['host_bin']}"
        + ("" if host_ok else "")
    )

    manifest_obj = read_manifest_json(p["manifest"]) if p["manifest"].is_file() else None
    manifest_ok = False
    manifest_note = "missing"
    if manifest_obj is not None:
        mpath = Path(str(manifest_obj.get("path", "")))
        allowed = manifest_obj.get("allowed_extensions", [])
        m_path_ok = mpath.is_absolute() and mpath.is_file() and os.access(mpath, os.X_OK)
        m_allowed_ok = EXT_ID in allowed
        m_name_ok = manifest_obj.get("name") == HOST_NAME
        manifest_ok = m_path_ok and m_allowed_ok and m_name_ok
        problems = []
        if not m_name_ok:
            problems.append(f"name != {HOST_NAME}")
        if not m_path_ok:
            problems.append(f"path not an existing executable: {mpath}")
        if not m_allowed_ok:
            problems.append(f"allowed_extensions missing {EXT_ID}")
        manifest_note = "valid" if manifest_ok else "; ".join(problems)
    print(
        f"[{'OK' if manifest_ok else 'MISSING'}] host manifest: {p['manifest']} ({manifest_note})"
    )

    xpi_ok = p["profile_xpi"].is_file()
    print(f"[{'OK' if xpi_ok else 'MISSING'}] extension XPI: {p['profile_xpi']}")

    prefs = user_js_block_state(p["user_js"])
    print(
        f"[{'OK' if prefs['experiments_pref'] else 'MISSING'}] pref extensions.experiments.enabled=true"
    )
    print(
        f"[{'OK' if prefs['signatures_pref'] else 'MISSING'}] pref xpinstall.signatures.required=false"
    )
    print(
        f"[{'OK' if prefs['auto_disable_pref'] else 'MISSING'}] pref extensions.autoDisableScopes=0"
    )
    print(
        f"[{'OK' if prefs['block'] else 'MISSING'}] user.js managed block in {p['user_js']}"
    )
    installed = (
        host_ok
        and manifest_ok
        and xpi_ok
        and prefs["block"]
        and prefs["experiments_pref"]
        and prefs["signatures_pref"]
        and prefs["auto_disable_pref"]
    )
    print(f"Power mode installed for this profile: {'yes' if installed else 'no'}")
    return 0


def add_common_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--profile-dir",
        required=True,
        help="Target browser profile directory (required; never auto-detected)",
    )
    parser.add_argument(
        "--host-dir",
        default=None,
        help="Native messaging host manifest dir (default: <home>/.mozilla/native-messaging-hosts)",
    )
    parser.add_argument(
        "--libexec-dir",
        default=None,
        help="Directory for the installed host binary (default: <home>/.local/libexec)",
    )
    parser.add_argument(
        "--xpi",
        default=None,
        help=f"Power extension XPI (default: {DEFAULT_XPI})",
    )
    parser.add_argument(
        "--binary",
        default=None,
        help=f"Built host binary to copy (default: {DEFAULT_BINARY})",
    )
    parser.add_argument(
        "--home",
        default=None,
        help="Override HOME for default --host-dir/--libexec-dir (for tests)",
    )


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="Install/uninstall/status for the optional zen-slim power companion."
    )
    sub = ap.add_subparsers(dest="command", required=True)

    p_status = sub.add_parser("status", help="Report installed components and prefs")
    add_common_args(p_status)
    p_status.set_defaults(func=cmd_status)

    p_install = sub.add_parser("install", help="Install power mode into an existing profile")
    add_common_args(p_install)
    p_install.add_argument(
        "--yes",
        action="store_true",
        help="Confirm the security warning and perform the install",
    )
    p_install.set_defaults(func=cmd_install)

    p_uninstall = sub.add_parser("uninstall", help="Remove everything install added")
    add_common_args(p_uninstall)
    p_uninstall.set_defaults(func=cmd_uninstall)

    args = ap.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
