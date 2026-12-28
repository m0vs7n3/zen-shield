import test, { describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  SHIELD_EXT,
  readText,
  createHarness,
  FakeClock,
} from "./harness.mjs";

const POPUP_HTML = path.join(SHIELD_EXT, "popup.html");
const POPUP_JS = path.join(SHIELD_EXT, "popup.js");

const DEFAULT_CONFIG = {
  enabled: true,
  heuristic_enabled: true,
  lan_guard_enabled: true,
  url_cleaner_enabled: true,
  referer_trim_enabled: true,
  gpc_enabled: true,
  strict_block_learned: false,
  allowlist_hosts: [],
  burn_on_close_hosts: [],
};

function makeState(over = {}) {
  return {
    ready: true,
    error: null,
    host: "example.com",
    isHttp: true,
    paused: false,
    burnOnClose: false,
    config: { ...DEFAULT_CONFIG, ...(over.config || {}) },
    stats: { blocked: 3, cookieblocked: 1, urlsCleaned: 2, learnedTrackers: 4 },
    domains: [{ domain: "tracker.test", state: "auto", seenSites: 2 }],
    ...over,
    ...(over.config ? { config: { ...DEFAULT_CONFIG, ...over.config } } : {}),
  };
}

async function withPopup({ handler, state, clock, tabs, initialState } = {}) {
  const current =
    initialState !== undefined ? initialState : state !== undefined ? state : makeState();
  const messages = [];
  const harnessOpts = {
    runtimeMessageHandler: async (msg) => {
      messages.push(msg);
      if (handler) {
        const custom = await handler(msg, current);
        if (custom !== undefined) return custom;
      }
      if (msg.type === "getState") {
        return { ok: true, data: current };
      }
      if (msg.type === "retry") {
        return { ok: true, data: current };
      }
      if (msg.type === "updateConfig") {
        current.config = { ...current.config, ...(msg.patch || {}) };
        return { ok: true, data: { config: current.config } };
      }
      if (msg.type === "setDomainOverride") {
        current.domains = current.domains.map((d) =>
          d.domain === msg.domain ? { ...d, state: msg.state } : d
        );
        return { ok: true, data: { domains: current.domains } };
      }
      if (msg.type === "site") {
        if (msg.action === "pause") current.paused = true;
        if (msg.action === "resume") current.paused = false;
        return { ok: true, data: { ok: true } };
      }
      return { ok: true, data: {} };
    },
  };
  if (clock) harnessOpts.clock = clock;
  if (tabs) harnessOpts.tabs = tabs;
  const h = createHarness(harnessOpts);
  await h.loadPopup(SHIELD_EXT);
  return { h, messages, state: current };
}

