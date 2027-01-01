#!/usr/bin/env node
/* global window, document */
// Render the real zen-shield popup (light + dark, Overview + Settings) to PNGs
// and compose a README showcase image.
// Usage: node scripts/render-visuals.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const ASSETS = path.join(REPO, "docs", "assets");
const require = createRequire(import.meta.url);

const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
].filter(Boolean);
const chromiumPath = CHROMIUM_CANDIDATES.find((p) => fs.existsSync(p));
if (!chromiumPath) {
  console.error("No Chromium/Chrome binary found. Set CHROMIUM_PATH.");
  process.exit(1);
}
const { chromium } = require("playwright-core");

const signals = (overrides = {}) => ({
  cookie_entropy: false,
  set_cookie_entropy: false,
  etag_reid: false,
  query_id_entropy: false,
  cname_cloaked: false,
  ...overrides,
});

const shieldState = {
  ready: true,
  error: null,
  revision: 12,
  host: "news.example.com",
  isHttp: true,
  paused: false,
  burnOnClose: false,
  config: {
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
    dns_timeout_ms: 25,
    gpc_enabled: true,
    referer_trim_enabled: true,
    allowlist_hosts: ["bank.example"],
    burn_on_close_hosts: ["shop.example"],
  },
  stats: { blocked: 37, cookieblocked: 12, urlsCleaned: 9, learnedTrackers: 6 },
  domains: [
    {
      domain: "ads.tracker.net",
      state: "block",
      effectiveState: "block",
      seenSites: 4,
      signals: signals({ cookie_entropy: true, set_cookie_entropy: true, query_id_entropy: true }),
    },
    {
      domain: "analytics.vendor.io",
      state: "auto",
      effectiveState: "cookieblock",
      seenSites: 3,
      signals: signals({ cookie_entropy: true, etag_reid: true, query_id_entropy: true }),
    },
    {
      domain: "metrics.news.example",
      state: "allow",
      effectiveState: "allow",
      seenSites: 1,
      signals: signals({ cookie_entropy: true }),
    },
    {
      domain: "tags.example-cdn.net",
      state: "auto",
      effectiveState: "allow",
      seenSites: 0,
      signals: signals(),
    },
  ],
  diagnostics: {
    engine: "zen-shield-wasm",
    wasmReady: true,
    schema: 3,
    learnedDomains: 6,
    statsSince: "session",
    lastError: null,
  },
};

const SHOTS = [
  { name: "shield-overview-light", scheme: "light" },
  { name: "shield-overview-dark", scheme: "dark" },
  { name: "shield-settings-light", scheme: "light", click: "#tab-settings", scrollTo: "#settings-sites-heading" },
  { name: "shield-settings-dark", scheme: "dark", click: "#tab-settings", scrollTo: "#settings-sites-heading" },
];

const browser = await chromium.launch({
  executablePath: chromiumPath,
  headless: true,
  args: ["--no-sandbox", "--disable-gpu"],
});

