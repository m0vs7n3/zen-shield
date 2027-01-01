#!/usr/bin/env node
// Reproducible Node benchmark of the sync zen-shield WASM roundtrip
// (the same call path as extensions/zen-shield-ext/wasm_bridge.js shieldCallSync).
//
// Usage:
//   node scripts/bench-latency.mjs [--n 2000] [--wasm PATH] [--threshold-ms 5] [--json]
//
// With --json, prints machine-readable JSON to stdout:
//   {"meta":{"n":N,"wasm_bytes":B,"node":"vX"},"cases":[{"name":...,"avg_us":...,"p50_us":...,"p95_us":...}]}
// Otherwise prints a human table. Exits non-zero on any malformed/non-ok WASM
// response, or if p95 exceeds the generous sanity threshold (default 5 ms).

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM_CANDIDATES = [
  path.join(REPO_ROOT, "target/wasm32-unknown-unknown/wasm-release/zen_shield_wasm.wasm"),
  path.join(REPO_ROOT, "extensions/zen-shield-ext/zen_shield.wasm"),
];

function parseArgs(argv) {
  const opts = { n: 2000, wasm: "", thresholdMs: 5.0, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--n") {
      opts.n = Number.parseInt(argv[++i], 10);
    } else if (arg === "--wasm") {
      opts.wasm = argv[++i];
    } else if (arg === "--threshold-ms") {
      opts.thresholdMs = Number.parseFloat(argv[++i]);
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node scripts/bench-latency.mjs [--n N] [--wasm PATH] [--threshold-ms MS] [--json]",
      );
      process.exit(0);
    } else {
      console.error(`error: unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (!Number.isFinite(opts.n) || opts.n < 1) {
    console.error("error: --n must be a positive integer");
    process.exit(2);
  }
  if (!Number.isFinite(opts.thresholdMs) || opts.thresholdMs <= 0) {
    console.error("error: --threshold-ms must be a positive number");
    process.exit(2);
  }
  return opts;
}

function locateWasm(explicit) {
  if (explicit) {
    if (!existsSync(explicit)) {
      console.error(`error: WASM file not found: ${explicit}`);
      process.exit(2);
    }
    return explicit;
  }
  for (const candidate of WASM_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  console.error("error: zen-shield WASM not found. Looked in:");
  for (const candidate of WASM_CANDIDATES) console.error(`  - ${candidate}`);
  console.error(
    "       Run ./scripts/package-shield.sh (or cargo build -p zen-shield-wasm --target wasm32-unknown-unknown --profile wasm-release) first.",
  );
  process.exit(2);
}

const opts = parseArgs(process.argv.slice(2));
const wasmPath = locateWasm(opts.wasm);
const wasmBytes = readFileSync(wasmPath);
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const exports = instance.exports;
for (const name of ["alloc", "dealloc", "shield_call", "memory"]) {
  if (!(name in exports)) {
    console.error(`error: WASM export missing: ${name}`);
    process.exit(2);
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Mirrors wasm_bridge.js shieldCallSync: bounds-checked views, dealloc both
// input and output in finally, JSON.parse guarded.
function shieldCallSync(payload) {
  const jsonBytes = encoder.encode(JSON.stringify(payload));
  const inLen = jsonBytes.length;
  const inPtr = exports.alloc(inLen);
  if (inPtr === 0 && inLen > 0) return { ok: false, error: "wasm_oom" };

  let outPtr = 0;
  let outLen = 0;
  try {
    if (inPtr + inLen > exports.memory.buffer.byteLength) {
      return { ok: false, error: "input_out_of_bounds" };
    }
    const memIn = new Uint8Array(exports.memory.buffer, inPtr, inLen);
    memIn.set(jsonBytes);

    const packed = exports.shield_call(inPtr, inLen);
    const big = typeof packed === "bigint" ? packed : BigInt(packed);
    outPtr = Number((big >> 32n) & 0xffffffffn);
    outLen = Number(big & 0xffffffffn);
    if (outLen === 0) return { ok: false, error: "empty_response" };
    if (outPtr + outLen > exports.memory.buffer.byteLength) {
      outLen = 0;
      return { ok: false, error: "output_out_of_bounds" };
    }
    const memOut = new Uint8Array(exports.memory.buffer, outPtr, outLen);
    const outText = decoder.decode(memOut);
    try {
      return JSON.parse(outText);
    } catch (err) {
      return { ok: false, error: `invalid_json: ${err.message}` };
    }
  } catch (err) {
    return { ok: false, error: `wasm_call_exception: ${err.message}` };
  } finally {
    if (outPtr !== 0 && outLen > 0) {
      exports.dealloc(outPtr, outLen);
    }
    if (inPtr !== 0 && inLen > 0) {
      exports.dealloc(inPtr, inLen);
    }
  }
}

let callErrors = 0;
const errorSamples = [];

function checkedCall(payload) {
  const res = shieldCallSync(payload);
  if (!res || res.ok !== true) {
    callErrors += 1;
    if (errorSamples.length < 5) {
      errorSamples.push(`${payload.cmd}: ${res && res.error ? res.error : "non-ok response"}`);
    }
    return res;
  }
  return res;
}

const BASE_NOW_MS = 1767225600000; // fixed epoch base for reproducibility
// Full schema-3 config; older/newer core builds ignore unknown/missing keys via serde defaults.
const CONFIG = {
  enabled: true,
  url_cleaner_enabled: true,
  url_strip_params: true,
  url_unwrap_redirects: true,
  heuristic_enabled: true,
  heuristic_learn_cookies: true,
  heuristic_learn_query_ids: true,
  heuristic_learn_etags: true,
  heuristic_learn_cname: true,
  tracking_threshold: 3,
  strict_block_learned: false,
  cookie_protection_enabled: true,
  lan_guard_enabled: true,
  lan_block_private_ips: true,
  lan_block_dns_rebinding: true,
  lan_block_cname_cloaking: true,
  gpc_enabled: true,
  referer_trim_enabled: true,
  allowlist_hosts: [],
  burn_on_close_hosts: [],
};

checkedCall({ cmd: "init", config: CONFIG });

const payloadBuilders = {
  on_before_request_clean_url: (i) => ({
    cmd: "on_before_request",
    url: `https://shop.example.com/product/123?utm_source=newsletter&fbclid=xyz&color=blue&cid=k9f2m7x4q1z6w5n0b8v2&v=${i % 7}`,
    origin_url: "https://news.example.com/article/7",
    is_main_frame: true,
    method: "GET",
    now_ms: BASE_NOW_MS + i * 10,
  }),
  on_before_request_plain: (i) => ({
    cmd: "on_before_request",
    url: `https://example.com/docs/index.html?page=${i % 13}`,
    origin_url: "https://example.com/",
    is_main_frame: false,
    now_ms: BASE_NOW_MS + i * 10,
  }),
  on_before_send_headers: (i) => ({
    cmd: "on_before_send_headers",
    url: "https://tracker.example.net/pixel.gif?uid=k9f2m7x4q1z6w5n0b8v2c9y4t7r3a8p1",
    origin_url: "https://news.example.com/article/123?utm_source=feed",
    headers: [
      {
        name: "User-Agent",
        value:
          "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0",
      },
      {
        name: "Referer",
        value: "https://news.example.com/article/123?utm_source=feed",
      },
      {
        name: "Cookie",
        value: "uid=k9f2m7x4q1z6w5n0b8v2c9y4t7r3a8p1; session=abc123",
      },
      { name: "Accept", value: "image/avif,image/webp,*/*;q=0.8" },
    ],
    now_ms: BASE_NOW_MS + i * 10,
  }),
  on_headers_received: (i) => ({
    cmd: "on_headers_received",
    url: `https://tracker.example.net/pixel.gif?uid=${i % 3}`,
    origin_url: "https://news.example.com/article/123",
    headers: [
      {
        name: "Set-Cookie",
        value: "uid=k9f2m7x4q1z6w5n0b8v2c9y4t7r3a8p1; Path=/; Max-Age=3600",
      },
      { name: "ETag", value: '"a1b2c3d4e5f6g7h8"' },
      { name: "Content-Type", value: "image/gif" },
    ],
    now_ms: BASE_NOW_MS + i * 10,
  }),
  clean_url: () => ({
    cmd: "clean_url",
    url: "https://www.google.com/url?q=http%3A%2F%2Fclean.test%2Fpost%3Futm_source%3Dbad%26ok%3D1&sa=D",
  }),
  on_dns_resolved_rebinding: (i) => ({
    cmd: "on_dns_resolved",
    url: "http://rebind.example.com/",
    origin_url: "https://news.example.com/",
    resolved_ips: ["192.168.1.10"],
    cname: null,
    now_ms: BASE_NOW_MS + i * 10,
  }),
};