describe("zen-shield popup: state rendering and lifecycle", () => {
  test("renders ready state with protected pill, host, stats and controls", async () => {
    const { h } = await withPopup();
    assert.equal(h.errors.length, 0, `popup errors: ${h.errors.map(String).join("; ")}`);
    const text = h.visibleText();
    assert.match(h.visibleText(h.$("status-text") || h.document.body), /Protected/);
    assert.equal(h.$("site-host").textContent, "example.com");
    assert.equal(h.$("stat-blocked").textContent, "3");
    assert.equal(h.$("stat-cookieblocked").textContent, "1");
    assert.equal(h.$("stat-urls").textContent, "2");
    assert.equal(h.$("stat-learned").textContent, "4");
    assert.equal(h.$("loading-card").hidden, true);
    assert.equal(h.$("error-banner").hidden, true);
    assert.equal(h.$("content").hidden, false);
    const pause = h.buttonByText(/Pause on this site/i);
    assert.ok(pause, "pause control present");
    assert.equal(pause.disabled, false);
    assert.ok(!/0 content scripts|script(s)? active/i.test(text), "no script-count copy");
  });

  test("renders Starting state while waiting for state response", async () => {
    let resolveState;
    const { h } = await withPopup({
      handler: (msg) => {
        if (msg.type === "getState") {
          return new Promise((resolve) => {
            resolveState = () => resolve({ ok: true, data: makeState() });
          });
        }
        return undefined;
      },
    });
    await h.flush();
    const initialText = h.visibleText();
    assert.match(initialText, /Starting…?|Starting\.\.\./);
    assert.equal(h.$("loading-card").hidden, false, "loading card visible");
    assert.equal(h.$("content").hidden, true, "content hidden while loading");
    assert.ok(resolveState, "getState is pending");
    resolveState();
    await h.flush();
    assert.match(h.$("status-text").textContent, /Protected/);
    assert.equal(h.$("loading-card").hidden, true);
  });

  test("renders Protection unavailable + Retry on error, Retry re-fetches state", async () => {
    let ready = false;
    const { h, messages } = await withPopup({
      state: makeState({ ready: false, error: "init_failed" }),
      handler: (msg, current) => {
        if (msg.type === "getState") {
          if (!ready) return { ok: true, data: makeState({ ready: false, error: "init_failed" }) };
          return { ok: true, data: makeState({ ready: true }) };
        }
        if (msg.type === "retry") {
          ready = true;
          return { ok: true, data: makeState({ ready: true }) };
        }
        return undefined;
      },
    });
    assert.match(h.$("status-text").textContent, /Protection unavailable/);
    assert.equal(h.$("error-banner").hidden, false, "error banner visible");
    const retry = h.buttonByText(/^Retry$/i);
    assert.ok(retry, "Retry button present");
    assert.equal(retry.disabled, false);
    h.click(retry);
    await h.flush();
    await h.flush();
    assert.ok(messages.some((m) => m.type === "retry"), "retry message sent");
    assert.match(h.$("status-text").textContent, /Protected/);
    assert.equal(h.$("error-banner").hidden, true, "error banner hidden after recovery");
    assert.equal(h.errors.length, 0, `popup errors: ${h.errors.map(String).join("; ")}`);
  });

  test("shows error state for failed retry without throwing", async () => {
    const { h } = await withPopup({
      state: makeState({ ready: false, error: "init_failed" }),
      handler: (msg) => {
        if (msg.type === "getState") {
          return { ok: true, data: makeState({ ready: false, error: "init_failed" }) };
        }
        if (msg.type === "retry") {
          return { ok: false, error: { code: "init_failed", message: "still broken" } };
        }
        return undefined;
      },
    });
    h.click(h.buttonByText(/^Retry$/i));
    await h.flush();
    assert.match(h.$("status-text").textContent, /Protection unavailable/);
    assert.equal(h.$("error-banner").hidden, false);
    assert.equal(h.errors.length, 0);
  });

  test("renders Internal page state with site controls disabled", async () => {
    const { h } = await withPopup({
      state: makeState({ host: "", isHttp: false, paused: false }),
    });
    assert.match(h.$("site-host").textContent, /Internal page/);
    const pause = h.buttonByText(/Pause on this site/i);
    assert.ok(pause, "pause button still present");
    assert.equal(pause.disabled, true, "pause disabled on internal page");
    const wipe = h.buttonByText(/Clear site data/i);
    assert.ok(wipe, "wipe button present");
    assert.equal(wipe.disabled, true, "wipe disabled on internal page");
  });
});