const errors = [];
for (const shot of SHOTS) {
  const context = await browser.newContext({
    viewport: { width: 360, height: 600 },
    deviceScaleFactor: 2,
    colorScheme: shot.scheme,
  });
  const page = await context.newPage();
  page.on("pageerror", (err) => errors.push(`${shot.name}: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`${shot.name}: console ${msg.text()}`);
  });
  await page.addInitScript(
    ({ shieldState }) => {
      const event = { addListener() {}, removeListener() {} };
      window.browser = {
        runtime: {
          sendMessage: async (msg) => {
            if (msg && msg.type === "getState") return { ok: true, data: shieldState };
            if (msg && msg.type === "exportSettings") {
              const backup = {
                schema: 1,
                config: shieldState.config,
                exportedAt: "2026-01-01T00:00:00.000Z",
              };
              return { ok: true, data: { backup, json: JSON.stringify(backup) } };
            }
            if (msg && msg.type === "resetStats") {
              return { ok: true, data: { stats: shieldState.stats } };
            }
            return {
              ok: true,
              data: {
                config: shieldState.config,
                revision: shieldState.revision,
                stats: shieldState.stats,
                domains: shieldState.domains,
              },
            };
          },
          onMessage: event,
          getURL: (p) => p,
        },
        storage: {
          onChanged: event,
          local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        },
        tabs: { onActivated: event, onUpdated: event, onRemoved: event, query: async () => [] },
        alarms: { onAlarm: event },
      };
    },
    { shieldState }
  );
  await page.goto("file://" + path.join(REPO, "extensions/zen-shield-ext/popup.html"));
  await page.waitForSelector("#app, .shell");
  await page.waitForTimeout(250);
  if (shot.click) {
    await page.click(shot.click);
    await page.waitForTimeout(200);
  }
  if (shot.scrollTo) {
    await page.evaluate((selector) => {
      const el = document.querySelector(selector);
      if (!el) return;
      const sticky = document.querySelector(".header, header")?.getBoundingClientRect().height || 0;
      const tabs = document.querySelector(".tabs, [role='tablist']")?.getBoundingClientRect().height || 0;
      const top = el.getBoundingClientRect().top + window.scrollY - sticky - tabs - 12;
      window.scrollTo(0, Math.max(0, top));
    }, shot.scrollTo);
    await page.waitForTimeout(120);
  }
  // The popup is constrained to a real 360x600 viewport with internal scroll;
  // capture exactly what the user sees in the browser popup.
  await page.screenshot({
    path: path.join(ASSETS, `${shot.name}.png`),
    clip: { x: 0, y: 0, width: 360, height: 600 },
  });
  console.log(`rendered ${shot.name}.png (360x600)`);
  await context.close();
}

const toDataUrl = (file) =>
  `data:image/png;base64,${fs.readFileSync(path.join(ASSETS, file)).toString("base64")}`;
const cards = [
  { file: "shield-overview-light.png", label: "Overview", sub: "light" },
  { file: "shield-overview-dark.png", label: "Overview", sub: "dark" },
  { file: "shield-settings-light.png", label: "Settings", sub: "light" },
  { file: "shield-settings-dark.png", label: "Settings", sub: "dark" },
];
const showcaseHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box} body{margin:0;width:1560px;height:960px;overflow:hidden;
    font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#e6edf7;
    background:
      radial-gradient(900px 420px at 12% -8%, rgba(52,211,153,.22), transparent 62%),
      radial-gradient(820px 460px at 96% 18%, rgba(56,189,248,.16), transparent 60%),
      linear-gradient(160deg,#0b0f16 0%,#0e1420 55%,#0a0e15 100%);}
  .grid{position:absolute;inset:0;opacity:.35;background-image:linear-gradient(rgba(255,255,255,.045) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.045) 1px,transparent 1px);background-size:48px 48px}
  .wrap{position:relative;padding:38px 56px}
  .kicker{display:inline-flex;align-items:center;gap:8px;font-size:13px;letter-spacing:.14em;text-transform:uppercase;color:#6ee7b7;font-weight:700}
  .kicker i{width:8px;height:8px;border-radius:99px;background:#34d399;box-shadow:0 0 18px #34d399}
  h1{margin:12px 0 8px;font-size:42px;line-height:1.08;letter-spacing:-.03em;font-weight:800;color:#f8fafc}
  h1 span{background:linear-gradient(90deg,#6ee7b7,#38bdf8);-webkit-background-clip:text;background-clip:text;color:transparent}
  p.sub{margin:0;font-size:16.5px;color:#9fb0c6;max-width:980px}
  .chips{display:flex;gap:10px;margin-top:16px}
  .chip{border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.05);border-radius:999px;padding:7px 14px;font-size:13px;color:#cbd5e1}
  .row{display:flex;gap:22px;margin-top:26px;align-items:flex-start}
  .card{background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.11);border-radius:22px;padding:12px;box-shadow:0 24px 60px rgba(0,0,0,.42)}
  .clip{width:326px;height:588px;overflow:hidden;border-radius:12px;position:relative;background:#0b0f16}
  .clip img{display:block;width:326px;height:auto}
  .clip::after{content:"";position:absolute;inset:auto 0 0 0;height:70px;background:linear-gradient(transparent,rgba(11,15,22,.92))}
  .cap{display:flex;justify-content:space-between;align-items:center;padding:10px 6px 2px;font-size:12px;color:#94a3b8}
  .cap b{color:#e2e8f0;font-weight:650;font-size:13px}
  .dot{color:#6ee7b7}
</style></head><body>
  <div class="grid"></div>
  <div class="wrap">
    <div class="kicker"><i></i> Zen Browser privacy &amp; security extension</div>
    <h1>Your privacy. <span>Every switch yours.</span></h1>
    <p class="sub">A tiny Rust → WASM privacy engine behind a calm, accessible popup. Every tracker, URL, LAN/DNS and header control is its own switch, with Sites lists, settings export/import and privacy-safe diagnostics — no telemetry, no native host, no hidden defaults.</p>
    <div class="chips">
      <span class="chip">Rust → WASM core</span>
      <span class="chip">Sites lists · backup · diagnostics</span>
      <span class="chip">Local only · no telemetry</span>
    </div>
    <div class="row">
      ${cards
        .map(
          (c) => `<div class="card"><div class="clip"><img src="${toDataUrl(c.file)}" alt="${c.label}"></div>
        <div class="cap"><b>Zen Shield · ${c.label}</b><span class="dot">${c.sub}</span></div></div>`
        )
        .join("")}
    </div>
  </div>
</body></html>`;

const c2 = await browser.newContext({ viewport: { width: 1560, height: 960 }, deviceScaleFactor: 2 });
const p2 = await c2.newPage();
await p2.setContent(showcaseHtml, { waitUntil: "load" });
await p2.waitForTimeout(150);
await p2.screenshot({ path: path.join(ASSETS, "showcase.png"), clip: { x: 0, y: 0, width: 1560, height: 960 } });
console.log("rendered showcase.png (1560x960)");
await c2.close();
await browser.close();

if (errors.length) {
  console.error("Popup runtime errors:\n" + errors.join("\n"));
  process.exit(1);
}
