"use strict";

let currentHost = "";
let toastTimer = null;

function showToast(text, ok = true) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = text;
  el.className = ok ? "toast-ok" : "";
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.textContent = "Single-pipeline Rust-WASM · zero static bloat";
    el.className = "";
  }, 2400);
}

function fillSelect(sel, profiles, value, includeInherit) {
  if (document.activeElement === sel) return;
  sel.textContent = "";
  if (includeInherit) {
    const opt = document.createElement("option");
    opt.value = "inherit";
    opt.textContent = "Use global default";
    sel.appendChild(opt);
  }
  for (const p of profiles) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.label;
    sel.appendChild(opt);
  }
  sel.value = value || (includeInherit ? "inherit" : "default");
}

function primarySignal(signals) {
  if (!signals) return "";
  if (signals.cname_cloaked) return "cname";
  if (signals.cookie_entropy || signals.set_cookie_entropy) return "cookie";
  if (signals.etag_reid) return "etag";
  if (signals.query_id_entropy) return "query";
  return "";
}

function setPill(cls, text, title) {
  const pill = document.getElementById("wasm-status");
  pill.className = cls;
  pill.textContent = "";
  const dot = document.createElement("i");
  dot.className = "dot";
  const span = document.createElement("span");
  span.textContent = text;
  pill.appendChild(dot);
  pill.appendChild(span);
  if (title) {
    pill.title = title;
  } else {
    pill.removeAttribute("title");
  }
}

async function refresh() {
  const st = await browser.runtime.sendMessage({ type: "getPopupState" });
  currentHost = st.pageHost || "";

  if (st.wasmReady) {
    setPill("pill ok", "Rust WASM active", "");
  } else if (st.wasmError) {
    setPill("pill err", "WASM error", st.wasmError);
  } else {
    setPill("pill", "loading...", "");
    setTimeout(refresh, 200);
  }

  document.getElementById("site-host").textContent = currentHost || "Browser / Internal page";
  const sc = Number(st.dynamicScriptsCount) || 0;
  document.getElementById("site-meta").textContent =
    sc === 0 ? "0 content scripts" : `${sc} script${sc === 1 ? "" : "s"} active`;

  const pauseBtn = document.getElementById("pause-site");
  pauseBtn.textContent = st.pausedOnSite ? "Resume Site" : "Pause Site";
  pauseBtn.className = st.pausedOnSite ? "pill-btn active" : "pill-btn";
  pauseBtn.disabled = !currentHost;

  const s = st.stats || {};
  const blocked =
    (s.blocked_lan || 0) +
    (s.blocked_dns_rebind || 0) +
    (s.blocked_cname || 0) +
    (s.blocked_trackers || 0);
  document.getElementById("st-blocked").textContent = String(blocked);
  document.getElementById("st-cookie").textContent = String(s.cookieblocked || 0);
  document.getElementById("st-urls").textContent = String(s.urls_cleaned || 0);
  document.getElementById("st-learned").textContent = String(s.learned_trackers || 0);

  document.getElementById("m-heuristic").checked = Boolean(st.config.heuristic_enabled);
  document.getElementById("m-lan").checked = Boolean(st.config.lan_guard_enabled);
  document.getElementById("m-url").checked = Boolean(st.config.url_cleaner_enabled);
  document.getElementById("m-ref").checked = Boolean(st.config.referer_trim_enabled);
  document.getElementById("m-gpc").checked = Boolean(st.config.gpc_enabled);

  const list = document.getElementById("domain-list");
  list.textContent = "";
  const doms = (st.domainStatuses || []).slice();
  document.getElementById("domain-count").textContent = String(doms.length);
  if (doms.length === 0) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "No 3rd-party domains detected yet";
    list.appendChild(li);
  } else {
    doms.sort((a, b) => b.seen_sites - a.seen_sites || a.domain.localeCompare(b.domain));
    for (const d of doms) {
      const li = document.createElement("li");
      const info = document.createElement("div");
      info.className = "dom-info";

      const name = document.createElement("span");
      name.className = "dom-name";
      name.textContent = d.domain;
      name.title = d.domain;
      info.appendChild(name);

      if (d.seen_sites > 0) {
        const scBadge = document.createElement("span");
        scBadge.className = "dom-sites";
        scBadge.textContent = `${d.seen_sites}`;
        scBadge.title = `Seen on ${d.seen_sites} first-party site${d.seen_sites === 1 ? "" : "s"}`;
        info.appendChild(scBadge);
      }

      const sig = primarySignal(d.signals);
      if (sig) {
        const tag = document.createElement("span");
        tag.className = "sig-tag";
        tag.textContent = sig;
        tag.title = `Heuristic signal: ${sig}`;
        info.appendChild(tag);
      }

      const tri = document.createElement("div");
      tri.className = "tri";
      for (const [key, label, tip] of [
        ["allow", "A", "Allow"],
        ["cookieblock", "C", "Cookieblock (strip Cookie & Referer)"],
        ["block", "B", "Block completely"],
      ]) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        b.title = tip;
        if (d.effective_state === key) {
          b.className = `sel-${key}`;
        }
        b.addEventListener("click", async () => {
          await browser.runtime.sendMessage({
            type: "setDomainOverride",
            domain: d.domain,
            state: key,
          });
          showToast(`${d.domain} → ${key}`);
          refresh();
        });
        tri.appendChild(b);
      }

      li.appendChild(info);
      li.appendChild(tri);
      list.appendChild(li);
    }
  }

  const profiles = st.uaProfiles || [];
  const uaGlobal = document.getElementById("ua-global");
  const uaSite = document.getElementById("ua-site");
  fillSelect(uaGlobal, profiles, st.config.ua_global, false);
  fillSelect(uaSite, profiles, st.siteUa || "inherit", true);
  uaSite.disabled = !currentHost;

  const burnBtn = document.getElementById("btn-burn");
  burnBtn.className = st.burnOnClose ? "on" : "secondary";
  burnBtn.textContent = st.burnOnClose ? "Burn on Close: ON" : "Burn on Close";
  burnBtn.disabled = !currentHost;

  const canvasBtn = document.getElementById("btn-canvas");
  canvasBtn.className = st.canvasNoiseOnSite ? "on" : "secondary";
  canvasBtn.textContent = st.canvasNoiseOnSite ? "Canvas Noise: ON" : "Canvas Noise";
  canvasBtn.disabled = !currentHost;

  document.getElementById("btn-wipe").disabled = !currentHost;
}

