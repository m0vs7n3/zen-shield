#!/usr/bin/env python3
"""Live apples-to-apples benchmark: Stock Zen 1.28b vs the configured profile
(zen-slim balanced preset + zen-slim extension + zen-shield + native privacy prefs).

Both arms use the same browser binary and identical scenario parameters; only the
prepared profile differs. The opt profile is prepared with an isolated HOME and a
temp --host-manifest-dir so running the benchmark never mutates the user's $HOME.
Results are local synthetic scenarios, not a general performance guarantee.

Scenarios (all run sequentially, never touching port 8080):
  1. idle    — 1 blank tab (60 s settle, 20 s CPU window)
  2. churn   — 10 tabs x (60 MiB transient JS/DOM garbage + 20 MiB retained), 35 s settle
  3. mixed   — 2 x 220 MiB heavy tabs + 8 x 15 MiB light tabs, 35 s settle
  4. privacy — local proxy lab (URL cleaner, redirect unwrap, LAN/WS port-scan guard,
               4-site high-entropy tracker chain), 18 s settle
"""

import argparse
import http.server
import json
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
import urllib.parse

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ZEN_SLIM = os.path.join(REPO_ROOT, "target/release/zen-slim")
SHIELD_XPI = os.path.join(REPO_ROOT, "extensions/zen-shield-ext/dist/zen-shield@neonbrowser.org.xpi")
SLIM_XPI = os.path.join(REPO_ROOT, "extensions/zen-slim-ext/dist/zen-slim@neonbrowser.org.xpi")

BASE_PREFS = """\
user_pref("browser.startup.homepage", "{homepage}");
user_pref("browser.startup.page", 1);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.startup.firstrunSkipsHomepage", true);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("trailhead.firstrun.didSeeAboutWelcome", true);
user_pref("zen.welcome-screen.seen", true);
user_pref("zen.welcome.seen", true);
user_pref("zen.workspaces.continue-where-left-off", false);
user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);
user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);
user_pref("browser.tabs.warnOnClose", false);
user_pref("browser.sessionstore.resume_from_crash", false);
"""

PNG_1X1 = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082"
)


def make_tab_handler(idx: int, label: str, retain_mb: int, churn_mb: int, hits: list, lock: threading.Lock):
    html = f"""<!doctype html>
<html><head><title>{label}</title></head>
<body style="font-family:sans-serif;background:#111;color:#eee;padding:20px">
<h1>{label}</h1><div id="dom"></div>
<script>
  window.__retained = [];
  for (let i = 0; i < {retain_mb}; i++) {{
    const b = new Uint8Array(1048576);
    for (let j = 0; j < b.length; j += 4096) b[j] = (i + j + {idx}) & 255;
    window.__retained.push(b);
  }}
  if ({churn_mb} > 0) {{
    let temp = [];
    for (let i = 0; i < {churn_mb}; i++) {{
      const s = new Uint8Array(1048576);
      for (let j = 0; j < s.length; j += 4096) s[j] = (i * 7 + j) & 255;
      temp.push(s);
    }}
    const frag = document.createDocumentFragment();
    for (let k = 0; k < 2500; k++) {{
      const d = document.createElement('div');
      d.textContent = 'churn ' + k + ' ' + temp.length;
      frag.appendChild(d);
    }}
    document.getElementById('dom').appendChild(frag);
    temp = null;
    setTimeout(() => {{ document.getElementById('dom').textContent = ''; }}, 700);
  }}
</script></body></html>""".encode()

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            with lock:
                hits.append(idx)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(html)

        def log_message(self, *args):
            pass

    return Handler


