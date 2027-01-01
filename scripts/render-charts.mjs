#!/usr/bin/env node
// Generate SVG benchmark charts from measured data (no external dependencies).
// Input: docs/benchmarks/latency.json — `node scripts/bench-latency.mjs --n 1000 --json`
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
  const W = 1200;
  const H = 140 + cases.length * 72 + 108;
  const x0 = 340;
  const x1 = 1090;
  const scale = (v) => x0 + ((x1 - x0) * v) / axisMax;
  let body = "";
  for (let i = 0; i <= 5; i++) {
    const v = (axisMax * i) / 5;
    const x = scale(v);
    body += `<line x1="${x}" y1="164" x2="${x}" y2="${164 + cases.length * 72}" stroke="#ffffff" stroke-opacity="0.07"/>`;
    body += `<text x="${x}" y="${164 + cases.length * 72 + 22}" fill="#7c8aa0" font-size="11" text-anchor="middle">${f1(v)} µs</text>`;
  }
  cases.forEach((c, idx) => {
    const y = 180 + idx * 72;
    const label = names[c.name] || c.name;
    body += `<text x="56" y="${y + 12}" fill="#e2e8f0" font-size="14" font-weight="600">${esc(label)}</text>`;
    body += `<text x="56" y="${y + 31}" fill="#7c8aa0" font-size="11">${esc(c.name)}</text>`;
    const w50 = Math.max(2, scale(c.p50_us) - x0);
    body += `<rect x="${x0}" y="${y - 2}" width="${w50}" height="15" rx="4" fill="url(#emerald)" opacity="0.92"/>`;
    body += `<text x="${x0 + w50 + 8}" y="${y + 10}" fill="#a7f3d0" font-size="12" font-weight="700">${f1(c.p50_us)} µs</text>`;
    const w95 = Math.max(2, scale(c.p95_us) - x0);
    body += `<rect x="${x0}" y="${y + 17}" width="${w95}" height="11" rx="4" fill="url(#sky)" opacity="0.9"/>`;
    body += `<text x="${x0 + w95 + 8}" y="${y + 27}" fill="#bae6fd" font-size="11">${f1(c.p95_us)} µs</text>`;
  });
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
    exactNote: "The core engine that inspects every request.",
  },
  {
    label: "Zen Shield addon",
    value: sizeOf(path.join(REPO, "extensions/zen-shield-ext/dist/zen-shield@neonbrowser.org.xpi")),
    note: "XPI · extension + engine",
    color: "#2dd4bf",
    exactNote: "Installable MV2 extension built from this repo.",
  },
].filter((a) => a.value != null);

if (artifacts.length) {
  const W = 1200;
  const H = 430;
  const tileW = 390;
  const gap = 24;
  const xStart = 170;
  const yTop = 176;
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
  body += `<g><rect x="170" y="${yTop + 208}" width="1012" height="58" rx="14" fill="#0f1a18" stroke="#34d399" stroke-opacity="0.25"/>`;
  body += `<circle cx="200" cy="${yTop + 237}" r="7" fill="#34d399"/>`;
  body += `<text x="220" y="${yTop + 232}" fill="#e2e8f0" font-size="14" font-weight="650">No telemetry. No native host. No content scripts.</text>`;
  body += `<text x="220" y="${yTop + 252}" fill="#7c8aa0" font-size="12">Everything runs locally in a single MV2 extension: webRequest filtering, URL cleaning, learning and site-data tools.</text></g>`;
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
