#!/usr/bin/env node
/* global window, document */
// Render real popup HTML/CSS/JS to PNGs (light + dark) and a README showcase image.
// Usage: node scripts/render-visuals.mjs
// Requires playwright-core (devDependency) and a local Chromium/Chrome binary
// (set CHROMIUM_PATH if it is not in a standard location).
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

const shieldConfig = {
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
};

const shieldState = {
  ready: true,
  error: null,
  host: "news.example.com",
  isHttp: true,
  paused: false,
  burnOnClose: false,
  config: shieldConfig,
  stats: { blocked: 37, cookieblocked: 12, urlsCleaned: 9, learnedTrackers: 6 },
  domains: [
    { domain: "ads.tracker.net", state: "block", seenSites: 4 },
    { domain: "analytics.vendor.io", state: "cookieblock", seenSites: 3 },
  ],
};

const slimState = {
  mode: "basic",
  enabled: true,
  config: {
    schema: 3,
    enabled: true,
    autoDiscardHidden: true,
    idleHiddenMinutes: 60,
    protectPinned: true,
    protectAudible: true,
    allowlistHosts: ["bank.example"],
  },
  tabs: { total: 23, sleeping: 7, eligible: 9 },
  lastAction: { kind: "idle", freed: 3, at: Date.now() - 60000 },
};

const SHOTS = [
  { name: "shield-overview-light", dir: "zen-shield-ext", which: "shield", scheme: "light" },
  { name: "shield-overview-dark", dir: "zen-shield-ext", which: "shield", scheme: "dark" },
  {
    name: "shield-settings-light",
    dir: "zen-shield-ext",
    which: "shield",
    scheme: "light",
    click: "#tab-settings",
  },
  {
    name: "shield-settings-dark",
    dir: "zen-shield-ext",
    which: "shield",
    scheme: "dark",
    click: "#tab-settings",
  },
  { name: "slim-light", dir: "zen-slim-ext", which: "slim", scheme: "light" },
  { name: "slim-dark", dir: "zen-slim-ext", which: "slim", scheme: "dark" },
];

const browser = await chromium.launch({
  executablePath: chromiumPath,
  headless: true,
  args: ["--no-sandbox", "--disable-gpu"],
});

