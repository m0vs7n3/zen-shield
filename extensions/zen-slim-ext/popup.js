"use strict";

let toastOverride = "";
let toastTimer = null;

function fmtMib(v) {
  if (typeof v !== "number") return "—";
  return v >= 1024 ? `${(v / 1024).toFixed(2)} GiB` : `${Math.round(v)} MiB`;
}

function showToast(text) {
  toastOverride = text;
  const footer = document.getElementById("footer");
  footer.textContent = text;
  footer.className = "toast-ok";
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastOverride = "";
    footer.className = "";
    refresh();
  }, 2600);
}

function setPill(ok, text) {
  const pill = document.getElementById("host-status");
  pill.className = ok ? "pill ok" : "pill";
  pill.textContent = "";
  const dot = document.createElement("i");
  dot.className = "dot";
  const span = document.createElement("span");
  span.textContent = text;
  pill.appendChild(dot);
  pill.appendChild(span);
}

function setInputIfIdle(id, value) {
  const el = document.getElementById(id);
  if (document.activeElement === el) return;
  el.value = value;
}

async function refresh() {
  const st = await browser.runtime.sendMessage({ type: "getState" });
  if (st.hostConnected && st.hasEngine) {
    setPill(true, "Rust + Gecko Engine");
  } else if (st.hostConnected) {
    setPill(true, "Rust host connected");
  } else {
    setPill(false, "JS fallback mode");
  }

  document.getElementById("enabled").checked = Boolean(st.config.enabled);
  const pss = st.memory ? st.memory.zen_pss_mib : null;
  document.getElementById("pss").textContent = pss !== null ? fmtMib(pss) : "—";
  document.getElementById("procs").textContent = st.memory
    ? String(st.memory.zen_procs)
    : "—";
  document.getElementById("tabs").textContent =
    `${st.counts.live} / ${st.counts.frozen}`;

  // Update RAM headroom gauge
  const soft = Number(st.config.soft_minimize_mib) || 0;
  const ceiling = Number(st.config.pss_ceiling_mib) || 0;
  const maxScale = ceiling > 0 ? ceiling : soft > 0 ? soft * 1.3 : 1600;
  const fill = document.getElementById("gauge-fill");
  const marker = document.getElementById("gauge-soft");
  const gState = document.getElementById("gauge-state");
  const gTarget = document.getElementById("gauge-target");

  if (typeof pss === "number" && maxScale > 0) {
    const pct = Math.max(2, Math.min(100, (pss / maxScale) * 100));
    fill.style.width = `${pct.toFixed(1)}%`;
    if (ceiling > 0 && pss > ceiling) {
      fill.className = "gauge-fill crit";
      gState.textContent = "Over hard ceiling";
    } else if (soft > 0 && pss >= soft) {
      fill.className = "gauge-fill warn";
      gState.textContent = "Soft compact threshold";
    } else {
      fill.className = "gauge-fill";
      gState.textContent = "Healthy headroom";
    }
    gTarget.textContent =
      ceiling > 0 ? `${fmtMib(pss)} / ${fmtMib(ceiling)}` : `${fmtMib(pss)}`;
  } else {
    fill.style.width = "0%";
    fill.className = "gauge-fill";
    gState.textContent = "Measuring memory headroom...";
    gTarget.textContent = ceiling > 0 ? `ceiling ${fmtMib(ceiling)}` : "—";
  }

  if (soft > 0 && ceiling > soft) {
    marker.hidden = false;
    marker.style.left = `${((soft / ceiling) * 100).toFixed(1)}%`;
  } else {
    marker.hidden = true;
  }

  setInputIfIdle("soft-minimize", st.config.soft_minimize_mib);
  setInputIfIdle("pss-ceiling", st.config.pss_ceiling_mib);
  setInputIfIdle("active-idle", st.config.active_ws_idle_secs);
  setInputIfIdle("hidden-idle", st.config.hidden_ws_idle_secs);
  document.getElementById("protect-pinned").checked = Boolean(
    st.config.protect_pinned
  );

  const compactBtn = document.getElementById("compact-now");
  compactBtn.disabled = !st.hasEngine;

  const topSec = document.getElementById("top-tabs-section");
  const topList = document.getElementById("top-tabs-list");
  topList.textContent = "";
  if (Array.isArray(st.topTabs) && st.topTabs.length > 0) {
    topSec.hidden = false;
    document.getElementById("top-count").textContent = String(st.topTabs.length);
    const maxTabPss = Math.max(1, ...st.topTabs.map((t) => Number(t.pss_mib) || 0));
    for (const tab of st.topTabs) {
      const li = document.createElement("li");
      const bar = document.createElement("span");
      bar.className = "bar";
      const pct = Math.max(4, Math.min(100, ((Number(tab.pss_mib) || 0) / maxTabPss) * 100));
      bar.style.width = `${pct.toFixed(1)}%`;

      const nameSpan = document.createElement("span");
      nameSpan.className = "tab-name";
      const label = tab.title || tab.url || `Tab #${tab.id}`;
      nameSpan.textContent = label;
      nameSpan.title = label;

      const pssSpan = document.createElement("span");
      pssSpan.className = "tab-pss";
      pssSpan.textContent = fmtMib(tab.pss_mib);

      li.appendChild(bar);
      li.appendChild(nameSpan);
      li.appendChild(pssSpan);
      topList.appendChild(li);
    }
  } else {
    topSec.hidden = true;
  }

  if (!toastOverride) {
    const reason = st.decision ? st.decision.reason : "idle";
    const footer = document.getElementById("footer");
    footer.className = "";
    footer.textContent =
      `Compacted: ${st.totalMinimized} · Discarded: ${st.totalDiscarded} · ${reason}`;
  }
}