// Verify the clean-URL benchmark case actually exercises URL cleaning
// (main-frame GET must yield a redirect_url), so the latency number is real.
{
  const probe = shieldCallSync(payloadBuilders.on_before_request_clean_url(0));
  const decision = probe && probe.ok === true ? probe.before_request : null;
  if (!decision || typeof decision.redirect_url !== "string" || decision.redirect_url.length === 0) {
    console.error(
      "error: on_before_request_clean_url case did not produce a redirect_url; " +
        "expected is_main_frame:true GET URL cleaning response",
    );
    process.exit(1);
  }
  if (decision.redirect_url === payloadBuilders.on_before_request_clean_url(0).url) {
    console.error("error: on_before_request_clean_url redirect_url is unchanged from input URL");
    process.exit(1);
  }
}

// Warm up JS/WASM state without recording numbers.
for (const build of Object.values(payloadBuilders)) {
  for (let i = 0; i < 100; i++) checkedCall(build(i));
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

const results = {};
const allDurations = [];

for (const [name, build] of Object.entries(payloadBuilders)) {
  const durations = [];
  for (let i = 0; i < opts.n; i++) {
    const payload = build(i);
    const okBefore = callErrors;
    const start = performance.now();
    checkedCall(payload);
    const elapsed = performance.now() - start;
    if (callErrors === okBefore) {
      durations.push(elapsed);
      allDurations.push(elapsed);
    }
  }
  durations.sort((a, b) => a - b);
  const total = durations.reduce((acc, v) => acc + v, 0);
  const avg = durations.length ? total / durations.length : Number.NaN;
  results[name] = {
    n: durations.length,
    avgMs: avg,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
  };
}

allDurations.sort((a, b) => a - b);
const overallAvg = allDurations.length
  ? allDurations.reduce((acc, v) => acc + v, 0) / allDurations.length
  : Number.NaN;

const fmtUs = (ms) => (ms * 1000).toFixed(1);
const roundUs = (ms) => Math.round(ms * 1000 * 100) / 100;

const maxP95 = Math.max(...Object.values(results).map((r) => r.p95Ms));
const thresholdFailed = !Number.isFinite(maxP95) || maxP95 >= opts.thresholdMs;

if (opts.json) {
  const jsonOut = {
    meta: {
      n: opts.n,
      wasm_bytes: wasmBytes.length,
      node: process.version,
    },
    cases: Object.entries(results).map(([name, r]) => ({
      name,
      avg_us: roundUs(r.avgMs),
      p50_us: roundUs(r.p50Ms),
      p95_us: roundUs(r.p95Ms),
    })),
  };
  process.stdout.write(JSON.stringify(jsonOut) + "\n");
  if (callErrors > 0) {
    console.error(`FAIL: ${callErrors} WASM call error(s) detected:`);
    for (const sample of errorSamples) console.error(`  - ${sample}`);
    process.exit(1);
  }
  if (thresholdFailed) {
    console.error(
      `FAIL: p95 ${fmtUs(maxP95)} us exceeds sanity threshold ${fmtUs(opts.thresholdMs)} us (${opts.thresholdMs} ms)`,
    );
    process.exit(1);
  }
  process.exit(0);
}

console.log("zen-shield WASM roundtrip latency (shieldCallSync path)");
console.log(`wasm: ${wasmPath} (${wasmBytes.length} bytes)`);
console.log("");
console.log(
  `${"case".padEnd(30)} ${"N".padStart(6)} ${"avg(us)".padStart(11)} ${"p50(us)".padStart(11)} ${"p95(us)".padStart(11)}`,
);
for (const [name, r] of Object.entries(results)) {
  console.log(
    `${name.padEnd(30)} ${String(r.n).padStart(6)} ${fmtUs(r.avgMs).padStart(11)} ${fmtUs(r.p50Ms).padStart(11)} ${fmtUs(r.p95Ms).padStart(11)}`,
  );
}
console.log(
  `${"overall".padEnd(30)} ${String(allDurations.length).padStart(6)} ${fmtUs(overallAvg).padStart(11)} ${fmtUs(percentile(allDurations, 0.5)).padStart(11)} ${fmtUs(percentile(allDurations, 0.95)).padStart(11)}`,
);

if (callErrors > 0) {
  console.error("");
  console.error(`FAIL: ${callErrors} WASM call error(s) detected:`);
  for (const sample of errorSamples) console.error(`  - ${sample}`);
  process.exit(1);
}

if (thresholdFailed) {
  console.error("");
  console.error(
    `FAIL: p95 ${fmtUs(maxP95)} us exceeds sanity threshold ${fmtUs(opts.thresholdMs)} us (${opts.thresholdMs} ms)`,
  );
  process.exit(1);
}

console.log("");
console.log(
  `PASS: 0 call errors; max p95 ${fmtUs(maxP95)} us < ${fmtUs(opts.thresholdMs)} us sanity threshold`,
);