const errors = [];
for (const shot of SHOTS) {
  const context = await browser.newContext({
    viewport: { width: 360, height: 900 },
    deviceScaleFactor: 2,
    colorScheme: shot.scheme,
  });
  const page = await context.newPage();
  page.on("pageerror", (err) => errors.push(`${shot.name}: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`${shot.name}: console ${msg.text()}`);
  });
  await page.addInitScript(
    ({ shieldState, slimState, which }) => {
      const state = which === "shield" ? shieldState : slimState;
      const event = { addListener() {}, removeListener() {} };
      window.browser = {
        runtime: {
          sendMessage: async (msg) => {
            if (msg && msg.type === "getState") {
              return { ok: true, data: state };
            }
            return { ok: true, data: { config: state.config } };
          },
          onMessage: event,
          getURL: (p) => p,
        },
        storage: {
          onChanged: event,
          local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        },
        tabs: {
          onActivated: event,
          onUpdated: event,
          onRemoved: event,
          query: async () => [],
        },
        alarms: { onAlarm: event },
      };
    },
    { shieldState, slimState, which: shot.which }
  );
  await page.goto("file://" + path.join(REPO, "extensions", shot.dir, "popup.html"));
  await page.waitForSelector("#app, .shell");
  await page.waitForTimeout(250);
  if (shot.click) {
    await page.click(shot.click);
    await page.waitForTimeout(200);
  }
  const box = await page.evaluate(() => {
    const el = document.getElementById("app") || document.querySelector(".shell");
    const r = el.getBoundingClientRect();
    return { height: Math.ceil(r.height), width: Math.ceil(r.width) };
  });
  await page.setViewportSize({ width: 360, height: Math.max(box.height, 200) });
  await page.waitForTimeout(80);
  await page.screenshot({
    path: path.join(ASSETS, `${shot.name}.png`),
    clip: { x: 0, y: 0, width: 360, height: box.height },
  });
  console.log(`rendered ${shot.name}.png (${360}x${box.height})`);
  await context.close();
}

// Composite showcase for the README hero section.
const toDataUrl = (file) =>
  `data:image/png;base64,${fs.readFileSync(path.join(ASSETS, file)).toString("base64")}`;
const cards = [
  { file: "shield-overview-light.png", label: "Shield · Overview", sub: "light" },
  { file: "shield-overview-dark.png", label: "Shield · Overview", sub: "dark" },
  { file: "slim-light.png", label: "Slim · Tab sleeper", sub: "light" },
  { file: "slim-dark.png", label: "Slim · Tab sleeper", sub: "dark" },
];
const showcaseHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box} body{margin:0;width:1560px;height:980px;overflow:hidden;
    font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#e6edf7;
    background:
      radial-gradient(900px 420px at 12% -8%, rgba(52,211,153,.22), transparent 62%),
      radial-gradient(820px 460px at 96% 18%, rgba(56,189,248,.16), transparent 60%),
      linear-gradient(160deg,#0b0f16 0%,#0e1420 55%,#0a0e15 100%);}
  .grid{position:absolute;inset:0;opacity:.35;background-image:linear-gradient(rgba(255,255,255,.045) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.045) 1px,transparent 1px);background-size:48px 48px}
  .wrap{position:relative;padding:40px 56px}
  .kicker{display:inline-flex;align-items:center;gap:8px;font-size:13px;letter-spacing:.14em;text-transform:uppercase;color:#6ee7b7;font-weight:700}
  .kicker i{width:8px;height:8px;border-radius:99px;background:#34d399;box-shadow:0 0 18px #34d399}
  h1{margin:14px 0 8px;font-size:42px;line-height:1.08;letter-spacing:-.03em;font-weight:800;color:#f8fafc}
  h1 span{background:linear-gradient(90deg,#6ee7b7,#38bdf8);-webkit-background-clip:text;background-clip:text;color:transparent}
  p.sub{margin:0;font-size:17px;color:#9fb0c6;max-width:920px}
  .chips{display:flex;gap:10px;margin-top:18px}
  .chip{border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.05);border-radius:999px;padding:7px 14px;font-size:13px;color:#cbd5e1}
  .row{display:flex;gap:24px;margin-top:28px;align-items:flex-start}
  .card{background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.11);border-radius:22px;padding:12px;box-shadow:0 24px 60px rgba(0,0,0,.42)}
  .card img{display:block;width:310px;height:auto;border-radius:12px}
  .cap{display:flex;justify-content:space-between;align-items:center;padding:10px 6px 2px;font-size:12px;color:#94a3b8}
  .cap b{color:#e2e8f0;font-weight:650;font-size:13px}
  .dot{color:#6ee7b7}
</style></head><body>
  <div class="grid"></div>
  <div class="wrap">
    <div class="kicker"><i></i> Zen Browser privacy &amp; memory toolkit</div>
    <h1>Granular privacy. <span>Slimmer tabs.</span></h1>
    <p class="sub">Every shield module is its own switch, in a light/dark popup built for 360px. zen-slim embeds its tab sleeper and safe prefs straight into your Zen profile.</p>
    <div class="chips">
      <span class="chip">Rust → WASM core · 216 KiB</span>
      <span class="chip">Zen-slim XPI · 10 KiB</span>
      <span class="chip">No telemetry · no native host</span>
    </div>
    <div class="row">
      ${cards
        .map(
          (c) => `<div class="card"><img src="${toDataUrl(c.file)}" alt="${c.label}">
        <div class="cap"><b>${c.label}</b><span class="dot">${c.sub}</span></div></div>`
        )
        .join("")}
    </div>
  </div>
</body></html>`;

const c2 = await browser.newContext({
  viewport: { width: 1560, height: 980 },
  deviceScaleFactor: 2,
});
const p2 = await c2.newPage();
await p2.setContent(showcaseHtml, { waitUntil: "load" });
await p2.waitForTimeout(150);
await p2.screenshot({ path: path.join(ASSETS, "showcase.png"), clip: { x: 0, y: 0, width: 1560, height: 980 } });
console.log("rendered showcase.png (1560x980)");
await c2.close();
await browser.close();

if (errors.length) {
  console.error("Popup runtime errors:\n" + errors.join("\n"));
  process.exit(1);
}
