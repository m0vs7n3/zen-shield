#!/usr/bin/env node
// Generate SVG benchmark charts from measured data (no external dependencies).
// Inputs (committed):
//   docs/benchmarks/latency.json  — `node scripts/bench-latency.mjs --n 1000 --json`
//   docs/benchmarks/memory.json   — `python3 scripts/benchmark-zen.py --json-out ...` (optional)
// Artifact sizes are read from the built files if present.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const ASSETS = path.join(REPO, "docs", "assets");
const DATA = path.join(REPO, "docs", "benchmarks");

const esc = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const f1 = (n) => (Math.round(n * 10) / 10).toFixed(1);

function shell({ width, height, title, subtitle, body }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0b0f16"/><stop offset="0.55" stop-color="#0e1420"/><stop offset="1" stop-color="#0a0e15"/>
    </linearGradient>
    <radialGradient id="glowA" cx="0.12" cy="0" r="0.7">
      <stop offset="0" stop-color="#34d399" stop-opacity="0.20"/><stop offset="1" stop-color="#34d399" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glowB" cx="0.95" cy="0.15" r="0.65">
      <stop offset="0" stop-color="#38bdf8" stop-opacity="0.14"/><stop offset="1" stop-color="#38bdf8" stop-opacity="0"/>
    </radialGradient>
    <pattern id="grid" width="48" height="48" patternUnits="userSpaceOnUse">
      <path d="M48 0H0V48" fill="none" stroke="#ffffff" stroke-opacity="0.04"/>
    </pattern>
    <linearGradient id="emerald" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#047857"/><stop offset="1" stop-color="#34d399"/>
    </linearGradient>
    <linearGradient id="sky" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#0284c7"/><stop offset="1" stop-color="#7dd3fc"/>
    </linearGradient>
    <filter id="soft" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="10" stdDeviation="16" flood-color="#000000" flood-opacity="0.35"/>
    </filter>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#bg)"/>
  <rect width="${width}" height="${height}" fill="url(#grid)"/>
  <rect width="${width}" height="${height}" fill="url(#glowA)"/>
  <rect width="${width}" height="${height}" fill="url(#glowB)"/>
  <g font-family="Inter, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif">
    <circle cx="56" cy="46" r="4" fill="#34d399"/>
    <text x="72" y="51" fill="#6ee7b7" font-size="13" font-weight="700" letter-spacing="2">MEASURED BENCHMARK</text>
    <text x="56" y="98" fill="#f8fafc" font-size="34" font-weight="800" letter-spacing="-0.5">${esc(title)}</text>
    <text x="56" y="128" fill="#9fb0c6" font-size="15">${esc(subtitle)}</text>
    ${body}
  </g>
</svg>
`;
}

// ---- Latency chart -------------------------------------------------------
const latencyPath = path.join(DATA, "latency.json");
if (fs.existsSync(latencyPath)) {
  const lat = JSON.parse(fs.readFileSync(latencyPath, "utf8"));
  const names = {
    on_before_request_clean_url: "Request · clean tracking URL",
    on_before_request_plain: "Request · plain allow (fast path)",
    on_before_send_headers: "Before send headers",
    on_headers_received: "Headers received",
    clean_url: "Clean-URL command",
    on_dns_resolved_rebinding: "DNS resolved · rebinding block",
  };
  const cases = lat.cases || [];
  const maxVal = Math.max(20, ...cases.map((c) => c.p95_us));
  const axisMax = Math.ceil(maxVal / 5) * 5;
  const W = 1200,
    H = 140 + cases.length * 72 + 108;
  const x0 = 340,
    x1 = 1090;
  const scale = (v) => x0 + ((x1 - x0) * v) / axisMax;
  const ticks = 5;
  let body = "";
  for (let i = 0; i <= ticks; i++) {
    const v = (axisMax * i) / ticks;
    const x = scale(v);
    body += `<line x1="${x}" y1="164" x2="${x}" y2="${164 + cases.length * 72}" stroke="#ffffff" stroke-opacity="0.07"/>`;
    body += `<text x="${x}" y="${164 + cases.length * 72 + 22}" fill="#7c8aa0" font-size="11" text-anchor="middle">${f1(v)} µs</text>`;
  }
  cases.forEach((c, idx) => {
    const y = 180 + idx * 72;
    const label = names[c.name] || c.name;
    body += `<text x="56" y="${y + 12}" fill="#e2e8f0" font-size="14" font-weight="600">${esc(label)}</text>`;
    body += `<text x="56" y="${y + 31}" fill="#7c8aa0" font-size="11">${esc(c.name)}</text>`;
    // p50 bar
    const w50 = Math.max(2, scale(c.p50_us) - x0);
    body += `<rect x="${x0}" y="${y - 2}" width="${w50}" height="15" rx="4" fill="url(#emerald)" opacity="0.92"/>`;
    body += `<text x="${x0 + w50 + 8}" y="${y + 10}" fill="#a7f3d0" font-size="12" font-weight="700">${f1(c.p50_us)} µs</text>`;
    // p95 bar
    const w95 = Math.max(2, scale(c.p95_us) - x0);
    body += `<rect x="${x0}" y="${y + 17}" width="${w95}" height="11" rx="4" fill="url(#sky)" opacity="0.9"/>`;
    body += `<text x="${x0 + w95 + 8}" y="${y + 27}" fill="#bae6fd" font-size="11">${f1(c.p95_us)} µs</text>`;
  });
  // legend
  const ly = H - 26;
  body += `<rect x="56" y="${ly - 10}" width="14" height="10" rx="3" fill="url(#emerald)"/><text x="76" y="${ly}" fill="#cbd5e1" font-size="12">p50</text>`;
  body += `<rect x="120" y="${ly - 10}" width="14" height="10" rx="3" fill="url(#sky)"/><text x="140" y="${ly}" fill="#cbd5e1" font-size="12">p95</text>`;
  body += `<text x="${W - 56}" y="${ly}" fill="#7c8aa0" font-size="11" text-anchor="end">N = ${lat.meta?.n ?? "?"} per case · Node ${esc(lat.meta?.node ?? "")} · WASM ${((lat.meta?.wasm_bytes ?? 0) / 1024).toFixed(1)} KiB · lower is better</text>`;
  const svg = shell({
    width: W,
    height: H,
    title: "WASM round-trip latency",
    subtitle: "Sync bridge: JSON encode → copy into WASM → engine call → decode. Machine-specific; reproduce with scripts/bench-latency.mjs.",
    body,
  });
  fs.writeFileSync(path.join(ASSETS, "bench-latency.svg"), svg);
  console.log("wrote docs/assets/bench-latency.svg");
}

// ---- Footprint chart -----------------------------------------------------
function sizeOf(p) {
  try {
    return fs.statSync(p).size;
  } catch {
    return null;
  }
}
const artifacts = [
  {
    label: "Rust → WASM engine",
    value: sizeOf(path.join(REPO, "extensions/zen-shield-ext/zen_shield.wasm")),
    note: "zen_shield.wasm · budget 230 KiB",
    color: "#34d399",
  },
  {
    label: "Zen Shield addon",
    value: sizeOf(
      path.join(REPO, "extensions/zen-shield-ext/dist/zen-shield@neonbrowser.org.xpi")
    ),
    note: "XPI · extension + engine",
    color: "#2dd4bf",
  },
  {
    label: "Zen Slim addon",
    value: sizeOf(
      path.join(REPO, "extensions/zen-slim-ext/dist/zen-slim@neonbrowser.org.xpi")
    ),
    note: "XPI · pure WebExtension",
    color: "#38bdf8",
  },
  {
    label: "zen-slim CLI",
    value: sizeOf(path.join(REPO, "target/release/zen-slim")),
    note: "Rust profile embedder · 0 daemons",
    color: "#818cf8",
  },
].filter((a) => a.value != null);

if (artifacts.length) {
  const W = 1200,
    H = 472;
  const tileW = 252,
    gap = 18,
    xStart = 56,
    yTop = 176;
  let body = "";
  artifacts.forEach((a, i) => {
    const x = xStart + i * (tileW + gap);
    const big =
      a.value >= 1024 * 1024
        ? `${(a.value / (1024 * 1024)).toFixed(2)} MiB`
        : `${(a.value / 1024).toFixed(1)} KiB`;
    const exact = `${a.value.toLocaleString("en-US")} bytes`;
    body += `<g filter="url(#soft)"><rect x="${x}" y="${yTop}" width="${tileW}" height="176" rx="18" fill="#111826" stroke="#ffffff" stroke-opacity="0.10"/></g>`;
    body += `<rect x="${x + 22}" y="${yTop + 24}" width="34" height="6" rx="3" fill="${a.color}"/>`;
    body += `<text x="${x + 22}" y="${yTop + 68}" fill="#f8fafc" font-size="34" font-weight="800" letter-spacing="-0.6">${big}</text>`;
    body += `<text x="${x + 22}" y="${yTop + 96}" fill="#cbd5e1" font-size="14" font-weight="600">${esc(a.label)}</text>`;
    body += `<text x="${x + 22}" y="${yTop + 120}" fill="#7c8aa0" font-size="11">${esc(a.note)}</text>`;
    body += `<text x="${x + 22}" y="${yTop + 150}" fill="#64748b" font-size="11">${exact}</text>`;
  });
  const removedX = xStart;
  body += `<g><rect x="${removedX}" y="${yTop + 208}" width="${W - 112}" height="58" rx="14" fill="#0f1a18" stroke="#34d399" stroke-opacity="0.25"/>`;
  body += `<circle cx="${removedX + 30}" cy="${yTop + 237}" r="7" fill="#34d399"/>`;
  body += `<text x="${removedX + 50}" y="${yTop + 232}" fill="#e2e8f0" font-size="14" font-weight="650">No native host, no experiment API, no privileged daemon, no telemetry.</text>`;
  body += `<text x="${removedX + 50}" y="${yTop + 252}" fill="#7c8aa0" font-size="12">The former power companion stack was removed: zen-slim is a 10 KiB pure WebExtension embedded via prefs + XPI.</text></g>`;
  const svg = shell({
    width: W,
    height: H,
    title: "Shipping footprint",
    subtitle: "Every artifact built from this repo · sizes measured from the release build.",
    body,
  });
  fs.writeFileSync(path.join(ASSETS, "bench-sizes.svg"), svg);
  console.log("wrote docs/assets/bench-sizes.svg");
}

// ---- Memory chart (optional, from benchmark-zen.py JSON) -----------------
const memPath = path.join(DATA, "memory.json");
if (fs.existsSync(memPath)) {
  const mem = JSON.parse(fs.readFileSync(memPath, "utf8"));
  const scenarios = mem.scenarios || {};
  const rows = Object.entries(scenarios).filter(
    ([, v]) => v && v.stock && v.slim && typeof v.stock.total_mib === "number"
  );
  if (rows.length) {
    const W = 1200,
      H = 178 + rows.length * 96 + 66;
    const maxV = Math.max(
      100,
      ...rows.map(([, v]) => Math.max(v.stock.total_mib, v.slim.total_mib))
    );
    const axisMax = Math.ceil(maxV / 200) * 200;
    const x0 = 286,
      x1 = 1090;
    const sc = (v) => x0 + ((x1 - x0) * v) / axisMax;
    const labels = {
      idle: "Idle · 1 blank tab",
      churn: "Churn · 10 active tabs",
      mixed: "Mixed · 2 heavy + 8 light",
      privacy: "Proxy lab · memory load",
    };
    let body = "";
    // Legend
    body += `<rect x="792" y="144" width="14" height="10" rx="3" fill="#64748b"/><text x="812" y="153" fill="#94a3b8" font-size="12">stock</text>`;
    body += `<rect x="874" y="144" width="14" height="10" rx="3" fill="#34d399"/><text x="894" y="153" fill="#94a3b8" font-size="12">slim-embedded</text>`;
    for (let i = 0; i <= 4; i++) {
      const v = (axisMax * i) / 4;
      const x = sc(v);
      body += `<line x1="${x}" y1="170" x2="${x}" y2="${170 + rows.length * 96}" stroke="#ffffff" stroke-opacity="0.07"/>`;
      body += `<text x="${x}" y="${170 + rows.length * 96 + 22}" fill="#7c8aa0" font-size="11" text-anchor="middle">${Math.round(v)} MiB</text>`;
    }
    rows.forEach(([name, v], idx) => {
      const y = 186 + idx * 96;
      const delta = v.slim.total_mib - v.stock.total_mib;
      const sign = delta <= 0 ? "−" : "+";
      body += `<text x="56" y="${y + 14}" fill="#e2e8f0" font-size="15" font-weight="650">${esc(labels[name] || name)}</text>`;
      body += `<text x="56" y="${y + 34}" fill="#7c8aa0" font-size="11">Total PSS + SwapPss · lower is better</text>`;
      const w1 = Math.max(2, sc(v.stock.total_mib) - x0);
      body += `<rect x="${x0}" y="${y}" width="${w1}" height="17" rx="5" fill="#64748b"/>`;
      body += `<text x="${x0 + w1 + 8}" y="${y + 13}" fill="#cbd5e1" font-size="12" font-weight="600">${f1(v.stock.total_mib)} MiB</text>`;
      const w2 = Math.max(2, sc(v.slim.total_mib) - x0);
      body += `<rect x="${x0}" y="${y + 25}" width="${w2}" height="17" rx="5" fill="url(#emerald)"/>`;
      body += `<text x="${x0 + w2 + 8}" y="${y + 38}" fill="#a7f3d0" font-size="12" font-weight="700">${f1(v.slim.total_mib)} MiB  (${sign}${Math.abs(delta).toFixed(1)} MiB, ${((delta / v.stock.total_mib) * 100).toFixed(1)}%)</text>`;
    });
    const foot =
      "Local synthetic run · Zen 1.28b · dev machine (10 logical CPUs, 14 GiB RAM) · single run per arm ·";
    const foot2 =
      "the slim arm embeds the balanced user.js preset + 10 KiB zen-slim extension, so the delta combines preset + extension.";
    body += `<text x="56" y="${H - 38}" fill="#7c8aa0" font-size="11">${esc(foot)}</text>`;
    body += `<text x="56" y="${H - 22}" fill="#7c8aa0" font-size="11">${esc(foot2)}</text>`;
    const svg = shell({
      width: W,
      height: H,
      title: "zen-slim-embedded Zen memory",
      subtitle: "Stock Zen 1.28b vs a profile embedded with zen-slim (balanced user.js preset + 10 KiB extension). Same settle + CPU windows.",
      body,
    });
    fs.writeFileSync(path.join(ASSETS, "bench-memory.svg"), svg);
    console.log("wrote docs/assets/bench-memory.svg");
  }
}