describe("zen-shield popup: actions", () => {
  test("pause/resume button text and site messages toggle", async () => {
    const { h, messages } = await withPopup();
    let pause = h.buttonByText(/Pause on this site/i);
    assert.ok(pause);
    h.click(pause);
    await h.flush();
    await h.flush();
    assert.ok(
      messages.some((m) => m.type === "site" && m.host === "example.com" && m.action === "pause"),
      "pause message sent"
    );
    const resume = h.buttonByText(/Resume on this site/i);
    assert.ok(resume, "button text switches to Resume on this site");
    assert.equal(h.$("pause-btn").textContent, "Resume on this site");
    h.click(resume);
    await h.flush();
    await h.flush();
    assert.ok(
      messages.some((m) => m.type === "site" && m.host === "example.com" && m.action === "resume"),
      "resume message sent"
    );
    pause = h.buttonByText(/Pause on this site/i);
    assert.ok(pause, "button text switches back to Pause on this site");
    assert.equal(h.errors.length, 0);
  });

  test("wipe requires explicit confirm, then sends site wipe and shows failure if not ok", async () => {
    let wipeCalls = 0;
    const { h, messages } = await withPopup({
      handler: (msg) => {
        if (msg.type === "site" && msg.action === "wipe") {
          wipeCalls++;
          return { ok: false, error: { code: "wipe_failed", message: "browsingData failed" } };
        }
        return undefined;
      },
    });
    const wipeBtn = h.buttonByText(/^Clear site data$/i);
    assert.ok(wipeBtn, "wipe button present");
    h.click(wipeBtn);
    await h.flush();
    assert.equal(wipeCalls, 0, "wipe must not fire before confirmation");
    assert.ok(!messages.some((m) => m.type === "site" && m.action === "wipe"), "no wipe message before confirm");

    // Confirmation copy + confirm control must be visible/accessible.
    const confirmText = h.visibleText();
    assert.match(confirmText, /Clear cookies and storage for example\.com/i);
    assert.match(confirmText, /signed out/i);
    const confirmBtn = h.buttonByText(/^Clear data$/i) || h.$("wipe-confirm-btn");
    assert.ok(confirmBtn, "confirm button visible");
    h.click(confirmBtn);
    await h.flush();
    await h.flush();
    assert.equal(wipeCalls, 1, "wipe sent after confirm");
    assert.ok(
      messages.some((m) => m.type === "site" && m.host === "example.com" && m.action === "wipe"),
      "wipe site message sent"
    );
    const footerText = h.$("footer-status").textContent;
    assert.match(footerText, /couldn't clear site data|could not clear|failed|try again/i, "friendly failure shown");
    assert.ok(!/^Cleared site data/i.test(footerText), "must not show success toast on failure");
    assert.equal(h.errors.length, 0);
  });

  test("wipe cancel does not send wipe; successful confirm sends wipe and shows success toast", async () => {
    const { h, messages } = await withPopup();
    h.click(h.buttonByText(/^Clear site data$/i));
    await h.flush();
    const cancel = h.buttonByText(/^Cancel$/i);
    if (cancel) {
      h.click(cancel);
      await h.flush();
      assert.ok(!messages.some((m) => m.type === "site" && m.action === "wipe"), "cancelled wipe not sent");
      assert.equal(h.$("wipe-confirm").hidden, true, "confirm box hidden after cancel");
    }
    h.click(h.buttonByText(/^Clear site data$/i));
    await h.flush();
    const confirm = h.buttonByText(/^Clear data$/i) || h.$("wipe-confirm-btn");
    assert.ok(confirm, "confirm button available");
    h.click(confirm);
    await h.flush();
    await h.flush();
    const wipeMsgs = messages.filter((m) => m.type === "site" && m.action === "wipe");
    assert.equal(wipeMsgs.length, 1, "one wipe message");
    const footerText = h.$("footer-status").textContent;
    assert.match(footerText, /Cleared site data|site data cleared/i);
    assert.equal(h.errors.length, 0);
  });

  test("module toggles send updateConfig patches for every contract boolean", async () => {
    const { h, messages } = await withPopup();
    const keys = [
      "enabled",
      "heuristic_enabled",
      "lan_guard_enabled",
      "url_cleaner_enabled",
      "referer_trim_enabled",
      "gpc_enabled",
      "strict_block_learned",
    ];
    for (const key of keys) {
      const input =
        h.$("toggle-" + key) ||
        h.document.querySelector(`[data-config-key="${key}"]`) ||
        h.document.querySelector(`[data-toggle-row="${key}"] input`);
      assert.ok(input, `toggle control exists for ${key}`);
      const before = input.checked;
      h.setChecked(input, !before);
      await h.flush();
      await h.flush();
      const call = messages.filter((m) => m.type === "updateConfig").at(-1);
      assert.ok(call, `updateConfig sent for ${key}`);
      assert.equal(call.patch[key], !before, `patch carries ${key}`);
    }
    assert.equal(h.errors.length, 0, `popup errors: ${h.errors.map(String).join("; ")}`);
  });

  test("domain override segmented control sends setDomainOverride with text labels (no A/C/B)", async () => {
    const { h, messages } = await withPopup();
    const item = [...h.document.querySelectorAll("li")].find((li) => li.textContent.includes("tracker.test"));
    assert.ok(item, "domain row rendered");
    const buttons = item.querySelectorAll("button");
    const labels = buttons.map((b) => b.textContent.trim()).sort();
    assert.deepEqual(labels, ["Allow", "Auto", "Block", "Block cookies"]);
    assert.ok(!buttons.some((b) => /^[ACB]$/.test(b.textContent.trim())), "no legacy A/C/B labels");

    const states = [
      ["Block cookies", "cookieblock"],
      ["Block", "block"],
      ["Auto", "auto"],
      ["Allow", "allow"],
    ];
    for (const [label, state] of states) {
      const btn = item.querySelectorAll("button").find((b) => b.textContent.trim() === label);
      assert.ok(btn, `button ${label} present`);
      h.click(btn);
      await h.flush();
      await h.flush();
      const call = messages.filter((m) => m.type === "setDomainOverride").at(-1);
      assert.ok(call, `setDomainOverride sent for ${state}`);
      assert.equal(call.domain, "tracker.test");
      assert.equal(call.state, state);
    }
    assert.equal(h.errors.length, 0);
  });

  test("Clear cache button sends site clearCache message", async () => {
    const { h, messages } = await withPopup();
    const btn = h.buttonByText(/Clear cache/i);
    assert.ok(btn, "clear cache control present");
    h.click(btn);
    await h.flush();
    await h.flush();
    assert.ok(
      messages.some((m) => m.type === "site" && (m.host === "example.com" || m.host === "") && m.action === "clearCache"),
      "clearCache message sent"
    );
    assert.match(h.$("footer-status").textContent, /cache cleared/i);
  });

  test("background refresh does not steal focus from an active control", async () => {
    let stateObj = makeState();
    const { h } = await withPopup({
      initialState: stateObj,
      handler: (msg) => {
        if (msg.type === "getState") return { ok: true, data: stateObj };
        return undefined;
      },
    });
    const toggle = h.$("toggle-gpc_enabled") || h.document.querySelector('[data-config-key="gpc_enabled"]');
    assert.ok(toggle, "toggle present");
    toggle.focus();
    assert.equal(h.document.activeElement, toggle, "control focused");
    stateObj = makeState({
      domains: [{ domain: "newly-seen.test", state: "block", seenSites: 1 }],
    });
    await h.fireStorageChanged({ config: { ...stateObj.config } });
    h.clock.tick(200);
    await h.flush();
    assert.equal(h.document.activeElement, toggle, "focus not stolen by refresh");
    toggle.blur();
    h.clock.tick(10);
    await h.flush();
    assert.ok(
      [...h.document.querySelectorAll("li")].some((li) => li.textContent.includes("newly-seen.test")),
      "deferred render applied after focus leaves"
    );
    assert.equal(h.errors.length, 0);
  });

  test("no polling timers; only toast timers are scheduled", async () => {
    const clock = new FakeClock();
    const { h, messages } = await withPopup({ clock });
    await h.flush();
    const initialCalls = messages.filter((m) => m.type === "getState").length;
    assert.equal(clock.created.filter((t) => t.type === "interval").length, 0, "no setInterval");
    clock.tick(60000);
    await h.flush();
    assert.equal(
      messages.filter((m) => m.type === "getState").length,
      initialCalls,
      "no periodic polling refreshes"
    );
    // Trigger a toast and verify its timer is one-shot and reverts.
    h.click(h.buttonByText(/Clear cache/i));
    await h.flush();
    const footer = h.$("footer-status");
    assert.match(footer.textContent, /cache cleared/i);
    clock.tick(5000);
    await h.flush();
    assert.doesNotMatch(footer.textContent, /cache cleared/i);
    assert.match(footer.textContent, /Changes save automatically/i);
    const repeatCalls = messages.length;
    clock.tick(60000);
    await h.flush();
    assert.equal(messages.length, repeatCalls, "nothing periodic after toast");
  });
});

describe("zen-shield popup: static cross-checks", () => {
  test("popup.html has no inline script or inline event handlers", () => {
    const html = readText(POPUP_HTML);
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptTags.length >= 1, "popup references external script");
    for (const m of scriptTags) {
      assert.match(m[1], /\bsrc\s*=\s*["'][^"']+["']/i, "script tag must use external src");
      assert.equal(m[2].trim(), "", "script tag must have no inline body");
    }
    assert.ok(!/\son[a-z]+\s*=/i.test(html), "no inline event handler attributes");
    assert.ok(!/<script[^>]*\btype\s*=\s*["']module["']/i.test(html) || true);
  });

  test("all literal popup.js element id references resolve to popup.html ids", () => {
    const html = readText(POPUP_HTML);
    const js = readText(POPUP_JS);
    const ids = [...html.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]);
    const dupes = ids.filter((id, idx) => ids.indexOf(id) !== idx);
    assert.deepEqual([...new Set(dupes)], [], "duplicate HTML ids found");
    const idSet = new Set(ids);
    const refs = new Set();
    for (const m of js.matchAll(/getElementById\(\s*["']([^"']+)["']/g)) refs.add(m[1]);
    for (const m of js.matchAll(/\$\(\s*["']([^"']+)["']\s*\)/g)) refs.add(m[1]);
    for (const m of js.matchAll(/querySelector(?:All)?\(\s*["']#([A-Za-z0-9_-]+)/g)) refs.add(m[1]);
    for (const ref of refs) {
      assert.ok(idSet.has(ref), `popup.js references missing element id: ${ref}`);
    }
    // Interactive controls in HTML must be id-addressable so popup.js can wire them.
    const controls = [...html.matchAll(/<(button|input|select|textarea|summary)\b([^>]*)>/gi)];
    for (const [, tag, attrs] of controls) {
      if (tag.toLowerCase() === "summary") continue;
      assert.match(attrs, /\bid\s*=/i, `<${tag}> control missing id: ${attrs.trim()}`);
    }
  });

  test("no UA, canvas noise, or scripts-count references remain in popup assets", () => {
    const js = readText(POPUP_JS);
    const html = readText(POPUP_HTML);
    const css = readText(path.join(SHIELD_EXT, "popup.css"));
    const combined = [js, html, css].join("\n");
    for (const pattern of [
      /ua_global/i,
      /ua_per_domain/i,
      /ua-global/i,
      /ua-site/i,
      /uaProfiles/i,
      /userAgent/i,
      /user-agent/i,
      /\bUA\b/,
      /canvas/i,
      /content scripts/i,
      /dynamicScriptsCount/i,
      /scripts? active/i,
    ]) {
      assert.doesNotMatch(combined, pattern, `removed feature reference: ${pattern}`);
    }
  });

  test("popup uses only polling-free event wiring and toast timers", () => {
    const js = readText(POPUP_JS);
    assert.doesNotMatch(js, /\bsetInterval\s*\(/, "no setInterval");
    assert.doesNotMatch(js, /setTimeout\s*\(\s*refresh\s*,/, "no setTimeout(refresh) polling loop");
    assert.doesNotMatch(js, /setTimeout\s*\(\s*\(\)\s*=>\s*refresh\b/, "no recursive refresh timer");
  });

  test("single aria-live polite footer status and header status role", () => {
    const html = readText(POPUP_HTML);
    const live = [...html.matchAll(/\baria-live\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1].toLowerCase());
    assert.deepEqual(live, ["polite"], "exactly one polite aria-live region");
    assert.match(html, /\brole\s*=\s*["']status["']/i, "status role present");
    assert.match(html, /\bid\s*=\s*["']footer-status["']/i);
  });
});