def find_tree_pids(root_pid: int, profile_dir: str):
    children = {}
    all_pids = []
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        pid = int(entry)
        all_pids.append(pid)
        try:
            with open(f"/proc/{pid}/status", "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if line.startswith("PPid:"):
                        children.setdefault(int(line.split()[1]), []).append(pid)
                        break
        except OSError:
            pass

    found = set()
    stack = [root_pid]
    while stack:
        cur = stack.pop()
        if cur in found or not os.path.exists(f"/proc/{cur}"):
            continue
        found.add(cur)
        for ch in children.get(cur, ()):
            stack.append(ch)
        try:
            for tid in os.listdir(f"/proc/{cur}/task"):
                try:
                    with open(f"/proc/{cur}/task/{tid}/children", "r") as cf:
                        for tok in cf.read().split():
                            stack.append(int(tok))
                except OSError:
                    pass
        except OSError:
            pass

    needle = profile_dir.encode()
    for pid in all_pids:
        if pid in found:
            continue
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as cf:
                if needle in cf.read():
                    found.add(pid)
        except OSError:
            pass
    return sorted(found)


def sample_cpu_jiffies(pids):
    total = 0
    for pid in pids:
        try:
            with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="ignore") as f:
                data = f.read()
            rp = data.rfind(")")
            fields = data[rp + 2:].split()
            total += int(fields[11]) + int(fields[12])
        except (OSError, IndexError, ValueError):
            pass
    return total


def read_mem(root_pid: int, profile_dir: str):
    pids = find_tree_pids(root_pid, profile_dir)
    pss = uss = rss = swap = procs = 0
    for pid in pids:
        try:
            pc = pd = 0
            with open(f"/proc/{pid}/smaps_rollup", "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if line.startswith("Pss:"):
                        pss += int(line.split()[1])
                    elif line.startswith("Rss:"):
                        rss += int(line.split()[1])
                    elif line.startswith("SwapPss:"):
                        swap += int(line.split()[1])
                    elif line.startswith("Private_Clean:"):
                        pc = int(line.split()[1])
                    elif line.startswith("Private_Dirty:"):
                        pd = int(line.split()[1])
            uss += pc + pd
            procs += 1
        except OSError:
            pass
    return {
        "pss_mib": pss / 1024.0,
        "uss_mib": uss / 1024.0,
        "rss_mib": rss / 1024.0,
        "swap_mib": swap / 1024.0,
        "total_mib": (pss + swap) / 1024.0,
        "procs": procs,
        "pids": pids,
    }


def stop_proc(proc):
    if proc is not None and proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=8)
        except Exception:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=3)
            except Exception:
                pass


