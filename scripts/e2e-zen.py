#!/usr/bin/env python3
"""Real-browser end-to-end tests for zen-shield using Marionette raw TCP.

Launches headless Zen or Firefox with a throwaway HOME/profile, installs the
packaged shield XPI (sideloaded profile install, with a temporary-addon
fallback via chrome AddonManager for release Firefox builds that reject
unsigned sideloads), serves local HTTP fixtures on 127.0.0.1/ephemeral port,
and drives the extension through real navigations, requests and popup
messages. Python stdlib only.

Usage:
  python3 scripts/e2e-zen.py [--browser zen-browser|firefox|auto|PATH]
                             [--only SUBSTR] [--list] [--keep]
                             [--timeout SECONDS]

Exit code 0 only when every selected test passes. JSON summary is printed at
the end (and on failures, clear diagnostics are included in the summary).
"""

from __future__ import annotations

import argparse
import html
import http.server
import json
import os
import re
import shutil
import signal
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SHIELD_ID = "zen-shield@neonbrowser.org"
XPI_PATH = (
    REPO_ROOT
    / "extensions"
    / "zen-shield-ext"
    / "dist"
    / f"{SHIELD_ID}.xpi"
)
XPI_REL_FLAT = SHIELD_ID + ".xpi"

LOCAL_TEST_DOMAINS = "public.test,rebind.test,www.google.com,google.com"

BASE_PREFS = [
    'user_pref("xpinstall.signatures.required", false);',
    'user_pref("extensions.autoDisableScopes", 0);',
    'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
    'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
    'user_pref("toolkit.telemetry.enabled", false);',
    'user_pref("datareporting.healthreport.uploadEnabled", false);',
    'user_pref("browser.startup.homepage", "about:blank");',
    'user_pref("browser.startup.page", 0);',
    'user_pref("browser.tabs.warnOnClose", false);',
    'user_pref("browser.warnOnQuit", false);',
    'user_pref("browser.sessionstore.resume_from_crash", false);',
    'user_pref("browser.newtabpage.enabled", false);',
    'user_pref("app.update.auto", false);',
    'user_pref("app.update.enabled", false);',
    'user_pref("browser.search.update", false);',
    'user_pref("services.settings.server", "http://127.0.0.1:9/");',
    f'user_pref("network.dns.localDomains", "{LOCAL_TEST_DOMAINS}");',
    'user_pref("network.proxy.type", 0);',
    'user_pref("network.dns.disableIPv6", true);',
    'user_pref("network.http.sendRefererHeader", 2);',
    'user_pref("network.http.referer.defaultPolicy", 3);',
    'user_pref("network.http.referer.trimmingPolicy", 0);',
    'user_pref("network.http.referer.XOriginPolicy", 0);',
    'user_pref("network.http.referer.XOriginTrimmingPolicy", 0);',
    # Make local HTTP cookies/subresources behave deterministically for tests.
    'user_pref("network.cookie.cookieBehavior", 0);',
    'user_pref("network.cookie.sameSite.laxByDefault", false);',
    'user_pref("network.cookie.sameSite.noneRequiresSecure", false);',
    'user_pref("privacy.globalprivacycontrol.enabled", false);',
    'user_pref("privacy.globalprivacycontrol.functionality.enabled", false);',
    'user_pref("privacy.donottrackheader.enabled", false);',
    'user_pref("privacy.trackingprotection.enabled", false);',
    'user_pref("privacy.trackingprotection.pbmode.enabled", false);',
    'user_pref("privacy.trackingprotection.cryptomining.enabled", false);',
    'user_pref("privacy.trackingprotection.fingerprinting.enabled", false);',
    'user_pref("marionette.active", true);',
    'user_pref("marionette.port", {port});',
]

# Hosts in the local test lab (loopback aliases + localDomains names).
RESET_HOSTS = (
    [f"127.0.0.{i}" for i in range(1, 41)]
    + ["localhost", "public.test", "rebind.test", "www.google.com", "google.com"]
)
OVERRIDE_DOMAINS = RESET_HOSTS + ["example.org", "sub.example.org", "paused.example", "burn.example"]

HIGH_ENTROPY_ID = "a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c"
COOKIE_ID = "k9f2m7x4q1z6w5n0b8v2c9y4t7r3a8p1"


class E2EFailure(AssertionError):
    pass


def check(cond, message):
    if not cond:
        raise E2EFailure(message)


def wait_until(fn, timeout=4.0, interval=0.04, label="condition"):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            value = fn()
        except Exception as exc:  # noqa: BLE001 - poll loop records last error
            last = exc
            value = None
        if value:
            return value
        time.sleep(interval)
    raise E2EFailure(f"timed out after {timeout:.1f}s waiting for {label} (last={last!r})")