document.getElementById("enabled").addEventListener("change", async (e) => {
  await browser.runtime.sendMessage({
    type: "updateConfig",
    patch: { enabled: e.target.checked },
  });
  showToast(e.target.checked ? "Auto supervisor enabled ✓" : "Auto supervisor paused");
  setTimeout(refresh, 250);
});

document.getElementById("compact-now").addEventListener("click", async () => {
  const btn = document.getElementById("compact-now");
  btn.disabled = true;
  btn.textContent = "Compacting...";
  const resp = await browser.runtime.sendMessage({ type: "compactNow" });
  btn.textContent = "Compact RAM (Zero-Loss)";
  btn.disabled = false;
  const ms = resp?.res?.elapsed_ms;
  showToast(typeof ms === "number" ? `Compacted in ${ms}ms ✓` : "Compacted ✓");
  setTimeout(refresh, 350);
});

document.getElementById("freeze-hidden").addEventListener("click", async () => {
  const resp = await browser.runtime.sendMessage({ type: "freezeHidden" });
  const n = Number(resp?.count) || 0;
  showToast(n > 0 ? `Froze ${n} hidden tab${n === 1 ? "" : "s"} ✓` : "No hidden tabs to freeze");
  setTimeout(refresh, 350);
});

document.getElementById("freeze-all").addEventListener("click", async () => {
  const resp = await browser.runtime.sendMessage({ type: "freezeAll" });
  const n = Number(resp?.count) || 0;
  showToast(n > 0 ? `Froze ${n} background tab${n === 1 ? "" : "s"} ✓` : "No background tabs to freeze");
  setTimeout(refresh, 350);
});

document.getElementById("save").addEventListener("click", async () => {
  await browser.runtime.sendMessage({
    type: "updateConfig",
    patch: {
      soft_minimize_mib:
        Number(document.getElementById("soft-minimize").value) || 0,
      pss_ceiling_mib: Number(document.getElementById("pss-ceiling").value) || 0,
      active_ws_idle_secs:
        Number(document.getElementById("active-idle").value) || 300,
      hidden_ws_idle_secs:
        Number(document.getElementById("hidden-idle").value) || 120,
      protect_pinned: document.getElementById("protect-pinned").checked,
    },
  });
  showToast("Saved ✓");
  setTimeout(refresh, 350);
});

refresh();
setInterval(refresh, 2000);