def measure_instance(prof: str, settle_s: int, cpu_window_s: float = 4.0, slim_log: str = ""):
    env = os.environ.copy()
    if slim_log:
        env["ZEN_SLIM_HOST_LOG"] = slim_log
    proc = subprocess.Popen(
        ["zen-browser", "--new-instance", "--profile", prof, "--no-remote"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=env,
        start_new_session=True,
    )
    try:
        time.sleep(settle_s)
        m1 = read_mem(proc.pid, prof)
        hz = os.sysconf(os.sysconf_names["SC_CLK_TCK"])
        c1 = sample_cpu_jiffies(m1["pids"])
        t0 = time.monotonic()
        time.sleep(cpu_window_s)
        m2 = read_mem(proc.pid, prof)
        c2 = sample_cpu_jiffies(m2["pids"])
        dt = max(0.001, time.monotonic() - t0)
        cpu_pct = ((c2 - c1) / hz) / dt * 100.0
        m2["cpu_pct"] = max(0.0, cpu_pct)
        m2.pop("pids", None)
        return m2
    finally:
        stop_proc(proc)


def prepare_profile(mode: str, urls: list, extra_prefs: str = ""):
    prof = tempfile.mkdtemp(prefix=f"zen-bench-{mode}-")
    homepage = "|".join(urls)
    with open(os.path.join(prof, "user.js"), "w") as f:
        f.write(BASE_PREFS.format(homepage="about:blank" if mode == "opt" else homepage))
        f.write(extra_prefs)

    if mode == "opt":
        if not os.path.isfile(ZEN_SLIM):
            raise SystemExit(
                f"error: zen-slim release binary not found: {ZEN_SLIM}\n"
                "       Run: cargo build --release --bin zen-slim"
            )
        for label, path in (("zen-slim XPI", SLIM_XPI), ("zen-shield XPI", SHIELD_XPI)):
            if not os.path.isfile(path):
                raise SystemExit(
                    f"error: {label} not found: {path}\n"
                    "       Run ./scripts/package-ext.sh and ./scripts/package-shield.sh"
                )
        # Isolate HOME and redirect the host manifest dir into the temp profile so
        # zen-slim apply never writes ~/.local/libexec or ~/.mozilla/native-messaging-hosts.
        sandbox_home = os.path.join(prof, "home")
        host_manifest_dir = os.path.join(prof, "native-messaging-hosts")
        os.makedirs(sandbox_home, exist_ok=True)
        os.makedirs(host_manifest_dir, exist_ok=True)
        apply_env = os.environ.copy()
        apply_env["HOME"] = sandbox_home
        subprocess.run(
            [
                ZEN_SLIM, "apply", "--profile", prof, "--preset", "balanced",
                "--with-extension", "--xpi", SLIM_XPI,
                "--with-shield", "--shield-xpi", SHIELD_XPI,
                "--host-manifest-dir", host_manifest_dir,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            env=apply_env,
        )
        # Re-apply test-only overrides after managed block (e.g., https_only_mode for local HTTP servers)
        if extra_prefs:
            with open(os.path.join(prof, "user.js"), "a") as f:
                f.write(extra_prefs)
        # Warm launch to activate sideloaded extensions before timed measurement
        warm_env = os.environ.copy()
        warm_env["HOME"] = sandbox_home
        proc = subprocess.Popen(
            ["zen-browser", "--new-instance", "--profile", prof, "--no-remote"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=warm_env, start_new_session=True,
        )
        time.sleep(9)
        stop_proc(proc)
        with open(os.path.join(prof, "user.js"), "a") as f:
            f.write(f'user_pref("browser.startup.homepage", "{homepage}");\n')
    return prof


def run_mem_scenario(scenario: str, mode: str, base_port: int):
    servers, urls, hits = [], [], []
    lock = threading.Lock()
    cpu_window = 4.0
    if scenario == "idle":
        urls = ["about:blank"]
        settle = 60
        cpu_window = 20.0
    elif scenario == "churn":
        specs = [(f"Churn-{i+1}", 20, 60) for i in range(10)]
        for i, (lbl, ret, ch) in enumerate(specs):
            s = http.server.ThreadingHTTPServer(("127.0.0.1", base_port + i), make_tab_handler(i + 1, lbl, ret, ch, hits, lock))
            threading.Thread(target=s.serve_forever, daemon=True).start()
            servers.append(s)
            urls.append(f"http://127.0.0.1:{base_port + i}/tab{i+1}")
        settle = 35
    elif scenario == "mixed":
        specs = [(f"HEAVY-{i+1}", 220, 0) if i in (3, 7) else (f"Light-{i+1}", 15, 0) for i in range(10)]
        for i, (lbl, ret, ch) in enumerate(specs):
            s = http.server.ThreadingHTTPServer(("127.0.0.1", base_port + i), make_tab_handler(i + 1, lbl, ret, ch, hits, lock))
            threading.Thread(target=s.serve_forever, daemon=True).start()
            servers.append(s)
            urls.append(f"http://127.0.0.1:{base_port + i}/tab{i+1}")
        settle = 35
    else:
        raise ValueError(scenario)

    extra = 'user_pref("dom.security.https_only_mode", false);\n'
    prof = prepare_profile(mode, urls, extra)
    slim_log = os.path.join(prof, "slim.log") if mode == "opt" else ""
    try:
        res = measure_instance(prof, settle_s=settle, cpu_window_s=cpu_window, slim_log=slim_log)
        with lock:
            res["loaded_tabs"] = len(set(hits))
        if slim_log and os.path.exists(slim_log):
            lines = open(slim_log).read().splitlines()
            res["minimized"] = sum(1 for l in lines if " minimized " in l)
            disc = [l for l in lines if "discard=[" in l and "discard=[]" not in l]
            res["discard_events"] = len(disc)
        else:
            res["minimized"] = 0
            res["discard_events"] = 0
        return res
    finally:
        for s in servers:
            s.shutdown()
        shutil.rmtree(prof, ignore_errors=True)


def run_privacy_scenario(mode: str):
    p_local, p_sec, p_proxy = 18815, 18816, 18819
    events = {"dirty_clean": False, "redir_clean": False, "lan_hits": 0, "gpc_hits": 0, "s4_ref": None}
    lock = threading.Lock()

    class LocalH(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            with lock:
                if self.path == "/landing?keep=1":
                    events["dirty_clean"] = True
                if self.headers.get("Sec-GPC") == "1":
                    events["gpc_hits"] += 1
            b = b"<!doctype html><title>Landing</title><body>ok</body>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)

        def log_message(self, *args):
            pass

    class SecH(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            with lock:
                events["lan_hits"] += 1
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"ok")

        def log_message(self, *args):
            pass

    class ProxyH(http.server.BaseHTTPRequestHandler):
        def do_CONNECT(self):
            self.send_response(502)
            self.end_headers()

        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            host = (parsed.hostname or "").lower()
            path = parsed.path + (f"?{parsed.query}" if parsed.query else "")
            with lock:
                if self.headers.get("Sec-GPC") == "1":
                    events["gpc_hits"] += 1
                if host == "clean.test" and path == "/post?ok=1":
                    events["redir_clean"] = True
                if host == "tracker.evil.test" and "s=4" in path:
                    events["s4_ref"] = self.headers.get("Referer", "")

            def html(body):
                b = body.encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.send_header("Content-Length", str(len(b)))
                self.end_headers()
                self.wfile.write(b)

            if host == "attacker.test":
                html(f"""<!doctype html><title>Scan</title><body><script>
                  setTimeout(() => {{
                    fetch("http://127.0.0.1:{p_sec}/v4").catch(() => {{}});
                    try {{ new WebSocket("ws://127.0.0.1:{p_sec}/ws"); }} catch (_e) {{}}
                  }}, 800);
                </script></body>""")
                return
            if host in ("site1.test", "site2.test", "site3.test", "site4.test"):
                idx = int(host[4])
                nxt = f'setTimeout(() => location.href="http://site{idx+1}.test/", 1200);' if idx < 4 else ""
                html(f"""<!doctype html><title>{host}</title><body><script>
                  const im = new Image(); im.referrerPolicy="unsafe-url";
                  im.src="http://tracker.evil.test/p.png?s={idx}&tid=k9f2m7x4q1z6w5n0b8v2";
                  {nxt}
                </script></body>""")
                return
            if host == "tracker.evil.test":
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(PNG_1X1)))
                self.send_header("Set-Cookie", "uid=k9f2m7x4q1z6w5n0b8v2c9y4t7r3a8p1; Path=/; Max-Age=3600")
                self.end_headers()
                self.wfile.write(PNG_1X1)
                return
            html("<!doctype html><body>ok</body>")

        def log_message(self, *args):
            pass

    s_local = http.server.ThreadingHTTPServer(("127.0.0.1", p_local), LocalH)
    s_sec = http.server.ThreadingHTTPServer(("127.0.0.1", p_sec), SecH)
    s_proxy = http.server.ThreadingHTTPServer(("127.0.0.1", p_proxy), ProxyH)
    for s in (s_local, s_sec, s_proxy):
        threading.Thread(target=s.serve_forever, daemon=True).start()

    urls = [
        f"http://127.0.0.1:{p_local}/landing?utm_source=bench&fbclid=xyz&keep=1",
        "http://www.google.com/url?q=http%3A%2F%2Fclean.test%2Fpost%3Futm_source%3Dbad%26ok%3D1&sa=D",
        "http://attacker.test/",
        "http://site1.test/",
    ]
    extra = (
        'user_pref("network.proxy.type", 1);\n'
        'user_pref("network.proxy.http", "127.0.0.1");\n'
        f'user_pref("network.proxy.http_port", {p_proxy});\n'
        'user_pref("network.proxy.no_proxies_on", "127.0.0.1, ::1, localhost");\n'
        'user_pref("dom.security.https_first", false);\n'
        'user_pref("dom.security.https_only_mode", false);\n'
        'user_pref("network.stricttransportsecurity.preloadlist", false);\n'
    )
    prof = prepare_profile(mode, urls, extra)
    try:
        mem = measure_instance(prof, settle_s=18, cpu_window_s=3.0)
        with lock:
            mem["privacy"] = dict(events)
        return mem
    finally:
        for s in (s_local, s_sec, s_proxy):
            s.shutdown()
        shutil.rmtree(prof, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scenarios", default="idle,churn,mixed,privacy")
    args = ap.parse_args()
    scenarios = [s.strip() for s in args.scenarios.split(",") if s.strip()]

    results = {}
    for sc in scenarios:
        for mode in ("stock", "opt"):
            print(f"Running {sc} / {mode}...", flush=True)
            if sc == "privacy":
                res = run_privacy_scenario(mode)
            else:
                res = run_mem_scenario(sc, mode, 18801 if sc == "churn" else 18821)
            results[(sc, mode)] = res
            print(
                f"  -> total={res['total_mib']:.1f} MiB (PSS={res['pss_mib']:.1f}, Swap={res['swap_mib']:.1f}, "
                f"USS={res['uss_mib']:.1f}, RSS={res['rss_mib']:.1f}) procs={res['procs']} cpu={res['cpu_pct']:.1f}%",
                flush=True,
            )

    print("\n## Head-to-Head Benchmark Summary\n")
    print("| Scenario | Profile | Total (PSS+Swap) | USS | RSS | Procs | CPU % | Difference vs Stock |")
    print("|---|---|---:|---:|---:|---:|---:|---:|")
    for sc in scenarios:
        st = results.get((sc, "stock"))
        op = results.get((sc, "opt"))
        if st:
            print(
                f"| `{sc}` | Stock Zen `1.28b` | {st['total_mib']:.1f} MiB | {st['uss_mib']:.1f} MiB | "
                f"{st['rss_mib']:.1f} MiB | {st['procs']} | {st['cpu_pct']:.1f}% | baseline |"
            )
        if op and st:
            diff = op["total_mib"] - st["total_mib"]
            pct = (diff / st["total_mib"] * 100.0) if st["total_mib"] > 0 else 0.0
            print(
                f"| `{sc}` | **Configured** (preset + zen-slim + zen-shield) | **{op['total_mib']:.1f} MiB** | **{op['uss_mib']:.1f} MiB** | "
                f"**{op['rss_mib']:.1f} MiB** | **{op['procs']}** | **{op['cpu_pct']:.1f}%** | "
                f"**{diff:+.1f} MiB ({pct:+.1f}%)** |"
            )

    if ("privacy", "stock") in results and ("privacy", "opt") in results:
        sp = results[("privacy", "stock")]["privacy"]
        op = results[("privacy", "opt")]["privacy"]
        print("\n## Privacy Lab Observations (`privacy` scenario, local proxy lab)\n")
        print("| Check | Stock Zen `1.28b` | Configured (preset + zen-slim + zen-shield) |")
        print("|---|---|---|")
        print(f"| Tracking params stripped (`utm_source`/`fbclid`) | {'PASS' if sp['dirty_clean'] else 'FAIL'} | {'PASS' if op['dirty_clean'] else 'FAIL'} |")
        print(f"| Redirector unwrapped (`google.com/url`) | {'PASS' if sp['redir_clean'] else 'FAIL'} | {'PASS' if op['redir_clean'] else 'FAIL'} |")
        print(f"| LAN/WS requests reaching `127.0.0.1` | {sp['lan_hits']} | {op['lan_hits']} |")
        print(f"| `Sec-GPC: 1` requests sent | {sp['gpc_hits']} | {op['gpc_hits']} |")
        print(f"| Site-4 tracker `Referer` header | `{sp['s4_ref']}` | `{op['s4_ref']}` |")

    out_json = "/tmp/zen-benchmark-results.json"
    with open(out_json, "w") as f:
        json.dump({f"{k[0]}:{k[1]}": v for k, v in results.items()}, f, indent=2)
    print(f"\nSaved raw JSON -> {out_json}")


if __name__ == "__main__":
    main()