for (const [id, key] of [
  ["m-heuristic", "heuristic_enabled"],
  ["m-lan", "lan_guard_enabled"],
  ["m-url", "url_cleaner_enabled"],
  ["m-ref", "referer_trim_enabled"],
  ["m-gpc", "gpc_enabled"],
]) {
  document.getElementById(id).addEventListener("change", async (e) => {
    await browser.runtime.sendMessage({
      type: "updateConfig",
      patch: { [key]: e.target.checked },
    });
    showToast("Module updated");
    refresh();
  });
}

document.getElementById("pause-site").addEventListener("click", async () => {
  await browser.runtime.sendMessage({
    type: "toggleSiteList",
    listKey: "allowlist_hosts",
    host: currentHost,
  });
  showToast(`Toggled pause on ${currentHost}`);
  refresh();
});

document.getElementById("btn-burn").addEventListener("click", async () => {
  await browser.runtime.sendMessage({
    type: "toggleSiteList",
    listKey: "burn_on_close_hosts",
    host: currentHost,
  });
  showToast(`Updated burn-on-close for ${currentHost}`);
  refresh();
});

document.getElementById("btn-canvas").addEventListener("click", async () => {
  await browser.runtime.sendMessage({
    type: "toggleSiteList",
    listKey: "canvas_noise_hosts",
    host: currentHost,
  });
  showToast(`Updated canvas noise for ${currentHost}`);
  refresh();
});

document.getElementById("ua-global").addEventListener("change", async (e) => {
  await browser.runtime.sendMessage({
    type: "updateConfig",
    patch: { ua_global: e.target.value },
  });
  showToast("Global UA updated");
  refresh();
});

document.getElementById("ua-site").addEventListener("change", async (e) => {
  await browser.runtime.sendMessage({
    type: "setSiteUa",
    host: currentHost,
    profileId: e.target.value,
  });
  showToast(`UA rule saved for ${currentHost}`);
  refresh();
});

document.getElementById("btn-cache").addEventListener("click", async () => {
  const btn = document.getElementById("btn-cache");
  btn.disabled = true;
  await browser.runtime.sendMessage({ type: "clearCache" });
  btn.disabled = false;
  showToast("Cache cleared & tab reloaded");
});

document.getElementById("btn-wipe").addEventListener("click", async () => {
  if (!currentHost) return;
  const btn = document.getElementById("btn-wipe");
  btn.disabled = true;
  await browser.runtime.sendMessage({ type: "wipeSite", host: currentHost });
  btn.disabled = false;
  showToast(`Wiped cookies & storage for ${currentHost}`);
});

refresh();
setInterval(refresh, 2500);