class TestServer:
    """Threaded local HTTP fixture server bound to 0.0.0.0 on an ephemeral port."""

    def __init__(self):
        self.lock = threading.Lock()
        self.requests = []
        self.reports = []
        self.port = 0
        server_ref = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def _record(self, method, body=b""):
                headers = {k.lower(): v for k, v in self.headers.items()}
                entry = {
                    "method": method,
                    "path": self.path,
                    "headers": headers,
                    "body": body.decode("utf-8", "replace"),
                    "ts": time.time(),
                }
                with server_ref.lock:
                    server_ref.requests.append(entry)
                return entry

            def _send(self, status, body, content_type="text/html; charset=utf-8", extra_headers=()):
                if isinstance(body, str):
                    body = body.encode("utf-8")
                try:
                    self.send_response(status)
                    self.send_header("Content-Type", content_type)
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Cache-Control", "no-store")
                    for name, value in extra_headers:
                        self.send_header(name, value)
                    self.end_headers()
                    if body:
                        self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or "0")
                body = self.rfile.read(length) if length > 0 else b""
                self._record("POST", body)
                self._send(200, "<html><body>posted</body></html>")

            def do_GET(self):
                entry = self._record("GET")
                parsed = urllib.parse.urlsplit(self.path)
                path = parsed.path
                q = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)

                def q1(name, default=""):
                    return (q.get(name) or [default])[0]

                if path == "/report":
                    with server_ref.lock:
                        server_ref.reports.append(
                            {
                                "tag": q1("tag"),
                                "host": q1("host"),
                                "data": q1("data"),
                                "path": self.path,
                                "ts": time.time(),
                            }
                        )
                    self._send(204, b"", "text/plain")
                    return

                if path == "/setcookie":
                    name = q1("name", "sid")
                    value = q1("value", COOKIE_ID)
                    self._send(
                        200,
                        "<html><body>setcookie</body></html>",
                        extra_headers=[("Set-Cookie", f"{name}={value}; Path=/")],
                    )
                    return

                if path == "/check-cookie":
                    page = (
                        "<!doctype html><html><body><p>check-cookie</p><script>"
                        "fetch('/report?tag=cookie&host=' + encodeURIComponent(location.hostname)"
                        " + '&data=' + encodeURIComponent(document.cookie));"
                        "</script></body></html>"
                    )
                    self._send(200, page)
                    return

                if path == "/store":
                    page = """<!doctype html><html><body><p>store</p><script>
(async () => {
  try {
    localStorage.setItem('e2e_ls', 'v1');
    document.cookie = 'e2e_c=v1; Path=/';
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('e2e_db', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('s')) req.result.createObjectStore('s');
      };
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction('s', 'readwrite');
          tx.objectStore('s').put('v1', 'k');
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); reject(tx.error); };
        } catch (e) { db.close(); reject(e); }
      };
      req.onerror = () => reject(req.error);
    });
    fetch('/report?tag=store&host=' + encodeURIComponent(location.hostname) +
      '&data=' + encodeURIComponent(JSON.stringify({href: location.href, ok: true})));
  } catch (e) {
    fetch('/report?tag=store&host=' + encodeURIComponent(location.hostname) +
      '&data=' + encodeURIComponent(JSON.stringify({href: location.href, ok: false, error: String(e)})));
  }
})();
</script></body></html>"""
                    self._send(200, page)
                    return

                if path == "/check":
                    page = """<!doctype html><html><body><p>check</p><script>
(async () => {
  let ls = null;
  try { ls = localStorage.getItem('e2e_ls'); } catch (e) { ls = 'err'; }
  const cookie = document.cookie;
  let idb = 'none';
  try {
    idb = await new Promise((resolve) => {
      let fresh = false;
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      setTimeout(() => finish('timeout'), 1500);
      let req;
      try { req = indexedDB.open('e2e_db'); } catch (e) { finish('err'); return; }
      req.onupgradeneeded = () => { fresh = true; };
      req.onsuccess = () => {
        const db = req.result;
        if (fresh) { db.close(); finish('fresh'); return; }
        try {
          if (!db.objectStoreNames.contains('s')) { db.close(); finish('empty'); return; }
          const tx = db.transaction('s', 'readonly');
          const get = tx.objectStore('s').get('k');
          get.onsuccess = () => { const v = get.result; db.close(); finish(v === undefined ? 'missing' : String(v)); };
          get.onerror = () => { db.close(); finish('err'); };
        } catch (e) { db.close(); finish('err'); }
      };
      req.onerror = () => finish('err');
    });
  } catch (e) { idb = 'err'; }
  fetch('/report?tag=check&host=' + encodeURIComponent(location.hostname) +
    '&data=' + encodeURIComponent(JSON.stringify({ls, cookie, idb, href: location.href})));
})();
</script></body></html>"""
                    self._send(200, page)
                    return

                if path == "/formpost":
                    action = q1("action", "/post")
                    page = (
                        "<!doctype html><html><body><form id='f' method='POST' action='"
                        + html.escape(action, quote=True)
                        + "'><input name='field' value='v'><button type='submit'>go</button></form>"
                        "<script>document.getElementById('f').submit();</script></body></html>"
                    )
                    self._send(200, page)
                    return

                if path == "/tracker":
                    extra = []
                    if q1("setcookie"):
                        extra.append(("Set-Cookie", f"uid={HIGH_ENTROPY_ID}; Path=/"))
                    if q1("etag"):
                        extra.append(("ETag", '"e7a9f1c3b5d24860"'))
                    gif = (
                        b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!"
                        b"\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00"
                        b"\x00\x02\x02D\x01\x00;"
                    )
                    self._send(200, gif, "image/gif", extra)
                    return

                if path == "/page":
                    img = q1("img")
                    rp = q1("rp")
                    body = "<!doctype html><html><head><meta charset='utf-8'><title>e2e page</title></head><body><h1>page ok</h1>"
                    if img:
                        attr = f" referrerpolicy='{html.escape(rp, quote=True)}'" if rp else ""
                        body += f"<img id='target'{attr} src='{html.escape(img, quote=True)}'>"
                    body += "</body></html>"
                    self._send(200, body)
                    return

                if path == "/url":
                    self._send(
                        200,
                        "<!doctype html><html><head><title>google-url-fallback</title></head>"
                        "<body>google url endpoint reached</body></html>",
                    )
                    return

                # Generic fixture endpoint (also records requests for block checks).
                self._send(
                    200,
                    f"<!doctype html><html><head><meta charset='utf-8'><title>{html.escape(path)}</title></head>"
                    f"<body>ok {html.escape(path)}</body></html>",
                )

        class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True
            allow_reuse_address = True

            def handle_error(self, request, client_address):
                exc = sys.exc_info()[1]
                if isinstance(exc, (BrokenPipeError, ConnectionResetError)):
                    return
                super().handle_error(request, client_address)

        self.httpd = Server(("0.0.0.0", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def base(self, host):
        return f"http://{host}:{self.port}"

    def reset(self):
        with self.lock:
            self.requests.clear()
            self.reports.clear()

    def snapshot_requests(self):
        with self.lock:
            return list(self.requests)

    def snapshot_reports(self):
        with self.lock:
            return list(self.reports)

    def find_request(self, pred, timeout=4.0, label="request"):
        def probe():
            for r in self.snapshot_requests():
                if pred(r):
                    return r
            return None

        return wait_until(probe, timeout=timeout, label=label)

    def count_requests(self, pred):
        return sum(1 for r in self.snapshot_requests() if pred(r))

    def wait_request(self, path_equals=None, path_contains=None, method=None, timeout=4.0):
        def pred(r):
            sp = urllib.parse.urlsplit(r["path"])
            if method and r["method"] != method:
                return False
            if path_equals is not None and sp.path != path_equals:
                return False
            if path_contains is not None and path_contains not in r["path"]:
                return False
            return True

        try:
            return self.find_request(pred, timeout=timeout, label=f"request {path_equals or path_contains}")
        except E2EFailure as exc:
            seen = [r["path"] for r in self.snapshot_requests()][-12:]
            raise E2EFailure(f"{exc}; seen={seen}") from None

    def wait_report(self, tag, pred=None, timeout=5.0, label=None):
        def probe():
            for rep in self.snapshot_reports():
                if rep["tag"] != tag:
                    continue
                if pred is None or pred(rep):
                    return rep
            return None

        return wait_until(probe, timeout=timeout, label=label or f"report {tag}")

    def shutdown(self):
        try:
            self.httpd.shutdown()
            self.httpd.server_close()
        except Exception:  # noqa: BLE001
            pass


def free_tcp_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def resolve_browser(requested):
    if requested == "auto":
        for candidate in ("zen-browser", "firefox"):
            found = shutil.which(candidate)
            if found:
                return Path(found)
        raise SystemExit(
            "error: no browser found in PATH (looked for zen-browser, firefox); pass --browser PATH"
        )
    if requested in ("zen-browser", "firefox"):
        found = shutil.which(requested)
        if not found:
            raise SystemExit(f"error: requested browser not found in PATH: {requested}")
        return Path(found)
    candidate = Path(requested).expanduser()
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return candidate.resolve()
    found = shutil.which(requested)
    if found:
        return Path(found)
    raise SystemExit(f"error: browser not found: {requested}")


class BrowserSession:
    """One headless browser + Marionette raw-TCP client for a profile."""

    def __init__(self, browser, tmp_dir, profile, server, xpi_path, expect_ready=True):
        self.browser = browser
        self.tmp_dir = Path(tmp_dir)
        self.home = self.tmp_dir / "home"
        self.profile = Path(profile)
        self.server = server
        self.xpi_path = Path(xpi_path)
        self.expect_ready = expect_ready
        self.marionette_port = free_tcp_port()
        self.proc = None
        self.log_path = self.tmp_dir / f"browser-{self.marionette_port}.log"
        self.log_file = None
        self.sock = None
        self.buf = b""
        self.mid = 0
        self.host = None
        self.context = "content"
        self.last_nav_error = None
        self.popup_url = None
        self._launch()

    # -- process / marionette plumbing -------------------------------------
    def _write_prefs(self):
        prefs = []
        for line in BASE_PREFS:
            if "{port}" in line:
                line = line.replace("{port}", str(self.marionette_port))
            prefs.append(line)
        (self.profile / "user.js").write_text("\n".join(prefs) + "\n", encoding="utf-8")

    def _launch(self):
        self.home.mkdir(parents=True, exist_ok=True)
        (self.profile / "extensions").mkdir(parents=True, exist_ok=True)
        # Sideload copy; harmless if later installed temporarily instead.
        dest = self.profile / "extensions" / XPI_REL_FLAT
        try:
            if not dest.exists() or dest.stat().st_size != self.xpi_path.stat().st_size:
                shutil.copy2(self.xpi_path, dest)
        except Exception:  # noqa: BLE001
            pass
        self.marionette_port = free_tcp_port()
        self._write_prefs()
        env = os.environ.copy()
        env.update(
            {
                "HOME": str(self.home),
                "XDG_CONFIG_HOME": str(self.tmp_dir / "xdg-config"),
                "XDG_CACHE_HOME": str(self.tmp_dir / "xdg-cache"),
                "XDG_DATA_HOME": str(self.tmp_dir / "xdg-data"),
                "MOZ_HEADLESS": "1",
                "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1",
            }
        )
        self.log_path = self.tmp_dir / f"browser-{self.marionette_port}.log"
        self.log_file = open(self.log_path, "wb")
        cmd = [
            str(self.browser),
            "--headless",
            "--marionette",
            "--profile",
            str(self.profile),
            "--no-remote",
            "about:blank",
        ]
        self.proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=self.log_file,
            stderr=subprocess.STDOUT,
            env=env,
            start_new_session=True,
        )
        deadline = time.monotonic() + 30.0
        last_err = None
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(
                    f"browser exited early with code {self.proc.returncode}: {self._log_tail()}"
                )
            try:
                self.sock = socket.create_connection(("127.0.0.1", self.marionette_port), timeout=1.0)
                break
            except OSError as exc:
                last_err = exc
                time.sleep(0.15)
        if self.sock is None:
            raise RuntimeError(
                f"could not connect to Marionette port {self.marionette_port} ({last_err}); {self._log_tail()}"
            )
        self.sock.settimeout(25.0)
        self.buf = b""
        self._recv_packet()  # hello
        self.cmd("WebDriver:NewSession", {"capabilities": {}})
        try:
            self.cmd("WebDriver:SetTimeouts", {"pageLoad": 3000, "script": 20000, "implicit": 0})
        except Exception:  # noqa: BLE001
            pass
        self._install_extension()
        self._set_context("content")
        self.popup_url = f"moz-extension://{self.host}/popup.html"
        self.navigate(self.popup_url)
        if self.expect_ready:
            self.wait_ready(True, timeout=10.0)
        else:
            self.wait_ready(False, timeout=6.0)

    def _install_extension(self):
        self._set_context("chrome")
        # Give sideloaded installs (Zen) a short window to register.
        self.host = self._poll_host(1.8)
        if self.host is None:
            # Release Firefox rejects unsigned sideloads; install as temporary addon.
            install_script = """
const cb = arguments[arguments.length - 1];
(async () => {
  try {
    const mod = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
    const file = Components.classes["@mozilla.org/file/local;1"]
      .createInstance(Components.interfaces.nsIFile);
    file.initWithPath(arguments[0]);
    const addon = await mod.AddonManager.installTemporaryAddon(file);
    cb({ok: true, id: addon.id, version: addon.version});
  } catch (e) {
    cb({ok: false, error: String(e), stack: e && e.stack ? e.stack : ""});
  }
})();
"""
            res = self.cmd("WebDriver:ExecuteAsyncScript", {"script": install_script, "args": [str(self.xpi_path)]})
            value = res.get("value") if isinstance(res, dict) else None
            if not isinstance(value, dict) or not value.get("ok"):
                raise RuntimeError(f"temporary addon install failed: {value}; {self._log_tail()}")
            self.host = self._poll_host(6.0)
        if not self.host:
            raise RuntimeError(f"extension {SHIELD_ID} did not load; {self._log_tail()}")

    def _poll_host(self, timeout):
        deadline = time.monotonic() + timeout
        script = (
            'const p = WebExtensionPolicy.getByID("%s");'
            "return p ? p.mozExtensionHostname : null;" % SHIELD_ID
        )
        while time.monotonic() < deadline:
            if self.proc and self.proc.poll() is not None:
                return None
            try:
                res = self.cmd("WebDriver:ExecuteScript", {"script": script, "args": []})
                host = res.get("value") if isinstance(res, dict) else None
                if host:
                    return host
            except Exception:  # noqa: BLE001
                pass
            time.sleep(0.12)
        return None

    def _log_tail(self, lines=25):
        try:
            text = self.log_path.read_text(encoding="utf-8", errors="replace")
            return "\n".join(text.splitlines()[-lines:])
        except Exception:  # noqa: BLE001
            return ""

    def _recv_packet(self):
        while b":" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise EOFError("Marionette socket closed")
            self.buf += chunk
        len_bytes, rest = self.buf.split(b":", 1)
        length = int(len_bytes)
        while len(rest) < length:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise EOFError("Marionette socket closed mid-message")
            rest += chunk
        payload = rest[:length]
        self.buf = rest[length:]
        return json.loads(payload)

    def cmd(self, name, params=None):
        self.mid += 1
        data = json.dumps([0, self.mid, name, params or {}]).encode("utf-8")
        self.sock.sendall(str(len(data)).encode("ascii") + b":" + data)
        response = self._recv_packet()
        if response[2] is not None:
            raise RuntimeError(f"{name}: {response[2]}")
        return response[3]

    def _set_context(self, context):
        if self.context == context:
            return
        self.cmd("Marionette:SetContext", {"value": context})
        self.context = context

    # -- high level commands ------------------------------------------------
    def js(self, script, args=None):
        self._set_context("content")
        res = self.cmd("WebDriver:ExecuteScript", {"script": script, "args": args or []})
        return res.get("value") if isinstance(res, dict) else None

    def aexec(self, script, args=None):
        self._set_context("content")
        res = self.cmd("WebDriver:ExecuteAsyncScript", {"script": script, "args": args or []})
        return res.get("value") if isinstance(res, dict) else None

    def chrome_js(self, script, args=None):
        self._set_context("chrome")
        res = self.cmd("WebDriver:ExecuteScript", {"script": script, "args": args or []})
        return res.get("value") if isinstance(res, dict) else None

    def chrome_aexec(self, script, args=None):
        self._set_context("chrome")
        res = self.cmd("WebDriver:ExecuteAsyncScript", {"script": script, "args": args or []})
        return res.get("value") if isinstance(res, dict) else None

    def navigate(self, url):
        self._set_context("content")
        try:
            self.cmd("WebDriver:Navigate", {"url": url})
            self.last_nav_error = None
            return True
        except RuntimeError as exc:
            self.last_nav_error = str(exc)
            return False

    def current_url(self):
        try:
            return self.js("return location.href;")
        except Exception:  # noqa: BLE001
            return None

    def ensure_popup(self):
        url = self.current_url()
        if url != self.popup_url:
            self.navigate(self.popup_url)
            wait_until(
                lambda: self.js(
                    "return typeof browser !== 'undefined' && !!browser.runtime && document.readyState !== 'loading';"
                ),
                timeout=6.0,
                label="popup runtime",
            )

    SEND_MSG_JS = """
const cb = arguments[arguments.length - 1];
const msg = arguments[0];
if (typeof browser === 'undefined' || !browser.runtime) {
  cb({ok: false, error: {code: 'no_runtime', message: 'browser runtime unavailable'}});
  return;
}
Promise.resolve(browser.runtime.sendMessage(msg)).then(
  (r) => cb(r),
  (e) => cb({ok: false, error: {code: 'exception', message: String(e)}})
);
"""

    def msg(self, msg_obj):
        self.ensure_popup()
        return self.aexec(self.SEND_MSG_JS, [msg_obj])

    def wait_ready(self, ready, timeout=10.0):
        def probe():
            resp = self.msg({"type": "getState"})
            if not isinstance(resp, dict) or resp.get("ok") is not True:
                return None
            data = resp.get("data") or {}
            if data.get("ready") is ready:
                if ready:
                    return data
                if data.get("error"):
                    return data
            return None

        return wait_until(probe, timeout=timeout, label=f"state ready={ready}")

    def popup_ui(self, script, args=None):
        self.ensure_popup()
        return self.aexec(script, args or [])

    def stop(self):
        if self.sock is not None:
            try:
                self.sock.close()
            except Exception:  # noqa: BLE001
                pass
            self.sock = None
        if self.proc is not None:
            if self.proc.poll() is None:
                try:
                    os.killpg(self.proc.pid, signal.SIGTERM)
                except (ProcessLookupError, PermissionError):
                    pass
                try:
                    self.proc.wait(timeout=6.0)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(self.proc.pid, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        pass
                    try:
                        self.proc.wait(timeout=3.0)
                    except subprocess.TimeoutExpired:
                        pass
            self.proc = None
        if self.log_file is not None:
            try:
                self.log_file.close()
            except Exception:  # noqa: BLE001
                pass
            self.log_file = None

    def restart(self):
        old_port = self.marionette_port
        self.stop()
        # Ensure profile lock is released before relaunch.
        lock = self.profile / ".parentlock"
        if lock.exists():
            try:
                lock.unlink()
            except Exception:  # noqa: BLE001
                pass
        time.sleep(0.15)
        self._launch()
        return old_port != self.marionette_port


# -- envelope helpers -------------------------------------------------------

def assert_ok(resp, label):
    if not isinstance(resp, dict) or resp.get("ok") is not True:
        raise E2EFailure(f"{label}: expected ok envelope, got {resp!r}")
    return resp.get("data")


def assert_err(resp, label, code=None):
    if not isinstance(resp, dict) or resp.get("ok") is not False:
        raise E2EFailure(f"{label}: expected error envelope, got {resp!r}")
    err = resp.get("error")
    if not isinstance(err, dict) or not err.get("code"):
        raise E2EFailure(f"{label}: error envelope missing code: {resp!r}")
    if code is not None and err.get("code") != code:
        raise E2EFailure(f"{label}: expected error code {code!r}, got {err!r}")
    return err


def get_state(session):
    return assert_ok(session.msg({"type": "getState"}), "getState")


def update_config(session, patch, base_revision=None):
    msg = {"type": "updateConfig", "patch": patch}
    if base_revision is not None:
        msg["baseRevision"] = base_revision
    return session.msg(msg)


def set_override(session, domain, state):
    return assert_ok(
        session.msg({"type": "setDomainOverride", "domain": domain, "state": state}),
        f"setDomainOverride {domain}={state}",
    )


def clear_learned(session):
    return assert_ok(session.msg({"type": "clearLearned"}), "clearLearned")


def reset_stats(session):
    return assert_ok(session.msg({"type": "resetStats"}), "resetStats")


def reset_config(session, scope="settings"):
    return assert_ok(session.msg({"type": "resetConfig", "scope": scope}), "resetConfig")


def export_settings(session):
    return assert_ok(session.msg({"type": "exportSettings"}), "exportSettings")


def import_settings(session, backup=None, json_text=None, raw=None, **extra):
    msg = {"type": "importSettings"}
    if backup is not None:
        msg["backup"] = backup
    if json_text is not None:
        msg["json"] = json_text
    if raw is not None:
        msg.update(raw)
    if extra:
        msg.update(extra)
    return session.msg(msg)


def site_action(session, action, host=None):
    msg = {"type": "site", "action": action}
    if host is not None:
        msg["host"] = host
    return session.msg(msg)


def find_domain(state, domain):
    for d in state.get("domains") or []:
        if d.get("domain") == domain:
            return d
    return None


def domain_effective(state, domain):
    entry = find_domain(state, domain)
    if not entry:
        return None
    return entry.get("effectiveState")


def reset_state(session, server):
    server.reset()
    hosts = RESET_HOSTS
    domains = OVERRIDE_DOMAINS
    script = """
const cb = arguments[arguments.length - 1];
const hosts = arguments[0];
const domains = arguments[1];
(async () => {
  const out = [];
  try {
    for (const d of domains) {
      try {
        await browser.runtime.sendMessage({type: 'setDomainOverride', domain: d, state: 'auto'});
      } catch (e) {}
    }
    for (const m of [
      {type: 'clearLearned'},
      {type: 'resetConfig', scope: 'settings'},
      {type: 'resetStats'},
    ]) {
      try { out.push(await browser.runtime.sendMessage(m)); } catch (e) { out.push({err: String(e)}); }
    }
    try {
      await browser.browsingData.remove(
        {hostnames: hosts},
        {cookies: true, localStorage: true, indexedDB: true}
      );
    } catch (e) { out.push({bdErr: String(e)}); }
    try {
      await browser.browsingData.remove({since: 0}, {cache: true});
    } catch (e) {}
    cb({ok: true, out});
  } catch (e) {
    cb({ok: false, error: String(e)});
  }
})();
"""
    session.ensure_popup()
    res = session.aexec(script, [hosts, domains])
    check(isinstance(res, dict) and res.get("ok"), f"reset_state failed: {res!r}")


def img_page_url(server, origin_host, target_url, rp=None):
    base = server.base(origin_host) + "/page?img=" + urllib.parse.quote(target_url, safe="")
    if rp:
        base += "&rp=" + urllib.parse.quote(rp, safe="")
    return base


def load_page(session, server, url, request_path=None, timeout=4.0):
    server.reset()
    ok = session.navigate(url)
    if request_path:
        server.wait_request(path_equals=request_path, timeout=timeout)
    return ok


def navigate_fresh(session, url):
    """Navigate from a non-http page when leaving a localDomains public host.

    localDomains maps *.test/www.google.com to 127.0.0.1, so a public-ish
    initiator would trip the DNS-rebinding guard on the next navigation. Real
    address-bar navigations start with an empty initiator; reset via about:blank
    to mirror that.
    """
    cur = session.current_url() or ""
    if cur.startswith(("http://", "https://")):
        session.navigate("about:blank")
    return session.navigate(url)


# -- test registry ----------------------------------------------------------

TESTS = []


def test_case(name):
    def deco(fn):
        TESTS.append((name, fn))
        return fn

    return deco


@test_case("url-cleaning")
def test_url_cleaning(ctx):
    session, server = ctx.session, ctx.server
    reset_state(session, server)
    port = server.port

    # utm/fbclid stripped on main-frame GET.
    server.reset()
    navigate_fresh(session, f"http://public.test:{port}/page?utm_source=news&fbclid=abc&keep=1")
    req = server.wait_request(path_equals="/page")
    sp = urllib.parse.urlsplit(req["path"])
    qs = urllib.parse.parse_qs(sp.query)
    check("utm_source" not in qs and "fbclid" not in qs, f"tracking params were not stripped: {req['path']}")
    check(qs.get("keep") == ["1"], f"keep param lost: {req['path']}")
    final = session.current_url()
    check("utm_source" not in final and "fbclid" not in final, f"final URL not cleaned: {final}")

    # url_strip_params off preserves tracking params.
    assert_ok(update_config(session, {"url_strip_params": False}), "disable url_strip_params")
    server.reset()
    navigate_fresh(session, f"http://public.test:{port}/page?utm_source=keep&keep=1")
    req = server.wait_request(path_equals="/page")
    check("utm_source=keep" in req["path"], f"url_strip_params=false still stripped: {req['path']}")
    assert_ok(update_config(session, {"url_strip_params": True}), "restore url_strip_params")

    # OAuth / SSO / payment / signed URL flows preserved.
    for path_and_query in [
        "/oauth/callback?utm_source=keep&code=abc",
        "/sso/login?utm_source=keep&keep=1",
        "/checkout?utm_source=keep&keep=1",
        "/payment?utm_source=keep&keep=1",
        "/download?X-Amz-Signature=deadbeef&utm_source=keep",
    ]:
        server.reset()
        navigate_fresh(session, f"http://public.test:{port}{path_and_query}")
        req = server.wait_request(path_equals=path_and_query.split("?")[0])
        check("utm_source=keep" in req["path"], f"protected flow cleaned: {path_and_query} -> {req['path']}")

    # google.com/url redirector unwrapped (safe public target -> cleaned target).
    target = f"http://public.test:{port}/unwrapped?utm_source=x&keep=1"
    google_url = f"http://www.google.com:{port}/url?q=" + urllib.parse.quote(target, safe="")
    server.reset()
    ok = navigate_fresh(session, google_url)
    check(ok, f"redirector navigation failed: {session.last_nav_error}")
    req = server.wait_request(path_equals="/unwrapped")
    check("utm_source" not in req["path"], f"unwrapped target not cleaned: {req['path']}")
    check("keep=1" in req["path"], f"unwrapped target lost keep: {req['path']}")
    check("public.test" in (session.current_url() or ""), f"did not unwrap to public.test: {session.current_url()}")

    # url_unwrap_redirects off: redirector stays (and localDomains serves /url fallback).
    assert_ok(update_config(session, {"url_unwrap_redirects": False}), "disable unwrap")
    server.reset()
    navigate_fresh(session, google_url)
    server.wait_request(path_equals="/url")
    time.sleep(0.25)
    check(server.count_requests(lambda r: urllib.parse.urlsplit(r["path"]).path == "/unwrapped") == 0,
          "unwrap_redirects=false still redirected")
    check("www.google.com" in (session.current_url() or ""), f"should stay on redirector: {session.current_url()}")
    assert_ok(update_config(session, {"url_unwrap_redirects": True}), "restore unwrap")

    # POST main-frame with tracking params untouched.
    server.reset()
    action = f"http://127.0.0.1:{port}/post?utm_source=keep&keep=1"
    navigate_fresh(session, f"http://127.0.0.1:{port}/formpost?action=" + urllib.parse.quote(action, safe=""))
    req = server.wait_request(path_equals="/post", method="POST")
    check("utm_source=keep" in req["path"] and "keep=1" in req["path"], f"POST URL was cleaned: {req['path']}")

    # url_cleaner_enabled off preserves tracking params; enabled off also skips GPC.
    assert_ok(update_config(session, {"url_cleaner_enabled": False}), "disable url_cleaner_enabled")
    server.reset()
    navigate_fresh(session, f"http://public.test:{port}/page?utm_source=keep&keep=1")
    req = server.wait_request(path_equals="/page")
    check("utm_source=keep" in req["path"], "url_cleaner_enabled=false still cleaned URL")
    assert_ok(update_config(session, {"url_cleaner_enabled": True}), "restore url_cleaner_enabled")

    assert_ok(update_config(session, {"enabled": False}), "disable enabled")
    server.reset()
    navigate_fresh(session, f"http://public.test:{port}/page?utm_source=keep&keep=1")
    req = server.wait_request(path_equals="/page")
    check("utm_source=keep" in req["path"], "enabled=false still cleaned URL")
    check("sec-gpc" not in req["headers"], "enabled=false still injected Sec-GPC")
    assert_ok(update_config(session, {"enabled": True}), "restore enabled")


@test_case("headers-gpc-referer-allowlist")
def test_headers_gpc_referer_allowlist(ctx):
    session, server = ctx.session, ctx.server
    reset_state(session, server)
    port = server.port

    # Sec-GPC on.
    server.reset()
    session.navigate(f"http://127.0.0.1:{port}/page")
    req = server.wait_request(path_equals="/page")
    check(req["headers"].get("sec-gpc") == "1", f"missing Sec-GPC header: {req['headers']}")

    # Sec-GPC off.
    assert_ok(update_config(session, {"gpc_enabled": False}), "disable gpc")
    server.reset()
    session.navigate(f"http://127.0.0.1:{port}/page")
    req = server.wait_request(path_equals="/page")
    check("sec-gpc" not in req["headers"], "gpc_enabled=false still sends Sec-GPC")
    assert_ok(update_config(session, {"gpc_enabled": True}), "restore gpc")

    # Referer trimmed to origin cross-origin.
    target = f"http://127.0.0.2:{port}/ref-target"
    page = img_page_url(server, "127.0.0.1", target, rp="unsafe-url")
    server.reset()
    session.navigate(page)
    req = server.wait_request(path_equals="/ref-target")
    ref = req["headers"].get("referer", "")
    check(ref == f"http://127.0.0.1:{port}/", f"cross-origin referer not trimmed to origin: {ref!r}")

    # Referer trim off preserves full URL.
    assert_ok(update_config(session, {"referer_trim_enabled": False}), "disable referer trim")
    server.reset()
    session.navigate(page)
    req = server.wait_request(path_equals="/ref-target")
    ref = req["headers"].get("referer", "")
    check("/page" in ref and "img=" in ref, f"referer trim off did not preserve full URL: {ref!r}")
    assert_ok(update_config(session, {"referer_trim_enabled": True}), "restore referer trim")

    # Main-frame target allowlist pause skips GPC and URL cleaning.
    assert_ok(update_config(session, {"allowlist_hosts": ["localhost"]}), "allowlist localhost")
    server.reset()
    session.navigate(f"http://localhost:{port}/page?utm_source=keep&keep=1")
    req = server.wait_request(path_equals="/page")
    check("sec-gpc" not in req["headers"], "allowlisted main-frame still got Sec-GPC")
    check("utm_source=keep" in req["path"], "allowlisted main-frame URL was cleaned")

    # Subresource on allowlisted origin skips GPC too.
    server.reset()
    session.navigate(img_page_url(server, "localhost", f"http://127.0.0.2:{port}/allowed-sub"))
    req = server.wait_request(path_equals="/allowed-sub")
    check("sec-gpc" not in req["headers"], "subresource from allowlisted origin still got Sec-GPC")
    assert_ok(update_config(session, {"allowlist_hosts": []}), "clear allowlist")

    # pause/resume incl. subdomain ancestor removal.
    assert_ok(site_action(session, "pause", "example.org"), "pause example.org")
    assert_ok(site_action(session, "pause", "sub.example.org"), "pause sub.example.org")
    cfg = get_state(session)["config"]
    check("example.org" in cfg["allowlist_hosts"] and "sub.example.org" in cfg["allowlist_hosts"],
          f"pause lists incorrect: {cfg['allowlist_hosts']}")
    assert_ok(site_action(session, "resume", "sub.example.org"), "resume sub.example.org")
    cfg = get_state(session)["config"]
    check("example.org" not in cfg["allowlist_hosts"] and "sub.example.org" not in cfg["allowlist_hosts"],
          f"resume did not remove ancestor/exact entries: {cfg['allowlist_hosts']}")

    # domain override state reflected in getState and back to auto.
    set_override(session, "localhost", "cookieblock")
    st = get_state(session)
    entry = find_domain(st, "localhost")
    check(entry is not None, "localhost override missing from domains")
    check(entry.get("state") == "cookieblock", f"override state not reflected: {entry}")
    check(entry.get("effectiveState") == "cookieblock", f"effectiveState not reflected: {entry}")
    set_override(session, "localhost", "auto")
    st = get_state(session)
    entry = find_domain(st, "localhost")
    check(entry is None or entry.get("state") == "auto", f"auto override not reflected: {entry}")


@test_case("cookieblock-headers")
def test_cookieblock_headers(ctx):
    session, server = ctx.session, ctx.server
    reset_state(session, server)
    port = server.port

    # Seed cookie on localhost while first-party.
    session.navigate(f"http://localhost:{port}/setcookie?name=seed&value={COOKIE_ID}")
    server.wait_request(path_equals="/setcookie")
    set_override(session, "localhost", "cookieblock")

    # Cross-origin image request from 127.0.0.1 to localhost with Set-Cookie.
    tracker = f"http://localhost:{port}/tracker?setcookie=1"
    server.reset()
    session.navigate(img_page_url(server, "127.0.0.1", tracker))
    req = server.wait_request(path_equals="/tracker")
    time.sleep(0.15)
    cookie_hdr = req["headers"].get("cookie", "")
    check(COOKIE_ID not in cookie_hdr, f"Cookie header was not stripped for cookieblocked domain: {cookie_hdr!r}")

    # Set-Cookie was stripped: uid cookie must not appear on localhost.
    server.reset()
    session.navigate(f"http://localhost:{port}/check-cookie")
    rep = server.wait_report("cookie", timeout=4.0)
    check("uid=" not in rep["data"], f"Set-Cookie was not stripped: {rep['data']!r}")

    st = get_state(session)
    stats = st["stats"]
    check(stats.get("cookieblocked", 0) >= 1, f"stats.cookieblocked not incremented for Set-Cookie strip: {stats}")

    # cookie_protection_enabled off: Cookie/Set-Cookie not stripped.
    assert_ok(update_config(session, {"cookie_protection_enabled": False}), "disable cookie protection")
    server.reset()
    session.navigate(img_page_url(server, "127.0.0.1", tracker))
    req = server.wait_request(path_equals="/tracker")
    cookie_hdr = req["headers"].get("cookie", "")
    check(COOKIE_ID in cookie_hdr, f"Cookie header still stripped when cookie_protection off: {cookie_hdr!r}")
    server.reset()
    session.navigate(f"http://localhost:{port}/check-cookie")
    rep = server.wait_report("cookie", timeout=4.0)
    check("uid=" in rep["data"], f"Set-Cookie still stripped when cookie_protection off: {rep['data']!r}")
    assert_ok(update_config(session, {"cookie_protection_enabled": True}), "restore cookie protection")
    set_override(session, "localhost", "auto")


def learn_tracker(session, server, origins, tracker_host, tracker_path="/tracker"):
    for origin in origins:
        server.reset()
        url = img_page_url(server, origin, f"http://{tracker_host}:{server.port}{tracker_path}")
        session.navigate(url)
        server.wait_request(path_equals="/tracker", timeout=4.0)
        # Allow response header handlers (Set-Cookie/ETag) to run after the request.
        time.sleep(0.15)


@test_case("tracker-learning-toggles")
def test_tracker_learning(ctx):
    session, server = ctx.session, ctx.server
    reset_state(session, server)
    port = server.port

    # threshold 3 default: cookie signal promotion after 3 distinct first parties.
    ck_tracker = "127.0.0.9"
    session.navigate(f"http://{ck_tracker}:{port}/setcookie?name=uid&value={COOKIE_ID}")
    server.wait_request(path_equals="/setcookie")
    learn_tracker(session, server, ["127.0.0.1", "127.0.0.2"], ck_tracker)
    st = get_state(session)
    entry = find_domain(st, ck_tracker)
    check(entry is None or entry.get("effectiveState") == "allow",
          f"promoted before threshold reached: {entry}")
    learn_tracker(session, server, ["127.0.0.3"], ck_tracker)
    st = get_state(session)
    entry = find_domain(st, ck_tracker)
    check(entry is not None, "tracker domain not recorded after learning")
    check(entry.get("effectiveState") == "cookieblock", f"cookie tracker not promoted: {entry}")
    check(entry.get("seenSites", 0) >= 3, f"seenSites incorrect: {entry}")
    check((entry.get("signals") or {}).get("cookie_entropy") is True, f"cookie signal missing: {entry}")

    # threshold number observable: threshold 2 promotes after 2 first parties.
    assert_ok(update_config(session, {"tracking_threshold": 2}), "set threshold 2")
    clear_learned(session)
    t2 = "127.0.0.11"
    learn_tracker(session, server, ["127.0.0.1"], t2, f"/tracker?tid={HIGH_ENTROPY_ID}")
    st = get_state(session)
    e2 = find_domain(st, t2)
    check(e2 is None or e2.get("effectiveState") == "allow", f"threshold=2 promoted after 1 site: {e2}")
    learn_tracker(session, server, ["127.0.0.2"], t2, f"/tracker?tid={HIGH_ENTROPY_ID}")
    st = get_state(session)
    e2 = find_domain(st, t2)
    check(e2 is not None and e2.get("effectiveState") == "cookieblock",
          f"threshold=2 did not promote after 2 sites: {e2}")
    assert_ok(update_config(session, {"tracking_threshold": 3}), "restore threshold 3")

    # query ID toggle on/off.
    clear_learned(session)
    q_on = "127.0.0.12"
    learn_tracker(session, server, ["127.0.0.1", "127.0.0.2", "127.0.0.3"], q_on,
                  f"/tracker?tid={HIGH_ENTROPY_ID}")
    entry = find_domain(get_state(session), q_on)
    check(entry is not None and entry.get("effectiveState") == "cookieblock",
          f"query-id tracker not promoted: {entry}")
    check((entry.get("signals") or {}).get("query_id_entropy") is True, f"query signal missing: {entry}")

    assert_ok(update_config(session, {"heuristic_learn_query_ids": False}), "disable query learning")
    clear_learned(session)
    q_off = "127.0.0.13"
    learn_tracker(session, server, ["127.0.0.1", "127.0.0.2", "127.0.0.3"], q_off,
                  f"/tracker?tid={HIGH_ENTROPY_ID}")
    entry = find_domain(get_state(session), q_off)
    check(entry is None or entry.get("effectiveState") == "allow",
          f"query learning off still promoted: {entry}")
    assert_ok(update_config(session, {"heuristic_learn_query_ids": True}), "restore query learning")

    # ETag toggle on/off.
    clear_learned(session)
    etag_on = "127.0.0.14"
    learn_tracker(session, server, ["127.0.0.1", "127.0.0.2", "127.0.0.3"], etag_on, "/tracker?etag=1")
    entry = find_domain(get_state(session), etag_on)
    check(entry is not None and entry.get("effectiveState") == "cookieblock",
          f"etag tracker not promoted: {entry}")
    check((entry.get("signals") or {}).get("etag_reid") is True, f"etag signal missing: {entry}")

    assert_ok(update_config(session, {"heuristic_learn_etags": False}), "disable etag learning")
    clear_learned(session)
    etag_off = "127.0.0.15"
    learn_tracker(session, server, ["127.0.0.1", "127.0.0.2", "127.0.0.3"], etag_off, "/tracker?etag=1")
    entry = find_domain(get_state(session), etag_off)
    check(entry is None or entry.get("effectiveState") == "allow",
          f"etag learning off still promoted: {entry}")
    assert_ok(update_config(session, {"heuristic_learn_etags": True}), "restore etag learning")

    # Cookie learning toggle off blocks both Cookie and Set-Cookie signals.
    assert_ok(update_config(session, {"heuristic_learn_cookies": False}), "disable cookie learning")
    clear_learned(session)
    ck_off = "127.0.0.18"
    session.navigate(f"http://{ck_off}:{port}/setcookie?name=uid&value={COOKIE_ID}")
    server.wait_request(path_equals="/setcookie")
    learn_tracker(session, server, ["127.0.0.1", "127.0.0.2", "127.0.0.3"], ck_off,
                  "/tracker?setcookie=1")
    entry = find_domain(get_state(session), ck_off)
    check(entry is None or entry.get("effectiveState") == "allow",
          f"cookie learning off still promoted: {entry}")
    assert_ok(update_config(session, {"heuristic_learn_cookies": True}), "restore cookie learning")

    # heuristic_enabled off gates all learning.
    assert_ok(update_config(session, {"heuristic_enabled": False}), "disable heuristic")
    clear_learned(session)
    h_off = "127.0.0.16"
    learn_tracker(session, server, ["127.0.0.1", "127.0.0.2", "127.0.0.3"], h_off,
                  f"/tracker?tid={HIGH_ENTROPY_ID}")
    entry = find_domain(get_state(session), h_off)
    check(entry is None or entry.get("effectiveState") == "allow",
          f"heuristic_enabled=false still promoted: {entry}")
    assert_ok(update_config(session, {"heuristic_enabled": True}), "restore heuristic")

    # strict_block_learned promotes to Block and blocks subsequent subresources.
    assert_ok(update_config(session, {"strict_block_learned": True, "tracking_threshold": 2}),
              "enable strict block")
    clear_learned(session)
    strict_t = "127.0.0.17"
    learn_tracker(session, server, ["127.0.0.1", "127.0.0.2"], strict_t,
                  f"/tracker?tid={HIGH_ENTROPY_ID}")
    entry = find_domain(get_state(session), strict_t)
    check(entry is not None and entry.get("effectiveState") == "block",
          f"strict_block_learned did not promote to block: {entry}")
    server.reset()
    session.navigate(img_page_url(server, "127.0.0.3", f"http://{strict_t}:{port}/tracker"))
    server.wait_request(path_equals="/page")
    time.sleep(0.5)
    check(server.count_requests(lambda r: urllib.parse.urlsplit(r["path"]).path == "/tracker") == 0,
          "learned Block tracker request was not cancelled")
    assert_ok(update_config(session, {"strict_block_learned": False, "tracking_threshold": 3}),
              "restore strict block")


@test_case("persistence-clear-learned")
def test_persistence_and_clear_learned(ctx):
    session, server = ctx.session, ctx.server
    reset_state(session, server)
    port = server.port

    assert_ok(update_config(session, {
        "gpc_enabled": False,
        "tracking_threshold": 4,
        "allowlist_hosts": ["paused.example"],
        "burn_on_close_hosts": ["burn.example"],
    }), "set persisted config")
    set_override(session, "127.0.0.30", "block")

    tracker = "127.0.0.21"
    for origin in ["127.0.0.1", "127.0.0.2", "127.0.0.3", "127.0.0.4"]:
        learn_tracker(session, server, [origin], tracker, f"/tracker?tid={HIGH_ENTROPY_ID}")
    st = get_state(session)
    entry = find_domain(st, tracker)
    check(entry is not None and entry.get("effectiveState") == "cookieblock",
          f"tracker not learned before restart: {entry}")
    check(entry.get("seenSites", 0) >= 4, f"expected 4 first parties for threshold 4: {entry}")

    # Restart same profile: config, override, learned tracker persist.
    session.restart()
    st = get_state(session)
    check(st.get("ready") is True, "not ready after restart")
    cfg = st["config"]
    check(cfg.get("gpc_enabled") is False, f"gpc_enabled not persisted: {cfg}")
    check(cfg.get("tracking_threshold") == 4, f"threshold not persisted: {cfg}")
    check(cfg.get("allowlist_hosts") == ["paused.example"], f"allowlist not persisted: {cfg}")
    check(cfg.get("burn_on_close_hosts") == ["burn.example"], f"burn list not persisted: {cfg}")
    entry = find_domain(st, tracker)
    check(entry is not None and entry.get("effectiveState") == "cookieblock",
          f"learned tracker not persisted across restart: {entry}")
    override = find_domain(st, "127.0.0.30")
    check(override is not None and override.get("state") == "block"
          and override.get("effectiveState") == "block",
          f"manual override not persisted: {override}")

    # clearLearned clears learned snapshot but preserves manual override/config/stats.
    stats_before = get_state(session)["stats"]
    res = clear_learned(session)
    check("stats" in res or "revision" in res, f"clearLearned response missing fields: {res}")
    st = get_state(session)
    entry = find_domain(st, tracker)
    check(entry is None or entry.get("effectiveState") == "allow",
          f"learned tracker still active after clearLearned: {entry}")
    override = find_domain(st, "127.0.0.30")
    check(override is not None and override.get("state") == "block"
          and override.get("effectiveState") == "block",
          f"clearLearned did not preserve manual override: {override}")
    check(st["config"].get("tracking_threshold") == 4, "clearLearned changed config")
    check(st["stats"].get("blocked") == stats_before.get("blocked"), "clearLearned reset stats")

    # Stored snapshot should not contain learned tracker record anymore.
    stored = session.popup_ui("""
const cb = arguments[arguments.length - 1];
browser.storage.local.get(null).then((v) => cb(v)).catch((e) => cb({error: String(e)}));
""")
    snap = stored.get("heuristicSnapshot") if isinstance(stored, dict) else None
    if isinstance(snap, dict) and isinstance(snap.get("domains"), dict):
        check(tracker not in snap["domains"] or snap["domains"][tracker].get("learned_state") == "allow",
              f"clearLearned left learned tracker in snapshot: {snap['domains'].get(tracker)}")
        check("127.0.0.30" in snap["domains"],
              f"clearLearned dropped override from stored snapshot: {list(snap['domains'])}")


def seed_snapshot_and_restart(session, snapshot_value):
    session.ensure_popup()
    res = session.aexec("""
const cb = arguments[arguments.length - 1];
browser.storage.local.set({heuristicSnapshot: arguments[0]}).then(
  () => cb({ok: true}),
  (e) => cb({ok: false, error: String(e)})
);
""", [snapshot_value])
    check(isinstance(res, dict) and res.get("ok"), f"seeding snapshot failed: {res!r}")
    session.restart()


@test_case("corrupt-snapshot-recovery")
def test_corrupt_snapshot(ctx):
    session, server = ctx.session, ctx.server
    reset_state(session, server)
    port = server.port

    # Corrupt snapshot shape via popup storage then restart -> ready + fallback.
    seed_snapshot_and_restart(session, {"domains": {"bad host": {"first_parties": "nope", "learned_state": "bogus"}}})
    st = get_state(session)
    check(st.get("ready") is True, f"not ready after corrupt snapshot restart: {st}")
    check(st.get("error") in (None, ""), f"unexpected error after corrupt recovery: {st.get('error')}")
    server.reset()
    session.navigate(f"http://127.0.0.1:{port}/page?recovered=1")
    server.wait_request(path_equals="/page")
    check("recovered=1" in (session.current_url() or ""), "fail-open after corrupt snapshot failed")

    # Oversized snapshot (>500 domains) rejected/cleared and fallback works.
    big_domains = {}
    for i in range(620):
        big_domains[f"tracker{i}.example"] = {
            "first_parties": ["site.example"],
            "signals": {"cookie_entropy": True},
            "learned_state": "cookieblock",
            "user_override": None,
            "last_seen_ms": int(time.time() * 1000),
        }
    seed_snapshot_and_restart(session, {"domains": big_domains})
    st = get_state(session)
    check(st.get("ready") is True, f"not ready after oversized snapshot restart: {st}")
    check(len(st.get("domains") or []) <= 500, "oversized snapshot not bounded")
    server.reset()
    session.navigate(f"http://127.0.0.1:{port}/page?oversize-ok=1")
    server.wait_request(path_equals="/page")
    check("oversize-ok=1" in (session.current_url() or ""), "fallback after oversized snapshot failed")


@test_case("site-wipe-cache")
def test_site_wipe(ctx):
    session, server = ctx.session, ctx.server
    reset_state(session, server)
    port = server.port

    def open_tab(url):
        res = session.popup_ui("""
const cb = arguments[arguments.length - 1];
browser.tabs.create({url: arguments[0], active: false}).then(
  (t) => cb({id: t.id}), (e) => cb({error: String(e)}));
""", [url])
        check(isinstance(res, dict) and res.get("id") is not None, f"tab create failed: {res}")
        return res["id"]

    def close_tab(tab_id):
        session.popup_ui("""
const cb = arguments[arguments.length - 1];
browser.tabs.remove(arguments[0]).then(() => cb(true), () => cb(false));
""", [tab_id])

    def read_tab_js(tab_id, expr):
        return session.popup_ui("""
const cb = arguments[arguments.length - 1];
browser.tabs.executeScript(arguments[0], {code: arguments[1]}).then(
  (r) => cb(r && r[0] !== undefined ? r[0] : null),
  (e) => cb({error: String(e)})
);
""", [tab_id, expr])

    # Open store tabs on 127.0.0.1 and localhost (popup stays active tab).
    open_host = {}
    open_host["127"] = open_tab(f"http://127.0.0.1:{port}/store?open=127")
    server.wait_report("store", pred=lambda r: "open=127" in r["data"], timeout=6.0)
    open_host["localhost"] = open_tab(f"http://localhost:{port}/store?open=localhost")
    server.wait_report("store", pred=lambda r: "open=localhost" in r["data"], timeout=6.0)

    # Wipe 127.0.0.1 while its tab is open -> cookie + localStorage + IDB cleared.
    data = assert_ok(site_action(session, "wipe", "127.0.0.1"), "wipe 127.0.0.1")
    check(data.get("ok", True) is True, f"wipe response not ok: {data}")
    check(any(r.get("tabId") == open_host["127"] and r.get("ok") is True
              for r in data.get("results", [])),
          f"open 127 tab was not cleaned via executeScript: {data}")

    def open_tab_cleared():
        val = read_tab_js(open_host["127"],
                          "JSON.stringify({ls: localStorage.getItem('e2e_ls'), c: document.cookie})")
        if isinstance(val, str):
            try:
                parsed = json.loads(val)
            except Exception:  # noqa: BLE001
                return False
            return parsed.get("ls") is None and "e2e_c" not in (parsed.get("c") or "")
        return False

    wait_until(open_tab_cleared, timeout=5.0, label="open 127 tab localStorage/cookie cleared")

    # New page on 127.0.0.1 sees cookie/localStorage/IndexedDB cleared.
    def check_host(host, pred, timeout=5.0):
        last = None
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            server.reset()
            session.navigate(f"http://{host}:{port}/check")
            try:
                rep = server.wait_report("check", pred=lambda r: r["host"] == host, timeout=2.0)
                info = json.loads(rep["data"])
                last = info
                if pred(info):
                    return info
            except Exception as exc:  # noqa: BLE001
                last = str(exc)
            time.sleep(0.25)
        raise E2EFailure(f"check {host} did not satisfy predicate (last={last!r})")

    info = check_host(
        "127.0.0.1",
        lambda i: i.get("ls") is None
        and "e2e_c" not in (i.get("cookie") or "")
        and i.get("idb") in ("fresh", "none", "missing", "empty"),
    )
    check(info.get("ls") is None, f"localStorage not cleared: {info}")
    check("e2e_c" not in (info.get("cookie") or ""), f"cookie not cleared: {info}")
    check(info.get("idb") in ("fresh", "none", "missing", "empty"), f"IndexedDB not cleared: {info}")

    # Localhost data preserved (new page + open tab).
    info_localhost = check_host(
        "localhost",
        lambda i: i.get("ls") == "v1" and "e2e_c=v1" in (i.get("cookie") or "") and i.get("idb") == "v1",
        timeout=4.0,
    )
    check(info_localhost.get("ls") == "v1", f"localhost localStorage was cleared: {info_localhost}")
    check("e2e_c=v1" in (info_localhost.get("cookie") or ""), f"localhost cookie was cleared: {info_localhost}")
    check(info_localhost.get("idb") == "v1", f"localhost IndexedDB was cleared: {info_localhost}")

    # Sibling open tab unaffected.
    sibling_val = read_tab_js(open_host["localhost"],
                              "JSON.stringify({ls: localStorage.getItem('e2e_ls'), c: document.cookie})")
    check(isinstance(sibling_val, str), f"read sibling tab failed: {sibling_val!r}")
    sibling = json.loads(sibling_val)
    check(sibling.get("ls") == "v1" and "e2e_c=v1" in (sibling.get("c") or ""),
          f"localhost open tab was cleared: {sibling}")
    close_tab(open_host["127"])
    close_tab(open_host["localhost"])

    # Clear cache succeeds.
    cache_res = assert_ok(site_action(session, "clearCache"), "clearCache")
    check(cache_res.get("ok") is True, f"clearCache response: {cache_res}")

    # Burn-on-close: two matching 127 tabs + sibling localhost tab.
    reset_state(session, server)
    assert_ok(update_config(session, {"burn_on_close_hosts": ["127.0.0.1"]}), "set burn list")
    server.reset()
    a = open_tab(f"http://127.0.0.1:{port}/store?burn1=1")
    server.wait_report("store", pred=lambda r: "burn1=1" in r["data"], timeout=6.0)
    b = open_tab(f"http://127.0.0.1:{port}/store?burn2=1")
    server.wait_report("store", pred=lambda r: "burn2=1" in r["data"], timeout=6.0)
    c = open_tab(f"http://localhost:{port}/store?burn3=1")
    server.wait_report("store", pred=lambda r: "burn3=1" in r["data"], timeout=6.0)

    # Close first matching tab while second matching tab is open -> no wipe.
    close_tab(a)
    time.sleep(0.6)
    val_b = read_tab_js(b, "JSON.stringify({ls: localStorage.getItem('e2e_ls'), c: document.cookie})")
    check(isinstance(val_b, str), f"read tab b failed: {val_b!r}")
    parsed_b = json.loads(val_b)
    check(parsed_b.get("ls") == "v1" and "e2e_c=v1" in (parsed_b.get("c") or ""),
          f"burn wiped early while second matching tab open: {parsed_b}")

    # Close last matching tab -> cookies for 127.0.0.1 wiped; localhost preserved.
    close_tab(b)
    time.sleep(0.9)

    def burn_cookie_cleared():
        res_open = session.popup_ui("""
const cb = arguments[arguments.length - 1];
browser.tabs.create({url: arguments[0], active: false}).then(
  (t) => cb({id: t.id}), (e) => cb({error: String(e)}));
""", [f"http://127.0.0.1:{port}/check?burncheck=1"])
        if not isinstance(res_open, dict) or res_open.get("id") is None:
            return False
        try:
            rep = server.wait_report("check", pred=lambda r: "burncheck=1" in r["data"], timeout=2.5)
        except E2EFailure:
            close_tab(res_open["id"])
            return False
        close_tab(res_open["id"])
        info = json.loads(rep["data"])
        # browsingData clears cookies for hostnames; localStorage on IP origins is
        # not cleared by Firefox's browsingData hostnames filter after the last
        # tab is gone (platform limitation, documented).
        return "e2e_c" not in (info.get("cookie") or "")

    wait_until(burn_cookie_cleared, timeout=8.0, interval=0.3, label="burn-on-close cookie wipe")

    val_c = read_tab_js(c, "JSON.stringify({ls: localStorage.getItem('e2e_ls'), c: document.cookie})")
    check(isinstance(val_c, str), f"read sibling tab failed: {val_c!r}")
    parsed_c = json.loads(val_c)
    check(parsed_c.get("ls") == "v1" and "e2e_c=v1" in (parsed_c.get("c") or ""),
          f"burn-on-close wiped sibling host/localhost: {parsed_c}")

    close_tab(c)
    assert_ok(update_config(session, {"burn_on_close_hosts": []}), "clear burn list")


@test_case("lan-guard-domain-block")
def test_lan_guard_and_block(ctx):
    session, server = ctx.session, ctx.server
    reset_state(session, server)
    port = server.port

    # Direct address-bar navigation to loopback allowed.
    server.reset()
    session.navigate(f"http://127.0.0.1:{port}/page?direct=1")
    req = server.wait_request(path_equals="/page")
    check("direct=1" in req["path"], "direct loopback navigation not allowed")

    # Redirector gadget -> 127.0.0.1 must not reach local server.
    gadget = f"http://www.google.com:{port}/url?q=" + urllib.parse.quote(
        f"http://127.0.0.1:{port}/gadget-blocked", safe=""
    )
    server.reset()
    navigate_fresh(session, gadget)
    time.sleep(0.5)
    check(server.count_requests(lambda r: "/gadget-blocked" in r["path"]) == 0,
          "gadget redirect reached local server")
    check(server.count_requests(lambda r: urllib.parse.urlsplit(r["path"]).path == "/url") == 0,
          "unsafe redirector request was not cancelled before network")
    check("gadget-blocked" not in (session.current_url() or ""), f"navigated to private gadget target: {session.current_url()}")

    # Redirector gadget -> 169.254.169.254 blocked.
    meta = f"http://www.google.com:{port}/url?q=" + urllib.parse.quote(
        "http://169.254.169.254/latest/meta-data", safe=""
    )
    server.reset()
    navigate_fresh(session, meta)
    time.sleep(0.5)
    check(server.count_requests(lambda r: urllib.parse.urlsplit(r["path"]).path == "/url") == 0,
          "metadata redirector request not cancelled")
    check("169.254.169.254" not in (session.current_url() or ""),
          f"navigated to metadata IP: {session.current_url()}")

    # Public page -> literal private subresource blocked by LAN guard.
    page_private = img_page_url(server, "public.test", f"http://127.0.0.1:{port}/lan-secret")
    server.reset()
    navigate_fresh(session, page_private)
    server.wait_request(path_equals="/page")
    time.sleep(0.45)
    check(server.count_requests(lambda r: "/lan-secret" in r["path"]) == 0,
          "public page reached literal private subresource")

    # lan_block_private_ips off allows it.
    assert_ok(update_config(session, {"lan_block_private_ips": False}), "disable private ip guard")
    server.reset()
    navigate_fresh(session, page_private)
    server.wait_request(path_equals="/lan-secret")
    assert_ok(update_config(session, {"lan_block_private_ips": True}), "restore private ip guard")

    # lan_guard_enabled off allows it.
    assert_ok(update_config(session, {"lan_guard_enabled": False}), "disable lan guard")
    server.reset()
    navigate_fresh(session, page_private)
    server.wait_request(path_equals="/lan-secret")
    assert_ok(update_config(session, {"lan_guard_enabled": True}), "restore lan guard")

    # DNS rebinding guard: public.test -> rebind.test (localDomains resolves 127.0.0.1).
    page_rebind = img_page_url(server, "public.test", f"http://rebind.test:{port}/rebind-secret")
    server.reset()
    navigate_fresh(session, page_rebind)
    server.wait_request(path_equals="/page")
    time.sleep(0.6)
    check(server.count_requests(lambda r: "/rebind-secret" in r["path"]) == 0,
          "DNS rebinding target was allowed")

    assert_ok(update_config(session, {"lan_block_dns_rebinding": False}), "disable dns rebinding guard")
    server.reset()
    navigate_fresh(session, page_rebind)
    server.wait_request(path_equals="/rebind-secret")
    assert_ok(update_config(session, {"lan_block_dns_rebinding": True}), "restore dns rebinding guard")

    # Main-frame Block override cancels navigation.
    set_override(session, "127.0.0.3", "block")
    server.reset()
    session.navigate(f"http://127.0.0.3:{port}/domain-blocked")
    time.sleep(0.5)
    check(server.count_requests(lambda r: "/domain-blocked" in r["path"]) == 0,
          "main-frame Block override did not cancel navigation")
    st = get_state(session)
    entry = find_domain(st, "127.0.0.3")
    check(entry is not None and entry.get("effectiveState") == "block",
          f"block override not reflected: {entry}")
    set_override(session, "127.0.0.3", "auto")

    # URL-cleaner redirect bypass probes: userinfo/backslash confusion and
    # percent-encoded host digits must be rejected with unsafe_redirect before
    # any network request reaches the loopback fixture server.
    for label, target_q in [
        ("userinfo-backslash", f"http://127.0.0.1:{port}\\@example.com/"),
        ("percent-host", f"http://%31%32%37.0.0.1:{port}/pcthit"),
    ]:
        gadget_url = (
            f"http://www.google.com:{port}/url?q="
            + urllib.parse.quote(target_q, safe="")
        )
        server.reset()
        navigate_fresh(session, gadget_url)
        time.sleep(0.4)
        seen = [
            r["path"]
            for r in server.snapshot_requests()
            if not urllib.parse.urlsplit(r["path"]).path.startswith("/favicon")
        ]
        check(len(seen) == 0, f"{label} bypass reached local server: {seen}")
        cur = session.current_url() or ""
        check(
            "127.0.0.1" not in cur and "pcthit" not in cur and "example.com" not in cur,
            f"{label} navigated to bypass target: {cur}",
        )

    # Typed address-bar private navigation after loading a public page in the
    # SAME tab (no about:blank reset) must keep an empty initiator and succeed.
    server.reset()
    navigate_fresh(session, f"http://public.test:{port}/page?before_typed=1")
    req = server.wait_request(path_equals="/page")
    check("before_typed=1" in req["path"], "public page did not load before typed private nav")
    server.reset()
    ok = session.navigate(f"http://127.0.0.1:{port}/page?typed_private=1")
    check(ok, f"typed private navigation after public page failed: {session.last_nav_error}")
    req = server.wait_request(path_equals="/page")
    check("typed_private=1" in req["path"], f"typed private nav request wrong: {req['path']}")
    cur = session.current_url() or ""
    check(cur.startswith(f"http://127.0.0.1:{port}/page?typed_private=1"),
          f"typed private nav did not load loopback page: {cur}")


@test_case("wasm-failure-failopen")
def test_wasm_failure(ctx):
    session, server = ctx.session, ctx.server
    port = server.port
    tmp_root = ctx.tmp_root
    bad_xpi = tmp_root / "corrupt-shield.xpi"
    with zipfile.ZipFile(XPI_PATH, "r") as zin, zipfile.ZipFile(bad_xpi, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == "zen_shield.wasm":
                data = b"this is not a valid wasm module\n" * 8
            zout.writestr(item, data)

    bad_tmp = Path(tempfile.mkdtemp(prefix="e2e-wasm-", dir=str(tmp_root)))
    bad_session = None
    try:
        bad_session = BrowserSession(
            ctx.browser, bad_tmp, bad_tmp / "profile", server, bad_xpi, expect_ready=False
        )
        st = get_state(bad_session)
        check(st.get("ready") is False, f"WASM failure still reported ready: {st}")
        check(isinstance(st.get("error"), str) and len(st.get("error")) > 0,
              f"WASM failure did not report error: {st}")

        # Fail-open: pages still load.
        server.reset()
        bad_session.navigate(f"http://127.0.0.1:{port}/page?failopen=1")
        req = server.wait_request(path_equals="/page")
        check("failopen=1" in req["path"], "fail-open page navigation failed")
        body = bad_session.js("return document.body ? document.body.textContent : '';") or ""
        check("page ok" in body, f"fail-open page did not render: {body!r}")

        # Popup shows Protection unavailable + Retry, settings disabled.
        bad_session.ensure_popup()
        ui = wait_until(
            lambda: bad_session.popup_ui("""
const cb = arguments[arguments.length - 1];
const text = document.body ? document.body.innerText : '';
const retry = document.getElementById('retry-btn') ||
  document.querySelector('[data-fk="retry"], button[aria-label*="Retry" i]');
const toggle = document.querySelector('[data-config-key="gpc_enabled"]');
const g = globalThis.__zenShieldPopup;
const state = g && typeof g.getState === 'function' ? g.getState() : null;
cb({
  text,
  retryVisible: !!(retry && !retry.hidden && !retry.disabled && (retry.offsetParent !== null || retry.getClientRects().length > 0)),
  toggleDisabled: !!(toggle && toggle.disabled),
  ready: state ? state.ready : null
});
"""),
            timeout=6.0,
            label="popup unavailable state rendered",
        )
        check(re.search(r"Protection (is )?unavailable", ui["text"], re.I),
              f"popup missing Protection unavailable copy: {ui['text'][:300]!r}")
        check(ui["retryVisible"], f"popup Retry button not visible/enabled: {ui}")
        check(ui["toggleDisabled"], f"settings controls not disabled while !ready: {ui}")

        res = bad_session.popup_ui("""
const cb = arguments[arguments.length - 1];
const g = globalThis.__zenShieldPopup;
const p = g && typeof g.onRetry === 'function' ? g.onRetry() : Promise.resolve(browser.runtime.sendMessage({type: 'retry'}));
Promise.resolve(p).then((r) => cb({ok: true, res: r}), (e) => cb({ok: false, err: String(e)}));
""")
        check(isinstance(res, dict) and res.get("ok"), f"Retry action threw: {res!r}")
        st2 = get_state(bad_session)
        check(st2.get("ready") is False and st2.get("error"), f"Retry with corrupt wasm should still fail-open: {st2}")
    finally:
        if bad_session is not None:
            bad_session.stop()


@test_case("backup-import-reset")
def test_backup_import_reset(ctx):
    session, server = ctx.session, ctx.server
    reset_state(session, server)
    port = server.port

    # Change settings and export backup.
    patch = {
        "gpc_enabled": False,
        "tracking_threshold": 4,
        "dns_timeout_ms": 40,
        "allowlist_hosts": ["paused.example"],
        "burn_on_close_hosts": ["burn.example"],
    }
    assert_ok(update_config(session, patch), "apply backup source settings")
    exp = export_settings(session)
    backup = exp.get("backup")
    check(isinstance(backup, dict), f"exportSettings missing backup object: {exp}")
    check(backup.get("schema") == 1, f"backup schema mismatch: {backup}")
    check(backup["config"].get("gpc_enabled") is False, f"backup config wrong: {backup['config']}")
    check(backup["config"].get("allowlist_hosts") == ["paused.example"], f"backup lists wrong: {backup['config']}")
    check("domains" not in backup and "heuristicSnapshot" not in backup, f"backup leaked learner state: {backup.keys()}")
    check(isinstance(exp.get("json"), str) and json.loads(exp["json"]), "exportSettings missing json string")
    exported_json = exp["json"]
    exported_backup = backup

    # Mutate config, then import restores settings atomically.
    assert_ok(update_config(session, {
        "gpc_enabled": True, "tracking_threshold": 3,
        "allowlist_hosts": [], "burn_on_close_hosts": [],
    }), "mutate settings")
    rev_before = get_state(session).get("revision")
    imp = assert_ok(import_settings(session, json_text=exported_json), "importSettings valid json")
    check(imp.get("config", {}).get("gpc_enabled") is False, f"import did not restore config: {imp}")
    st = get_state(session)
    check(st["config"].get("tracking_threshold") == 4, f"import did not restore threshold: {st['config']}")
    check(st["config"].get("allowlist_hosts") == ["paused.example"], f"import did not restore allowlist: {st['config']}")
    if rev_before is not None:
        check(st.get("revision", 0) > rev_before, "import did not bump revision")

    # Import via backup object equals json; then invalid imports leave state unchanged.
    assert_ok(import_settings(session, backup=exported_backup), "importSettings backup object")
    st_before = get_state(session)
    config_before = json.dumps(st_before["config"], sort_keys=True)
    rev_before = st_before.get("revision")

    invalid_cases = [
        ("malformed json", {"json": "{not json"}),
        ("wrong schema", {"json": json.dumps({"schema": 2, "config": exported_backup["config"]})}),
        ("config not object", {"json": json.dumps({"schema": 1, "config": "bad"})}),
        ("bad types", {"json": json.dumps({
            "schema": 1,
            "config": {
                "schema": 3,
                "enabled": "yes",
                "tracking_threshold": "three",
                "allowlist_hosts": 123,
                "burn_on_close_hosts": {"x": 1},
            },
        })}),
    ]
    for label, payload in invalid_cases:
        resp = import_settings(session, **payload)
        assert_err(resp, f"invalid import ({label})", code="invalid_backup")
        st_now = get_state(session)
        check(json.dumps(st_now["config"], sort_keys=True) == config_before,
              f"invalid import ({label}) changed config")
        if rev_before is not None:
            check(st_now.get("revision") == rev_before, f"invalid import ({label}) changed revision")

    # Reset settings resets lists/config to defaults, keeps learned + stats.
    assert_ok(update_config(session, {
        "tracking_threshold": 2,
        "allowlist_hosts": ["paused.example"],
        "burn_on_close_hosts": ["burn.example"],
        "gpc_enabled": False,
    }), "config before learning")
    clear_learned(session)
    tracker = "127.0.0.22"
    learn_tracker(session, server, ["127.0.0.1", "127.0.0.2"], tracker, f"/tracker?tid={HIGH_ENTROPY_ID}")
    entry = find_domain(get_state(session), tracker)
    check(entry is not None and entry.get("effectiveState") == "cookieblock",
          f"tracker not learned before reset settings: {entry}")
    stats_before = get_state(session)["stats"]
    reset_config(session, "settings")
    st = get_state(session)
    cfg = st["config"]
    check(cfg.get("gpc_enabled") is True, f"resetConfig did not restore gpc: {cfg}")
    check(cfg.get("tracking_threshold") == 3, f"resetConfig did not restore threshold: {cfg}")
    check(cfg.get("allowlist_hosts") == [] and cfg.get("burn_on_close_hosts") == [],
          f"resetConfig did not reset lists: {cfg}")
    entry = find_domain(st, tracker)
    check(entry is not None and entry.get("effectiveState") == "cookieblock",
          f"resetConfig cleared learned tracker: {entry}")
    check(st["stats"].get("blocked") == stats_before.get("blocked"), "resetConfig reset stats")

    # Reset stats zeros counters (clear learned first so learnedTrackers is 0).
    clear_learned(session)
    reset_stats(session)
    st = get_state(session)
    stats = st["stats"]
    check(stats.get("blocked") == 0 and stats.get("cookieblocked") == 0 and stats.get("urlsCleaned") == 0,
          f"resetStats did not zero counters: {stats}")
    check(stats.get("learnedTrackers", 0) == 0, f"resetStats learnedTrackers not 0: {stats}")


@test_case("toggle-matrix")
def test_toggle_matrix(ctx):
    session, server = ctx.session, ctx.server
    reset_state(session, server)
    bool_keys = [
        "enabled",
        "url_cleaner_enabled",
        "url_strip_params",
        "url_unwrap_redirects",
        "heuristic_enabled",
        "heuristic_learn_cookies",
        "heuristic_learn_query_ids",
        "heuristic_learn_etags",
        "heuristic_learn_cname",
        "strict_block_learned",
        "cookie_protection_enabled",
        "lan_guard_enabled",
        "lan_block_private_ips",
        "lan_block_dns_rebinding",
        "lan_block_cname_cloaking",
        "gpc_enabled",
        "referer_trim_enabled",
    ]
    res = session.popup_ui("""
const cb = arguments[arguments.length - 1];
const boolKeys = arguments[0];
(async () => {
  const failures = [];
  try {
    for (const key of boolKeys) {
      const off = await browser.runtime.sendMessage({type: 'updateConfig', patch: {[key]: false}});
      if (!off || off.ok !== true || off.data.config[key] !== false) failures.push(key + ':off:' + JSON.stringify(off));
      const on = await browser.runtime.sendMessage({type: 'updateConfig', patch: {[key]: true}});
      if (!on || on.ok !== true || on.data.config[key] !== true) failures.push(key + ':on:' + JSON.stringify(on));
    }
    const numChecks = [
      ['tracking_threshold', 4, 4], ['tracking_threshold', 9, 5], ['tracking_threshold', 1, 2],
      ['dns_timeout_ms', 45, 45], ['dns_timeout_ms', 999, 250], ['dns_timeout_ms', 1, 10],
    ];
    for (const [key, value, expected] of numChecks) {
      const r = await browser.runtime.sendMessage({type: 'updateConfig', patch: {[key]: value}});
      if (!r || r.ok !== true || r.data.config[key] !== expected) failures.push(key + ':' + value + ':' + JSON.stringify(r));
    }
    // Restore defaults via resetConfig.
    await browser.runtime.sendMessage({type: 'resetConfig', scope: 'settings'});
    // Verify popup DOM exposes every control (settings tab).
    const controls = {};
    for (const key of boolKeys) {
      controls[key] = !!document.querySelector('[data-config-key="' + key + '"]');
    }
    controls.tracking_threshold = !!document.querySelector('[data-config-key="tracking_threshold"]');
    controls.dns_timeout_ms = !!document.querySelector('[data-config-key="dns_timeout_ms"]');
    cb({ok: true, failures, controls});
  } catch (e) {
    cb({ok: false, error: String(e), failures});
  }
})();
""", [bool_keys])
    check(isinstance(res, dict) and res.get("ok"), f"toggle matrix script failed: {res!r}")
    check(res.get("failures") == [], f"toggle config roundtrip failures: {res.get('failures')}")
    missing = [k for k, v in res["controls"].items() if not v]
    check(not missing, f"popup missing controls for keys: {missing}")
    # Behavioral observations for heuristic_learn_cname / lan_block_cname_cloaking / dns_timeout_ms
    # are covered via config roundtrip + popup control; numbers clamp verified above.


@test_case("popup-ui-backup-diagnostics")
def test_popup_ui(ctx):
    session, server = ctx.session, ctx.server
    reset_state(session, server)
    port = server.port

    # Seed a seen domain + config so diagnostics privacy has data to leak if buggy.
    assert_ok(update_config(session, {"allowlist_hosts": ["paused.example"]}), "seed allowlist")
    learn_tracker(session, server, ["127.0.0.1", "127.0.0.2", "127.0.0.3"], "127.0.0.23",
                  f"/tracker?tid={HIGH_ENTROPY_ID}")

    ui = session.popup_ui("""
const cb = arguments[arguments.length - 1];
const g = globalThis.__zenShieldPopup;
(async () => {
  try {
    const out = {};
    out.hasHooks = !!g;
    out.ids = {};
    for (const id of ['status-text','site-host','stat-blocked','stat-cookieblocked','stat-urls','stat-learned',
      'domain-list','domain-search','pause-btn','burn-toggle','tab-overview','tab-settings']) {
      out.ids[id] = !!document.getElementById(id);
    }
    const bodyStyle = getComputedStyle(document.body);
    out.maxHeight = bodyStyle.maxHeight;
    out.width = bodyStyle.width;
    const header = document.querySelector('header') || document.querySelector('.header');
    out.headerPosition = header ? getComputedStyle(header).position : null;
    const tabs = document.querySelector('[role="tablist"]');
    out.tabsPosition = tabs ? getComputedStyle(tabs).position : null;
    // Export settings via UI if button exists.
    const exportBtn = Array.from(document.querySelectorAll('button')).find((b) => /export settings/i.test(b.textContent || ''));
    out.hasExportBtn = !!exportBtn;
    if (exportBtn) {
      exportBtn.click();
      await new Promise((r) => setTimeout(r, 500));
      const ta = document.querySelector('textarea[data-fk*="backup" i], #backup-export, #export-output, textarea[name*="export" i], textarea');
      out.exportText = ta ? ta.value : '';
    }
    // Diagnostics privacy: use exposed helper if present, else click button.
    let diag = null;
    if (g && typeof g.buildDiagnostics === 'function') diag = g.buildDiagnostics(g.getState && g.getState());
    if (!diag && g && typeof g.buildDiagnosticsJson === 'function') diag = g.buildDiagnosticsJson(g.getState && g.getState());
    const diagBtn = Array.from(document.querySelectorAll('button')).find((b) => /copy diagnostics/i.test(b.textContent || ''));
    out.hasDiagBtn = !!diagBtn;
    if (!diag && diagBtn) {
      diagBtn.click();
      await new Promise((r) => setTimeout(r, 400));
      const outs = Array.from(document.querySelectorAll('textarea, pre, code')).map((n) => n.value || n.textContent || '');
      diag = outs.find((t) => t && t.trim().startsWith('{')) || outs.join('\\n');
    }
    out.diagnostics = typeof diag === 'string' ? diag : JSON.stringify(diag);
    // No polling timers in popup.
    out.hasHooksObj = !!(g && g.getState);
    cb({ok: true, out});
  } catch (e) { cb({ok: false, error: String(e), stack: e && e.stack}); }
})();
""")
    check(isinstance(ui, dict) and ui.get("ok"), f"popup UI script failed: {ui!r}")
    out = ui["out"]
    check(out["maxHeight"] and out["maxHeight"] != "none", f"popup body missing max-height: {out['maxHeight']}")
    try:
        px = float(str(out["maxHeight"]).replace("px", ""))
        check(px <= 600, f"popup max-height exceeds 600px: {out['maxHeight']}")
    except ValueError:
        pass
    check(out["headerPosition"] == "sticky", f"header not sticky: {out['headerPosition']}")
    check(out["tabsPosition"] == "sticky", f"tabs not sticky: {out['tabsPosition']}")
    check(out["hasExportBtn"], "popup missing Export settings button")
    check(out["exportText"], "Export settings did not fill backup textarea/output")
    try:
        exported = json.loads(out["exportText"])
        check(exported.get("schema") == 1, f"UI exported backup wrong schema: {exported}")
    except Exception as exc:  # noqa: BLE001
        raise E2EFailure(f"UI export output is not JSON: {out['exportText'][:200]!r} ({exc})")

    check(out["hasDiagBtn"], "popup missing Copy diagnostics button")
    diag_text = out.get("diagnostics") or ""
    check(diag_text.strip().startswith("{"), f"diagnostics output not JSON: {diag_text[:200]!r}")
    parsed_diag = json.loads(diag_text)
    check(isinstance(parsed_diag, dict), "diagnostics not an object")
    diag_lower = diag_text.lower()
    for leak in ["127.0.0.1", "127.0.0.23", "localhost", "paused.example", "http://", "https://", "/tracker"]:
        check(leak not in diag_lower, f"diagnostics leaked host/domain/url {leak!r}: {diag_text[:300]}")
    check(any(k in parsed_diag for k in ("stats", "diagnostics", "wasmReady", "engine")) or
          any(k in json.dumps(parsed_diag).lower() for k in ("stats", "wasm", "engine")),
          f"diagnostics missing counts/versions: {parsed_diag}")

    # Clear learned confirm flow in popup: copy text + Cancel + Confirm.
    reset_state(session, server)
    tracker = "127.0.0.24"
    learn_tracker(session, server, ["127.0.0.1", "127.0.0.2", "127.0.0.3"], tracker,
                  f"/tracker?tid={HIGH_ENTROPY_ID}")
    check(find_domain(get_state(session), tracker) is not None, "tracker not learned for clear UI test")
    set_override(session, "127.0.0.25", "block")

    opened = session.popup_ui("""
const cb = arguments[arguments.length - 1];
(async () => {
  try {
    const btn = document.getElementById('reset-learned-btn') ||
      Array.from(document.querySelectorAll('button')).find((b) => /reset learned|clear learned/i.test(b.textContent || ''));
    if (!btn) return cb({ok: false, error: 'no reset learned button'});
    btn.click();
    await new Promise((r) => setTimeout(r, 250));
    const box = document.getElementById('reset-learned-confirm');
    cb({
      ok: true,
      boxHidden: box ? box.hidden : null,
      text: document.body.innerText,
    });
  } catch (e) { cb({ok: false, error: String(e)}); }
})();
""")
    check(isinstance(opened, dict) and opened.get("ok"), f"clear learned UI failed: {opened!r}")
    check(opened.get("boxHidden") is False, f"confirm box did not open: {opened}")
    check("Clear learned trackers?" in opened.get("text", "")
          and re.search(r"manual domain rules are kept|Per-domain rules you set are kept", opened.get("text", ""), re.I),
          f"clear learned confirm copy missing: {opened.get('text', '')[:400]!r}")

    # Cancel keeps learned.
    session.popup_ui("""
const cb = arguments[arguments.length - 1];
(async () => {
  const el = document.getElementById('reset-learned-cancel-btn') ||
    Array.from(document.querySelectorAll('button')).find((b) => /^cancel$/i.test((b.textContent || '').trim()));
  if (el) el.click();
  await new Promise((r) => setTimeout(r, 200));
  cb(true);
})();
""")
    check(find_domain(get_state(session), tracker) is not None, "cancel cleared learned trackers")
    hidden_after_cancel = session.popup_ui("""
const cb = arguments[arguments.length - 1];
const box = document.getElementById('reset-learned-confirm');
cb({hidden: box ? box.hidden : null});
""")
    check(isinstance(hidden_after_cancel, dict) and hidden_after_cancel.get("hidden") is True,
          f"confirm box not closed after cancel: {hidden_after_cancel}")

    # Reopen confirm and confirm.
    session.popup_ui("""
const cb = arguments[arguments.length - 1];
(async () => {
  const btn = document.getElementById('reset-learned-btn') ||
    Array.from(document.querySelectorAll('button')).find((b) => /reset learned|clear learned/i.test(b.textContent || ''));
  if (btn) btn.click();
  await new Promise((r) => setTimeout(r, 250));
  const target = document.getElementById('reset-learned-confirm-btn');
  if (target) target.click();
  await new Promise((r) => setTimeout(r, 300));
  cb(true);
})();
""")
    wait_until(
        lambda: (lambda e: e is None or e.get("effectiveState") == "allow")(
            find_domain(get_state(session), tracker)
        ),
        timeout=6.0,
        label="UI confirm clears learned trackers",
    )
    st = get_state(session)
    entry = find_domain(st, tracker)
    check(entry is None or entry.get("effectiveState") == "allow",
          f"UI confirm did not clear learned: {entry}")
    override = find_domain(st, "127.0.0.25")
    check(override is not None and override.get("state") == "block",
          f"UI clear learned dropped manual override: {override}")


# -- runner -----------------------------------------------------------------

class Context:
    def __init__(self, browser, tmp_root, session, server):
        self.browser = browser
        self.tmp_root = tmp_root
        self.session = session
        self.server = server


def main(argv=None):
    ap = argparse.ArgumentParser(description="zen-shield real-browser E2E (Marionette)")
    ap.add_argument(
        "--browser",
        default="auto",
        help="zen-browser, firefox, auto (zen-browser then firefox), or a browser path",
    )
    ap.add_argument("--only", default="", help="Only run tests whose name contains this substring")
    ap.add_argument("--list", action="store_true", help="List test names and exit")
    ap.add_argument("--keep", action="store_true", help="Keep temp profile/log directory")
    ap.add_argument("--timeout", type=float, default=0.0, help="Optional overall timeout seconds (0 = none)")
    args = ap.parse_args(argv)

    selected = [(name, fn) for name, fn in TESTS if not args.only or args.only in name]
    if args.list:
        for name, _ in TESTS:
            print(name)
        return 0
    if not selected:
        print(f"FAIL: no tests matched --only {args.only!r}", file=sys.stderr)
        return 1

    if not XPI_PATH.is_file():
        print(f"FAIL: missing packaged XPI: {XPI_PATH}", file=sys.stderr)
        print("      Run ./scripts/package-shield.sh first.", file=sys.stderr)
        return 1

    browser = resolve_browser(args.browser)
    tmp_root = Path(tempfile.mkdtemp(prefix="zen-e2e-"))
    server = TestServer()
    session = None
    started = time.monotonic()
    results = []
    fatal = None

    def alarm_handler(signum, frame):  # noqa: ARG001
        raise TimeoutError(f"overall timeout {args.timeout:.0f}s exceeded")

    old_sigalrm = None
    if args.timeout and args.timeout > 0 and hasattr(signal, "SIGALRM"):
        old_sigalrm = signal.signal(signal.SIGALRM, alarm_handler)
        signal.alarm(max(1, int(args.timeout)))

    try:
        print("=== zen-shield E2E (Marionette) ===")
        print(f"browser: {browser}")
        print(f"http fixture server: 127.0.0.1:{server.port} (also localhost/public.test/127.0.0.x)")
        print(f"temp dir: {tmp_root}")
        print(f"tests: {', '.join(name for name, _ in selected)}")
        session = BrowserSession(browser, tmp_root, tmp_root / "profile", server, XPI_PATH)
        ctx = Context(browser, tmp_root, session, server)

        for name, fn in selected:
            t0 = time.monotonic()
            ok = False
            error = None
            try:
                fn(ctx)
                ok = True
                print(f"[PASS] {name} ({time.monotonic() - t0:.2f}s)")
            except Exception as exc:  # noqa: BLE001
                error = f"{type(exc).__name__}: {exc}"
                print(f"[FAIL] {name} ({time.monotonic() - t0:.2f}s): {error}", file=sys.stderr)
                if not isinstance(exc, E2EFailure):
                    traceback.print_exc()
            results.append({
                "name": name,
                "ok": ok,
                "duration_ms": round((time.monotonic() - t0) * 1000, 1),
                "error": error,
            })
            if not ok:
                # Keep going so all failures are reported; reset state best-effort.
                try:
                    reset_state(session, server)
                except Exception:  # noqa: BLE001
                    pass
    except Exception as exc:  # noqa: BLE001
        fatal = f"{type(exc).__name__}: {exc}"
        print(f"[FATAL] {fatal}", file=sys.stderr)
        if not isinstance(exc, (E2EFailure, TimeoutError)):
            traceback.print_exc()
        if session is not None:
            tail = session._log_tail(30)
            if tail:
                print("--- browser log tail ---", file=sys.stderr)
                print(tail, file=sys.stderr)
    finally:
        if args.timeout and args.timeout > 0 and hasattr(signal, "SIGALRM"):
            try:
                signal.alarm(0)
                if old_sigalrm is not None:
                    signal.signal(signal.SIGALRM, old_sigalrm)
            except Exception:  # noqa: BLE001
                pass
        if session is not None:
            session.stop()
        server.shutdown()
        passed = sum(1 for r in results if r["ok"])
        failed = sum(1 for r in results if not r["ok"])
        summary = {
            "browser": str(browser),
            "passed": passed,
            "failed": failed,
            "fatal": fatal,
            "duration_ms": round((time.monotonic() - started) * 1000, 1),
            "tests": results,
        }
        print("E2E_SUMMARY " + json.dumps(summary))
        if args.keep:
            print(f"kept temp dir: {tmp_root}")
        else:
            shutil.rmtree(tmp_root, ignore_errors=True)
    if fatal or any(not r["ok"] for r in results):
        if fatal and not results:
            return 1
        return 1
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
