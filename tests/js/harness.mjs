// Dependency-free test harness for the zen-shield / zen-slim extensions.
// Provides a vm loader with a configurable fake `browser` API, a tiny DOM
// implementation (parsed from the real popup HTML), a deterministic fake
// clock, and a fake WASM/protocol backend so background.js can be exercised
// without a browser or a compiled wasm module.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { setImmediate as hostSetImmediate } from "node:timers/promises";
import { webcrypto } from "node:crypto";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const SHIELD_EXT = path.join(REPO, "extensions/zen-shield-ext");
export const SLIM_EXT = path.join(REPO, "extensions/zen-slim-ext");
export const SLIM_POWER_EXT = path.join(REPO, "extensions/zen-slim-power-ext");

function withRealTimeout(promise, ms, label) {
  if (!ms) return Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      reject(new Error(`test timeout waiting for ${label} after ${ms}ms (real)`));
    }, ms);
    Promise.resolve(promise).then(
      (v) => { globalThis.clearTimeout(timer); resolve(v); },
      (e) => { globalThis.clearTimeout(timer); reject(e); }
    );
  });
}

export function clone(v) {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v));
}

export function readText(file) {
  return fs.readFileSync(file, "utf8");
}

export function readJson(file) {
  return JSON.parse(readText(file));
}

export function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full));
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// Fake clock
// ---------------------------------------------------------------------------
export class FakeClock {
  constructor(start = 1_700_000_000_000) {
    this.now = start;
    this._timers = new Map();
    this._nextId = 1;
    this.created = [];
    this.errors = [];
    this.cleared = [];
  }
  setTimeout(fn, delay = 0, ...args) {
    const id = this._nextId++;
    const ms = Math.max(0, Number(delay) || 0);
    const timer = { id, fn, args, at: this.now + ms, interval: null, delay: ms, type: "timeout" };
    this._timers.set(id, timer);
    this.created.push({ id, delay: ms, type: "timeout" });
    return id;
  }
  setInterval(fn, delay = 0, ...args) {
    const id = this._nextId++;
    const ms = Math.max(1, Number(delay) || 1);
    const timer = { id, fn, args, at: this.now + ms, interval: ms, delay: ms, type: "interval" };
    this._timers.set(id, timer);
    this.created.push({ id, delay: ms, type: "interval" });
    return id;
  }
  clearTimeout(id) {
    if (this._timers.has(id)) this.cleared.push(id);
    this._timers.delete(id);
  }
  clearInterval(id) {
    if (this._timers.has(id)) this.cleared.push(id);
    this._timers.delete(id);
  }
  pending() {
    return [...this._timers.values()].map((t) => ({
      id: t.id,
      type: t.type,
      at: t.at,
      delay: t.delay,
      in: t.at - this.now,
    }));
  }
  hasPending(type) {
    return [...this._timers.values()].some((t) => !type || t.type === type);
  }
  tick(ms = 0) {
    const end = this.now + Math.max(0, Number(ms) || 0);
    let guard = 0;
    for (;;) {
      let next = null;
      for (const t of this._timers.values()) {
        if (t.at > end) continue;
        if (!next || t.at < next.at || (t.at === next.at && t.id < next.id)) next = t;
      }
      if (!next) break;
      this.now = next.at;
      if (next.interval != null) next.at = this.now + next.interval;
      else this._timers.delete(next.id);
      try {
        const ret = next.fn(...next.args);
        if (ret && typeof ret.then === "function") {
          ret.catch((e) => this.errors.push(e));
        }
      } catch (e) {
        this.errors.push(e);
      }
      if (++guard > 100000) throw new Error("fake clock runaway (infinite timer loop?)");
    }
    this.now = end;
    return this;
  }
  clearAll() {
    this._timers.clear();
  }
}

// ---------------------------------------------------------------------------
// Fake WASM / core protocol backend
// ---------------------------------------------------------------------------
export function defaultCoreResponse(req, h) {
  const stats = () => {
    const base = {
      blocked_lan: 0,
      blocked_dns_rebind: 0,
      blocked_cname: 0,
      blocked_trackers: 0,
      cookieblocked: 0,
      urls_cleaned: 0,
      params_stripped: 0,
      referers_trimmed: 0,
      learned_trackers: 0,
    };
    const custom = typeof h.coreStats === "function" ? h.coreStats() : h.coreStats;
    return { ...base, ...(custom || {}) };
  };
  const domains = () => {
    const d = typeof h.coreDomains === "function" ? h.coreDomains() : h.coreDomains;
    return Array.isArray(d) ? d : [];
  };
  switch (req && req.cmd) {
    case "init":
      return { ok: true, version: "test" };
    case "get_state":
      return { ok: true, stats: stats(), domain_statuses: domains(), ua_profiles: [] };
    case "export_state":
      return { ok: true, snapshot: h.coreSnapshot || { v: 1, state: "test-snapshot" } };
    case "update_config":
    case "set_config":
      return { ok: true };
    case "on_before_request":
      return { ok: true, before_request: {} };
    case "on_before_send_headers":
      return { ok: true, header_decision: {} };
    case "on_headers_received":
      return { ok: true, header_decision: {} };
    case "on_dns_resolved":
      return { ok: true, before_request: {} };
    case "set_domain_override":
      return { ok: true, stats: stats(), domain_statuses: domains() };
    case "clean_url":
      return { ok: true, cleaned_url: req.url };
    default:
      return { ok: true };
  }
}

function createFakeWasm(h) {
  const HostMemory = globalThis.WebAssembly.Memory;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const memory = new HostMemory({ initial: 32, maximum: 1024 });
  let next = 1024;
  const allocs = new Map();

  function ensure(bytes) {
    const needed = next + bytes + 8;
    if (needed > memory.buffer.byteLength) {
      const pages = Math.ceil((needed - memory.buffer.byteLength) / 65536);
      memory.grow(pages);
    }
  }

  const exports = {
    memory,
    alloc(len) {
      len = Number(len) >>> 0;
      if (len === 0) return 0;
      ensure(len);
      const ptr = next;
      next += len;
      next = (next + 7) & ~7;
      allocs.set(ptr, len);
      h.wasmAllocs.push({ ptr, len });
      return ptr;
    },
    dealloc(ptr, len) {
      h.wasmDeallocs.push({ ptr: Number(ptr), len: Number(len) });
      allocs.delete(Number(ptr));
    },
    shield_call(ptr, len) {
      len = Number(len) >>> 0;
      // Allow tests to force an arbitrary packed (ptr,len) return value.
      if (typeof h.wasmControl.shieldCallOverride === "function") {
        const override = h.wasmControl.shieldCallOverride(ptr, len, h);
        h.wasmResponses.push({ inPtr: Number(ptr), inLen: len, override });
        if (override && typeof override === "object" && "raw" in override) {
          const rawBig = BigInt(override.raw);
          const rawPtr = Number((rawBig >> 32n) & 0xffffffffn);
          const rawLen = Number(rawBig & 0xffffffffn);
          h.wasmResponses[h.wasmResponses.length - 1].outPtr = rawPtr;
          h.wasmResponses[h.wasmResponses.length - 1].outLen = rawLen;
          return rawBig;
        }
        if (typeof override === "bigint" || typeof override === "number") return BigInt(override);
      }
      const inView = new Uint8Array(memory.buffer, ptr, len);
      const text = decoder.decode(inView);
      let req;
      try {
        req = JSON.parse(text);
      } catch (e) {
        req = { __malformedRequest: String(e), raw: text };
      }
      h.wasmCalls.push(req);
      let resp;
      if (typeof h.coreHandler === "function") {
        resp = h.coreHandler(req, h.wasmCalls.length - 1, h);
      } else {
        resp = defaultCoreResponse(req, h);
      }
      if (typeof resp === "function") resp = resp(req, h);
      if (resp === undefined) resp = { ok: true };

      let rawText;
      if (h.wasmControl.rawResponse !== undefined && h.wasmControl.rawResponse !== null) {
        rawText = h.wasmControl.rawResponse;
        h.wasmControl.rawResponse = null;
      } else {
        rawText = typeof resp === "string" ? resp : JSON.stringify(resp);
      }

      if (h.wasmControl.growOnCall) {
        h.wasmControl.growOnCall = false;
        memory.grow(1);
      }
      const outBytes = encoder.encode(rawText);
      ensure(outBytes.length);
      const outPtr = next;
      next += outBytes.length;
      next = (next + 7) & ~7;
      new Uint8Array(memory.buffer, outPtr, outBytes.length).set(outBytes);
      h.wasmResponses.push({
        inPtr: Number(ptr),
        inLen: len,
        outPtr,
        outLen: outBytes.length,
        raw: rawText,
      });
      return (BigInt(outPtr) << 32n) | BigInt(outBytes.length);
    },
  };
  return exports;
}

// ---------------------------------------------------------------------------
// Tiny DOM
// ---------------------------------------------------------------------------
const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
  "param", "source", "track", "wbr",
]);
const RAW_TEXT_TAGS = new Set(["script", "style"]);

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)));
}

function parseAttributes(attrText) {
  const attrs = {};
  const re = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrText || ""))) {
    const name = m[1].toLowerCase();
    let val = m[2] ?? m[3] ?? m[4];
    if (val === undefined) val = "";
    attrs[name] = decodeEntities(val);
  }
  return attrs;
}

function splitSelectorList(sel) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of sel) {
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseCompound(part) {
  // supports tag, #id, .class, [attr], [attr=v], :pseudo(...)
  const comp = { tag: null, id: null, classes: [], attrs: [], pseudos: [] };
  let i = 0;
  const s = part.trim();
  while (i < s.length) {
    const ch = s[i];
    if (ch === "#") {
      let j = i + 1;
      while (j < s.length && /[\w-]/.test(s[j])) j++;
      comp.id = s.slice(i + 1, j);
      i = j;
    } else if (ch === ".") {
      let j = i + 1;
      while (j < s.length && /[\w-]/.test(s[j])) j++;
      comp.classes.push(s.slice(i + 1, j));
      i = j;
    } else if (ch === "[") {
      let depth = 1;
      let j = i + 1;
      while (j < s.length && depth > 0) {
        if (s[j] === "[") depth++;
        else if (s[j] === "]") depth--;
        j++;
      }
      const inner = s.slice(i + 1, j - 1).trim();
      const m = inner.match(/^([\w:-]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?$/);
      if (m) comp.attrs.push({ name: m[1].toLowerCase(), op: m[2] || null, value: m[3] ?? m[4] ?? m[5] ?? null });
      i = j;
    } else if (ch === ":") {
      let j = i + 1;
      if (s[j] === ":") j++;
      let k = j;
      while (k < s.length && /[\w-]/.test(s[k])) k++;
      const name = s.slice(j, k).toLowerCase();
      let arg = null;
      if (s[k] === "(") {
        let depth = 1;
        let p = k + 1;
        while (p < s.length && depth > 0) {
          if (s[p] === "(") depth++;
          else if (s[p] === ")") depth--;
          p++;
        }
        arg = s.slice(k + 1, p - 1);
        k = p;
      }
      comp.pseudos.push({ name, arg });
      i = k;
    } else if (ch === "*") {
      comp.tag = "*";
      i++;
    } else if (/[\w-]/.test(ch)) {
      let j = i;
      while (j < s.length && /[\w-]/.test(s[j])) j++;
      comp.tag = s.slice(i, j).toLowerCase();
      i = j;
    } else {
      i++;
    }
  }
  return comp;
}

function matchCompound(el, comp) {
  if (!el || el.nodeType !== 1) return false;
  if (comp.tag && comp.tag !== "*" && el.tagName.toLowerCase() !== comp.tag) return false;
  if (comp.id && el.id !== comp.id) return false;
  for (const c of comp.classes) if (!el.classList.contains(c)) return false;
  for (const a of comp.attrs) {
    if (!el.hasAttribute(a.name)) return false;
    if (a.op != null) {
      const val = el.getAttribute(a.name) ?? "";
      if (a.op === "=" && val !== a.value) return false;
      if (a.op === "^=" && !val.startsWith(a.value)) return false;
      if (a.op === "$=" && !val.endsWith(a.value)) return false;
      if (a.op === "*=" && !val.includes(a.value)) return false;
      if (a.op === "~=" && !val.split(/\s+/).includes(a.value)) return false;
      if (a.op === "|=" && val !== a.value && !val.startsWith(a.value + "-")) return false;
    }
  }
  for (const p of comp.pseudos) {
    if (p.name === "checked" && !el.checked) return false;
    if (p.name === "disabled" && !el.disabled) return false;
    if (p.name === "enabled" && el.disabled) return false;
    if (p.name === "focus" && el.ownerDocument.activeElement !== el) return false;
    if (p.name === "not" && p.arg) {
      if (matchCompound(el, parseCompound(p.arg))) return false;
    }
    if (p.name === "first-child" && (!el.parentNode || el.parentNode.children[0] !== el)) return false;
    if (p.name === "last-child" && (!el.parentNode || el.parentNode.children.at(-1) !== el)) return false;
  }
  return true;
}

function tokenizeComplexSelector(sel) {
  // split into compound parts and combinators (descendant / >)
  const parts = [];
  let i = 0;
  let cur = "";
  let depth = 0;
  const flush = () => {
    if (cur.trim()) parts.push({ type: "compound", value: cur.trim() });
    cur = "";
  };
  while (i < sel.length) {
    const ch = sel[i];
    if (ch === "(" || ch === "[") depth++;
    if (ch === ")" || ch === "]") depth--;
    if (depth === 0 && /\s/.test(ch)) {
      flush();
      // consume all whitespace and detect >
      let j = i;
      while (j < sel.length && /\s/.test(sel[j])) j++;
      if (sel[j] === ">") {
        parts.push({ type: "combinator", value: ">" });
        i = j + 1;
        while (i < sel.length && /\s/.test(sel[i])) i++;
      } else if (j > i && sel.trim() && sel[j] !== undefined) {
        // only add descendant if previous/next are compounds
        if (parts.length && parts[parts.length - 1].type !== "combinator") {
          parts.push({ type: "combinator", value: " " });
        }
        i = j;
      } else i = j;
    } else if (depth === 0 && ch === ">") {
      flush();
      parts.push({ type: "combinator", value: ">" });
      i++;
      while (i < sel.length && /\s/.test(sel[i])) i++;
    } else {
      cur += ch;
      i++;
    }
  }
  flush();
  // clean dangling leading/trailing combinators
  while (parts.length && parts[0].type === "combinator") parts.shift();
  while (parts.length && parts[parts.length - 1].type === "combinator") parts.pop();
  return parts;
}

function matchComplex(el, parts, index) {
  // match right-to-left
  const part = parts[index];
  if (!matchCompound(el, parseCompound(part.value))) return false;
  if (index === 0) return true;
  const comb = parts[index - 1];
  if (!comb || comb.type !== "combinator") return false;
  if (comb.value === ">") {
    return el.parentNode && el.parentNode.nodeType === 1 && matchComplex(el.parentNode, parts, index - 2);
  }
  // descendant
  let p = el.parentNode;
  while (p && p.nodeType === 1) {
    if (matchComplex(p, parts, index - 2)) return true;
    p = p.parentNode;
  }
  return false;
}

class FakeEventTarget {
  constructor() {
    this._listeners = new Map();
  }
  addEventListener(type, fn, opts) {
    if (typeof fn !== "function") return;
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push({ fn, once: Boolean(opts && opts.once) });
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    this._listeners.set(type, list.filter((l) => l.fn !== fn));
  }
  hasEventListener(type) {
    return (this._listeners.get(type) || []).length > 0;
  }
  _invokeListeners(event) {
    const list = [...(this._listeners.get(event.type) || [])];
    for (const l of list) {
      if (l.once) this.removeEventListener(event.type, l.fn);
      if (event._stopImmediate) break;
      callHandler(l.fn, this, event);
    }
    const inline = this["on" + event.type];
    if (typeof inline === "function" && !event._stopImmediate) callHandler(inline, this, event);
  }
}

function callHandler(fn, thisArg, event) {
  try {
    const ret = fn.call(thisArg, event);
    if (ret && typeof ret.then === "function") {
      ret.catch((e) => {
        if (thisArg && thisArg.ownerDocument && thisArg.ownerDocument._harness) {
          thisArg.ownerDocument._harness.errors.push(e);
        } else if (thisArg && thisArg._harness) thisArg._harness.errors.push(e);
      });
    }
  } catch (e) {
    if (thisArg && thisArg.ownerDocument && thisArg.ownerDocument._harness) {
      thisArg.ownerDocument._harness.errors.push(e);
    } else if (thisArg && thisArg._harness) thisArg._harness.errors.push(e);
    else throw e;
  }
}

function makeEvent(type, init = {}) {
  const ev = {
    type,
    bubbles: init.bubbles !== false,
    cancelable: true,
    defaultPrevented: false,
    target: init.target || null,
    currentTarget: null,
    _stopped: false,
    _stopImmediate: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this._stopped = true; },
    stopImmediatePropagation() { this._stopped = true; this._stopImmediate = true; },
  };
  for (const k of Object.keys(init)) if (!(k in ev)) ev[k] = init[k];
  return ev;
}

class TextNode {
  constructor(text, doc) {
    this.nodeType = 3;
    this.nodeName = "#text";
    this.textContent = String(text);
    this.parentNode = null;
    this.ownerDocument = doc;
  }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
}

class FakeElement extends FakeEventTarget {
  constructor(tag, doc) {
    super();
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.localName = String(tag).toLowerCase();
    this.nodeName = this.tagName;
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this._props = {};
    this.style = makeStyle();
    this.dataset = new Proxy({}, {
      get: (_, prop) => {
        if (typeof prop !== "string") return undefined;
        const attr = "data-" + prop.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
        return this._attrs.has(attr) ? this._attrs.get(attr) : undefined;
      },
      set: (_, prop, val) => {
        const attr = "data-" + String(prop).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
        this._attrs.set(attr, String(val));
        return true;
      },
      ownKeys: () => [...this._attrs.keys()]
        .filter((k) => k.startsWith("data-"))
        .map((k) => k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())),
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, writable: true }),
    });
  }
  get nodeValue() { return null; }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children.at(-1) || null; }
  get nextElementSibling() {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.children;
    return sibs[sibs.indexOf(this) + 1] || null;
  }
  get previousElementSibling() {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.children;
    return sibs[sibs.indexOf(this) - 1] || null;
  }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes.at(-1) || null; }

  get id() { return this.getAttribute("id") || ""; }
  set id(v) { this.setAttribute("id", String(v)); }
  get className() { return this.getAttribute("class") || ""; }
  set className(v) { this.setAttribute("class", String(v)); }
  get title() { return this.getAttribute("title") || ""; }
  set title(v) { this.setAttribute("title", String(v)); }
  get type() { return this.getAttribute("type") || (this.localName === "button" ? "submit" : ""); }
  set type(v) { this.setAttribute("type", String(v)); }
  get name() { return this.getAttribute("name") || ""; }
  set name(v) { this.setAttribute("name", String(v)); }
  get role() { return this.getAttribute("role") || ""; }
  set role(v) { this.setAttribute("role", String(v)); }
  get placeholder() { return this.getAttribute("placeholder") || ""; }
  set placeholder(v) { this.setAttribute("placeholder", String(v)); }
  get href() { return this.getAttribute("href") || ""; }
  set href(v) { this.setAttribute("href", String(v)); }
  get src() { return this.getAttribute("src") || ""; }
  set src(v) { this.setAttribute("src", String(v)); }
  get alt() { return this.getAttribute("alt") || ""; }
  set alt(v) { this.setAttribute("alt", String(v)); }

  get value() {
    if ("value" in this._props) return this._props.value;
    if (this.localName === "select") {
      const opts = this.querySelectorAll("option");
      const sel = opts.find((o) => o.hasAttribute("selected")) || opts[0];
      return sel ? sel.value : "";
    }
    if (this.localName === "textarea") return this.textContent;
    return this.getAttribute("value") || "";
  }
  set value(v) {
    this._props.value = v == null ? "" : String(v);
    if (this.localName === "select") {
      for (const o of this.querySelectorAll("option")) {
        if (o.value === String(v)) o.setAttribute("selected", "");
        else o.removeAttribute("selected");
      }
    }
    if (!(this.localName === "select")) this.setAttribute("value", String(v));
  }
  get checked() {
    if ("checked" in this._props) return Boolean(this._props.checked);
    return this.hasAttribute("checked");
  }
  set checked(v) {
    this._props.checked = Boolean(v);
    if (v) this.setAttribute("checked", "");
    else this.removeAttribute("checked");
  }
  get disabled() {
    if ("disabled" in this._props) return Boolean(this._props.disabled);
    return this.hasAttribute("disabled");
  }
  set disabled(v) {
    this._props.disabled = Boolean(v);
    if (v) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }
  get hidden() {
    if ("hidden" in this._props) return Boolean(this._props.hidden);
    return this.hasAttribute("hidden");
  }
  set hidden(v) {
    this._props.hidden = Boolean(v);
    if (v) this.setAttribute("hidden", "");
    else this.removeAttribute("hidden");
  }
  get open() {
    if ("open" in this._props) return Boolean(this._props.open);
    return this.hasAttribute("open");
  }
  set open(v) {
    this._props.open = Boolean(v);
    if (v) this.setAttribute("open", "");
    else this.removeAttribute("open");
  }
  get ariaPressed() { return this.getAttribute("aria-pressed"); }
  set ariaPressed(v) { this.setAttribute("aria-pressed", String(v)); }
  get ariaLive() { return this.getAttribute("aria-live"); }
  set ariaLive(v) { this.setAttribute("aria-live", String(v)); }
  get tabIndex() { return Number(this.getAttribute("tabindex") ?? 0); }
  set tabIndex(v) { this.setAttribute("tabindex", String(v)); }

  get textContent() {
    return this.childNodes.map((n) => (n.nodeType === 3 ? n.textContent : n.textContent)).join("");
  }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== null && v !== undefined && String(v) !== "") {
      const tn = new TextNode(String(v), this.ownerDocument);
      tn.parentNode = this;
      this.childNodes.push(tn);
    }
  }
  get innerText() { return this.textContent; }
  set innerText(v) { this.textContent = v; }
  get innerHTML() {
    return this.childNodes.map((n) => {
      if (n.nodeType === 3) return n.textContent;
      const attrs = [...n._attrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join("");
      return `<${n.localName}${attrs}>${n.innerHTML}</${n.localName}>`;
    }).join("");
  }
  set innerHTML(html) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    const frag = parseHtmlInto(String(html), this.ownerDocument, this);
    for (const c of [...frag.childNodes]) {
      frag.removeChild(c);
      this.appendChild(c);
    }
  }
  get outerHTML() {
    const attrs = [...this._attrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join("");
    if (VOID_TAGS.has(this.localName)) return `<${this.localName}${attrs}>`;
    return `<${this.localName}${attrs}>${this.innerHTML}</${this.localName}>`;
  }
  get offsetWidth() { return 0; }
  get offsetHeight() { return 0; }
  get scrollWidth() { return 0; }
  get scrollHeight() { return 0; }
  get clientWidth() { return 360; }
  get clientHeight() { return 400; }
  get classList() {
    const el = this;
    const classes = () => el.className.split(/\s+/).filter(Boolean);
    const set = (arr) => { el.className = [...new Set(arr)].join(" "); };
    return {
      add(...cs) { set([...classes(), ...cs]); },
      remove(...cs) { set(classes().filter((c) => !cs.includes(c))); },
      toggle(c, force) {
        const has = classes().includes(c);
        const want = force === undefined ? !has : Boolean(force);
        if (want && !has) set([...classes(), c]);
        if (!want && has) set(classes().filter((x) => x !== c));
        return want;
      },
      contains(c) { return classes().includes(c); },
      replace(a, b) { if (classes().includes(a)) set(classes().map((c) => (c === a ? b : c))); },
      item(i) { return classes()[i] ?? null; },
      get length() { return classes().length; },
      get value() { return el.className; },
      toString() { return el.className; },
      [Symbol.iterator]() { return classes()[Symbol.iterator](); },
    };
  }
  set classList(v) { this.className = String(v); }

  setAttribute(name, value) {
    name = String(name).toLowerCase();
    value = String(value);
    this._attrs.set(name, value);
    if (name === "style") {
      for (const decl of value.split(";")) {
        const [k, ...rest] = decl.split(":");
        if (!k || !rest.length) continue;
        const prop = k.trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.style[prop] = rest.join(":").trim();
      }
    }
  }
  getAttribute(name) {
    name = String(name).toLowerCase();
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }
  hasAttribute(name) { return this._attrs.has(String(name).toLowerCase()); }
  removeAttribute(name) {
    name = String(name).toLowerCase();
    this._attrs.delete(name);
    if (name === "checked") delete this._props.checked;
    if (name === "disabled") delete this._props.disabled;
    if (name === "hidden") delete this._props.hidden;
    if (name === "open") delete this._props.open;
  }
  toggleAttribute(name, force) {
    const has = this.hasAttribute(name);
    const want = force === undefined ? !has : Boolean(force);
    if (want) this.setAttribute(name, "");
    else this.removeAttribute(name);
    return want;
  }
  get attributes() {
    return [...this._attrs.entries()].map(([name, value]) => ({ name, value }));
  }

  appendChild(node) {
    if (!node) return node;
    if (node.nodeType === 11) {
      for (const c of [...node.childNodes]) {
        node.removeChild(c);
        this.appendChild(c);
      }
      return node;
    }
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  insertBefore(node, ref) {
    if (!ref) return this.appendChild(node);
    if (node.parentNode) node.parentNode.removeChild(node);
    const idx = this.childNodes.indexOf(ref);
    node.parentNode = this;
    if (idx < 0) this.childNodes.push(node);
    else this.childNodes.splice(idx, 0, node);
    return node;
  }
  removeChild(node) {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }
  replaceChildren(...nodes) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    for (const n of nodes) {
      if (typeof n === "string") this.appendChild(new TextNode(n, this.ownerDocument));
      else this.appendChild(n);
    }
  }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === "string") this.appendChild(new TextNode(n, this.ownerDocument));
      else this.appendChild(n);
    }
  }
  prepend(...nodes) {
    const first = this.childNodes[0] || null;
    for (const n of nodes) {
      const node = typeof n === "string" ? new TextNode(n, this.ownerDocument) : n;
      if (first) this.insertBefore(node, first);
      else this.appendChild(node);
    }
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }

  contains(node) {
    let n = node;
    while (n) {
      if (n === this) return true;
      n = n.parentNode;
    }
    return false;
  }
  matches(selector) {
    for (const sel of splitSelectorList(selector)) {
      const parts = tokenizeComplexSelector(sel);
      if (!parts.length) continue;
      if (matchComplex(this, parts, parts.length - 1)) return true;
    }
    return false;
  }
  closest(selector) {
    let n = this;
    while (n && n.nodeType === 1) {
      if (n.matches(selector)) return n;
      n = n.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    for (const sel of splitSelectorList(selector)) {
      const parts = tokenizeComplexSelector(sel);
      if (!parts.length) continue;
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (c.nodeType === 1) {
            if (matchComplex(c, parts, parts.length - 1) && !out.includes(c)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
    }
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getElementsByTagName(tag) {
    const t = String(tag).toLowerCase();
    return this.querySelectorAll("*").filter((e) => t === "*" || e.localName === t);
  }
  getElementsByClassName(cls) {
    return this.querySelectorAll("*").filter((e) => e.classList.contains(cls));
  }
  cloneNode(deep = false) {
    const n = new FakeElement(this.localName, this.ownerDocument);
    for (const [k, v] of this._attrs) n.setAttribute(k, v);
    n._props = { ...this._props };
    if (deep) for (const c of this.childNodes) {
      if (c.nodeType === 3) n.appendChild(new TextNode(c.textContent, this.ownerDocument));
      else n.appendChild(c.cloneNode(true));
    }
    return n;
  }
  addEventListener(type, fn, opts) { super.addEventListener(type, fn, opts); }
  dispatchEvent(event) {
    if (typeof event === "string") event = makeEvent(event);
    if (!event.target) event.target = this;
    event.currentTarget = this;
    this._invokeListeners(event);
    if (event.bubbles && !event._stopped && this.parentNode && typeof this.parentNode.dispatchEvent === "function") {
      this.parentNode.dispatchEvent(event);
    }
    return !event.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    if (this.localName === "input" && (this.type === "checkbox" || this.type === "radio")) {
      if (this.type === "checkbox") this.checked = !this.checked;
      else if (this.type === "radio") {
        if (this.ownerDocument) {
          const name = this.name;
          for (const r of this.ownerDocument.querySelectorAll('input[type="radio"]')) {
            if (r === this || (name && r.name === name)) r.checked = r === this;
          }
        } else this.checked = true;
      }
      const clickEv = makeEvent("click", { bubbles: true });
      this.dispatchEvent(clickEv);
      if (!clickEv.defaultPrevented) {
        this.dispatchEvent(makeEvent("input", { bubbles: true }));
        this.dispatchEvent(makeEvent("change", { bubbles: true }));
      }
      return;
    }
    if (this.localName === "label") {
      const control = this.querySelector("input,select,textarea,button");
      const ev = makeEvent("click", { bubbles: true });
      this.dispatchEvent(ev);
      if (control && !ev.defaultPrevented) control.click();
      return;
    }
    this.dispatchEvent(makeEvent("click", { bubbles: true }));
  }
  focus() {
    const prev = this.ownerDocument ? this.ownerDocument.activeElement : null;
    if (prev && prev !== this && prev !== this.ownerDocument.body && typeof prev.blur === "function") {
      prev.blur();
    }
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
    this.dispatchEvent(makeEvent("focus", { bubbles: false }));
    this.dispatchEvent(makeEvent("focusin", { bubbles: true }));
  }
  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
    this.dispatchEvent(makeEvent("blur", { bubbles: false }));
    this.dispatchEvent(makeEvent("focusout", { bubbles: true }));
  }
  select() {}
  setSelectionRange() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 32, right: 100, bottom: 32 }; }
  getContext() { return null; }
}

function makeStyle() {
  const style = {};
  style.setProperty = (name, value) => {
    const prop = String(name).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    style[prop] = String(value);
  };
  style.removeProperty = (name) => {
    const prop = String(name).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    delete style[prop];
  };
  style.getPropertyValue = (name) => {
    const prop = String(name).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    return style[prop] || "";
  };
  return style;
}

function parseHtmlInto(html, doc, container) {
  const stack = [container];
  let i = 0;
  const top = () => stack[stack.length - 1];
  while (i < html.length) {
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html[i] === "<") {
      if (/^<!doctype/i.test(html.slice(i, i + 12))) {
        const end = html.indexOf(">", i);
        i = end < 0 ? html.length : end + 1;
        continue;
      }
      if (html.startsWith("</", i)) {
        const end = html.indexOf(">", i);
        const name = html.slice(i + 2, end).trim().split(/\s+/)[0].toLowerCase();
        i = end < 0 ? html.length : end + 1;
        for (let k = stack.length - 1; k >= 1; k--) {
          if (stack[k].localName === name) {
            stack.length = k;
            break;
          }
        }
        continue;
      }
      // opening tag
      let j = i + 1;
      let quote = null;
      while (j < html.length) {
        const ch = html[j];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === ">") break;
        j++;
      }
      const raw = html.slice(i + 1, j);
      i = j + 1;
      const selfClose = /\/\s*$/.test(raw);
      const inner = selfClose ? raw.replace(/\/\s*$/, "") : raw;
      const m = inner.match(/^([a-zA-Z0-9:-]+)([\s\S]*)$/);
      if (!m) continue;
      const tag = m[1].toLowerCase();
      const attrs = parseAttributes(m[2]);
      const el = new FakeElement(tag, doc);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      top().appendChild(el);
      if (RAW_TEXT_TAGS.has(tag)) {
        const closeRe = new RegExp(`</${tag}\\s*>`, "i");
        const rest = html.slice(i);
        const cm = closeRe.exec(rest);
        if (cm) {
          const text = rest.slice(0, cm.index);
          if (text) el.appendChild(new TextNode(decodeEntities(text), doc));
          i += cm.index + cm[0].length;
        }
      } else if (!selfClose && !VOID_TAGS.has(tag)) {
        stack.push(el);
      }
      continue;
    }
    // text
    const next = html.indexOf("<", i);
    const raw = html.slice(i, next < 0 ? html.length : next);
    i = next < 0 ? html.length : next;
    if (raw) top().appendChild(new TextNode(decodeEntities(raw), doc));
  }
  return container;
}

export function createDom(html = "<!doctype html><html><head></head><body></body></html>") {
  const doc = new FakeEventTarget();
  doc.nodeType = 9;
  doc.ownerDocument = null;
  doc.readyState = "interactive";
  doc._harness = null;

  const root = new FakeElement("#document-fragment", doc);
  root.nodeType = 11;
  parseHtmlInto(html, doc, root);
  const htmlEl = root.querySelector("html") || root;
  doc.documentElement = htmlEl;
  doc.head = htmlEl.querySelector("head") || htmlEl;
  doc.body = htmlEl.querySelector("body") || htmlEl;
  doc.defaultView = null;

  doc.createElement = (tag) => new FakeElement(tag, doc);
  doc.createTextNode = (t) => new TextNode(t, doc);
  doc.createDocumentFragment = () => {
    const frag = new FakeElement("#document-fragment", doc);
    frag.nodeType = 11;
    return frag;
  };
  doc.querySelectorAll = (sel) => htmlEl.querySelectorAll(sel);
  doc.querySelector = (sel) => htmlEl.querySelector(sel);
  doc.getElementById = (id) => htmlEl.querySelectorAll("*").find((e) => e.id === id) || null;
  doc.getElementsByTagName = (t) => htmlEl.getElementsByTagName(t);
  doc.getElementsByClassName = (c) => htmlEl.getElementsByClassName(c);
  doc.activeElement = doc.body || htmlEl;
  doc.hasFocus = () => true;
  doc.execCommand = (cmd) => {
    if (doc._harness) doc._harness.execCommandCalls.push(cmd);
    return true;
  };
  doc.elementFromPoint = () => doc.body;
  doc.addEventListener = FakeEventTarget.prototype.addEventListener.bind(doc);
  doc.removeEventListener = FakeEventTarget.prototype.removeEventListener.bind(doc);
  doc.dispatchEvent = (event) => {
    if (typeof event === "string") event = makeEvent(event);
    if (!event.target) event.target = doc;
    event.currentTarget = doc;
    FakeEventTarget.prototype._invokeListeners.call(doc, event);
    return !event.defaultPrevented;
  };
  doc._invokeListeners = FakeEventTarget.prototype._invokeListeners;
  doc._listeners = new Map();

  // Document-level event delegation helpers for selectors like ".foo" via
  // addEventListener('click', handler) work because bubbles reach element
  // parents; ensure document is the top parent for body children.
  if (doc.body && doc.body !== htmlEl) {
    // body already has parent chain up to html; hook html parent to a fake root
  }
  const rootParent = new FakeEventTarget();
  rootParent.nodeType = 9;
  rootParent.ownerDocument = null;
  doc._rootParent = rootParent;
  // Bubble html -> document: patch html parent to a bridge node? Simpler:
  // attach doc listeners to htmlEl as well.
  htmlEl.parentNode = rootParent;
  rootParent.dispatchEvent = doc.dispatchEvent;
  rootParent._invokeListeners = FakeEventTarget.prototype._invokeListeners;
  rootParent._listeners = doc._listeners;
  rootParent.ownerDocument = doc;
  rootParent.nodeType = 9;
  // Elements' ownerDocument is doc; make doc the parent of html.
  htmlEl.parentNode = doc;
  // document.dispatchEvent expects event target doc; we call doc's _invokeListeners.
  rootParent._listeners = doc._listeners;
  return { document: doc, html: htmlEl };
}

// ---------------------------------------------------------------------------
// Fake browser API
// ---------------------------------------------------------------------------
function eventRegistry(h) {
  return {
    listeners: [],
    addListener(fn) { if (typeof fn === "function" && !this.listeners.includes(fn)) this.listeners.push(fn); },
    removeListener(fn) { this.listeners = this.listeners.filter((f) => f !== fn); },
    hasListener(fn) { return this.listeners.includes(fn); },
  };
}

export function createHarness(options = {}) {
  const extDir = options.extDir || SHIELD_EXT;
  const manifestPath = path.join(extDir, "manifest.json");
  const manifest = options.manifest || (fs.existsSync(manifestPath) ? readJson(manifestPath) : {});
  const clock = options.clock || new FakeClock(options.startTime);
  const harness = {
    clock,
    extDir,
    manifest,
    errors: [],
    fetches: [],
    wasmAllocs: [],
    wasmDeallocs: [],
    wasmCalls: [],
    wasmResponses: [],
    wasmControl: {
      hangFetch: false,
      failFetch: null,
      hangInstantiate: false,
      failInstantiate: null,
      rawResponse: null,
      growOnCall: false,
      shieldCallOverride: null,
      ...(options.wasmControl || {}),
    },
    coreStats: options.coreStats || null,
    coreDomains: options.coreDomains || [],
    coreSnapshot: options.coreSnapshot || null,
    coreHandler: options.coreHandler || null,
    dnsHandler: options.dnsHandler || null,
    browsingDataHandler: options.browsingDataHandler || null,
    confirmValue: options.confirmValue !== undefined ? options.confirmValue : true,
    confirmCalls: [],
    runtimeMessageHandler: options.runtimeMessageHandler || null,
    execCommandCalls: [],
    storageSetCalls: [],
    storageRemoveCalls: [],
    storageGetCalls: [],
    runtimeSendMessageCalls: [],
    runtimeSendMessageListeners: eventRegistry(),
    runtimeOnMessageExternal: eventRegistry(),
    runtimeConnectNativeCalls: [],
    runtimeSendNativeMessageCalls: [],
    nativePorts: [],
    nativeMessagesAll: [],
    externalMessagesAll: [],
    tabsQueryCalls: [],
    tabsDiscardCalls: [],
    tabsReloadCalls: [],
    tabsUpdateCalls: [],
    tabsCreateCalls: [],
    alarmsCreated: [],
    alarmsCleared: [],
    contextMenusCreated: [],
    badgeTextCalls: [],
    badgeColorCalls: [],
    webRequestRegistrations: {},
    dnsCalls: [],
    browsingDataCalls: [],
    popupMessages: [],
    accessedBrowserProps: [],
    queriedTabs: [],
    currentWindowId: options.currentWindowId || 1,
    tabs: clone(options.tabs || []),
    storage: clone(options.storage || options.initialStorage || {}),
    powerExt: options.powerExt || null,
    externalHandlers: options.externalHandlers || {},
    nativeHost: options.nativeHost || null,
    document: null,
    context: null,
  };

  const manifestGeckoId =
    (manifest.browser_specific_settings &&
      manifest.browser_specific_settings.gecko &&
      manifest.browser_specific_settings.gecko.id) ||
    "";
  harness.defaultExternalSender =
    manifestGeckoId === "zen-slim@neonbrowser.org"
      ? { id: "zen-slim-power@neonbrowser.org" }
      : manifestGeckoId === "zen-slim-power@neonbrowser.org"
        ? { id: "zen-slim@neonbrowser.org" }
        : { id: "test-sender@example" };

  // Sorted storage keys helpers -------------------------------------------------
  const storage = harness.storage;

  function storageGet(keys) {
    const out = {};
    const keysList = [];
    if (keys == null) {
      return clone(storage);
    }
    if (typeof keys === "string") keysList.push(keys);
    else if (Array.isArray(keys)) keysList.push(...keys);
    else if (typeof keys === "object") {
      for (const [k, def] of Object.entries(keys)) {
        out[k] = k in storage ? clone(storage[k]) : clone(def);
      }
      return out;
    }
    for (const k of keysList) {
      if (k in storage) out[k] = clone(storage[k]);
    }
    return out;
  }

  function emitStorageChanged(changes, areaName = "local") {
    for (const l of browser.storage.onChanged._listenersRegistered) {
      try {
        const r = l(clone(changes), areaName);
        if (r && typeof r.then === "function") r.catch((e) => harness.errors.push(e));
      } catch (e) {
        harness.errors.push(e);
      }
    }
  }

  async function storageSet(obj) {
    const old = {};
    const changes = {};
    const incoming = clone(obj) || {};
    harness.storageSetCalls.push({ obj: clone(incoming), keys: Object.keys(incoming), at: clock.now });
    for (const [k, v] of Object.entries(incoming)) {
      old[k] = k in storage ? clone(storage[k]) : undefined;
      storage[k] = clone(v);
      changes[k] = { oldValue: old[k], newValue: clone(v) };
    }
    // Defer the event like Firefox does; microtask is enough for tests.
    Promise.resolve().then(() => emitStorageChanged(changes, "local"));
    return undefined;
  }

  async function storageRemove(keys) {
    const ks = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys || {});
    harness.storageRemoveCalls.push(ks);
    const changes = {};
    for (const k of ks) {
      if (k in storage) {
        changes[k] = { oldValue: clone(storage[k]) };
        delete storage[k];
      }
    }
    if (Object.keys(changes).length) Promise.resolve().then(() => emitStorageChanged(changes, "local"));
  }

  // Event registries -------------------------------------------------------------
  const onChanged = { _listenersRegistered: [], addListener(fn) { if (typeof fn === "function" && !this._listenersRegistered.includes(fn)) this._listenersRegistered.push(fn); }, removeListener(fn) { this._listenersRegistered = this._listenersRegistered.filter((f) => f !== fn); }, hasListener(fn) { return this._listenersRegistered.includes(fn); } };
  const tabsOnActivated = eventRegistry(harness);
  const tabsOnUpdated = eventRegistry(harness);
  const tabsOnRemoved = eventRegistry(harness);
  const tabsOnCreated = eventRegistry(harness);
  const alarmOnAlarm = eventRegistry(harness);
  const contextMenuOnClicked = eventRegistry(harness);
  const commandOnCommand = eventRegistry(harness);
  const messageOnMessage = eventRegistry(harness);
  const messageExternal = eventRegistry(harness);
  harness.runtimeOnMessageExternal = messageExternal;

  const webRequest = {};
  for (const evt of ["onBeforeRequest", "onBeforeSendHeaders", "onHeadersReceived", "onBeforeRedirect", "onCompleted", "onErrorOccurred"]) {
    webRequest[evt] = {
      listeners: [],
      registrations: [],
      addListener(fn, filter, extraInfoSpec) {
        this.listeners.push(fn);
        this.registrations.push({ filter, extraInfoSpec });
        harness.webRequestRegistrations[evt] = this.registrations;
      },
      removeListener(fn) { this.listeners = this.listeners.filter((f) => f !== fn); },
      hasListener(fn) { return this.listeners.includes(fn); },
    };
  }

  function makePort(name) {
    const msgListeners = eventRegistry(harness);
    const discListeners = eventRegistry(harness);
    const port = {
      name: name || "zen_slim_host",
      _closed: false,
      _msg: msgListeners,
      _disc: discListeners,
      onMessage: msgListeners,
      onDisconnect: discListeners,
      postMessage(msg) {
        const clean = clone(msg);
        harness.nativeMessagesAll.push(clean);
        harness.nativePorts.push(port);
        if (port._closed) throw new Error("Attempt to postMessage on disconnected port");
        Promise.resolve().then(async () => {
          if (port._closed) return;
          try {
            const handler = harness.nativeHost && (harness.nativeHost.handler || harness.nativeHost.onMessage);
            if (typeof handler !== "function") {
              throw new Error("native host unavailable");
            }
            const resp = await handler(clean, port);
            if (resp === undefined || resp === null) return;
            if (port._closed) return;
            for (const l of [...msgListeners.listeners]) {
              try {
                const r = l(clone(resp));
                if (r && typeof r.then === "function") r.catch((e) => harness.errors.push(e));
              } catch (e) { harness.errors.push(e); }
            }
          } catch (e) {
            port.disconnect(e);
          }
        });
      },
      disconnect(err) {
        if (port._closed) return;
        port._closed = true;
        for (const l of [...discListeners.listeners]) {
          try { l(port); } catch (e) { harness.errors.push(e); }
        }
      },
    };
    return port;
  }

  function dispatchMessageListeners(registry, msg, sender = {}, record = true) {
    const envelope = { msg: clone(msg), sender };
    if (record) harness.runtimeSendMessageCalls.push(envelope);
    const calls = [];
    for (const fn of [...registry.listeners]) {
      calls.push(new Promise((resolve) => {
        let done = false;
        const sendResponse = (r) => {
          if (done) return;
          done = true;
          resolve(r);
        };
        let ret;
        try {
          ret = fn(clone(msg), sender, sendResponse);
        } catch (e) {
          harness.errors.push(e);
          done = true;
          resolve(undefined);
          return;
        }
        if (ret === true) {
          // callback style: resolve when sendResponse is called; allow native
          // host / promise chains to run before giving up.
          hostSetImmediate().then(() => hostSetImmediate()).then(() => {
            if (!done) {
              done = true;
              resolve(undefined);
            }
          });
        } else if (ret && typeof ret.then === "function") {
          ret.then((r) => { done = true; resolve(r); }, (e) => { harness.errors.push(e); done = true; resolve(undefined); });
        } else if (ret !== undefined) {
          done = true;
          resolve(ret);
        } else {
          done = true;
          resolve(undefined);
        }
      }));
    }
    return Promise.all(calls).then((results) => {
      const first = results.find((r) => r !== undefined);
      return clone(first);
    });
  }

  harness.sendMessage = async (msg, sender = {}) => {
    const res = await withRealTimeout(
      dispatchMessageListeners(messageOnMessage, msg, sender, false),
      5000,
      `sendMessage ${msg && msg.type}`
    );
    return clone(res);
  };
  harness.sendExternalMessage = async (msg, sender = harness.defaultExternalSender) => {
    harness.externalMessagesAll.push(clone(msg));
    const res = await withRealTimeout(
      dispatchMessageListeners(messageExternal, msg, sender || {}, false),
      5000,
      `sendExternalMessage ${msg && msg.type}`
    );
    return clone(res);
  };

  const runtime = {
    id: options.extensionId || (manifest.browser_specific_settings && manifest.browser_specific_settings.gecko && manifest.browser_specific_settings.gecko.id) || "test-extension@example",
    getURL(p) { return `moz-extension://test-extension/${String(p).replace(/^\//, "")}`; },
    getManifest() { return manifest; },
    onMessage: messageOnMessage,
    onMessageExternal: messageExternal,
    onInstalled: eventRegistry(harness),
    onStartup: eventRegistry(harness),
    onConnect: eventRegistry(harness),
    onConnectExternal: eventRegistry(harness),
    sendMessage(a, b, c) {
      if (typeof a === "string") {
        const dest = a;
        const msg = b;
        harness.runtimeSendMessageCalls.push({ to: dest, msg: clone(msg) });
        harness.queriedTabs.push({ kind: "sendMessage", to: dest, msg: clone(msg) });
        let target = harness.externalHandlers && harness.externalHandlers[dest];
        if (!target && harness.powerExt && dest === "zen-slim-power@neonbrowser.org") {
          target = harness.powerExt;
        }
        if (options.powerExtEnabled === false && dest === "zen-slim-power@neonbrowser.org") {
          target = null;
        }
        if (!target) {
          return Promise.reject(new Error("Could not establish connection. Receiving end does not exist."));
        }
        const fn =
          typeof target === "function"
            ? target
            : typeof target.handler === "function"
              ? target.handler
              : typeof target.onMessage === "function"
                ? target.onMessage
                : null;
        if (!fn) {
          return Promise.reject(new Error("Could not establish connection. Receiving end does not exist."));
        }
        return Promise.resolve()
          .then(() => fn(clone(msg), { id: manifestGeckoId }, dest))
          .then((r) => clone(r));
      }
      harness.runtimeSendMessageCalls.push({ to: null, msg: clone(a) });
      harness.popupMessages.push(clone(a));
      if (typeof harness.runtimeMessageHandler === "function") {
        return Promise.resolve()
          .then(() => harness.runtimeMessageHandler(clone(a), harness))
          .then((r) => clone(r));
      }
      return dispatchMessageListeners(messageOnMessage, a, {}, false);
    },
    connectDetail() { return makePort("runtime"); },
    connectNative(name) {
      harness.runtimeConnectNativeCalls.push(String(name));
      const port = makePort(String(name));
      // If no native host configured, fail asynchronously like Firefox.
      return port;
    },
    sendNativeMessage(name, msg) {
      harness.runtimeSendNativeMessageCalls.push({ name: String(name), msg: clone(msg) });
      harness.nativeMessagesAll.push(clone(msg));
      return new Promise((resolve, reject) => {
        const handler = harness.nativeHost && (harness.nativeHost.handler || harness.nativeHost.onMessage);
        if (typeof handler !== "function") {
          reject(new Error("No such native application"));
          return;
        }
        Promise.resolve().then(() => handler(clone(msg), null)).then((r) => resolve(clone(r)), reject);
      });
    },
    lastError: null,
  };

  const tabsOnActivatedRegistry = tabsOnActivated;
  const tabs = {
    onActivated: tabsOnActivatedRegistry,
    onUpdated: tabsOnUpdated,
    onRemoved: tabsOnRemoved,
    onCreated: tabsOnCreated,
    onHighlighted: eventRegistry(harness),
    onDetached: eventRegistry(harness),
    onAttached: eventRegistry(harness),
    async query(queryInfo = {}) {
      harness.tabsQueryCalls.push(clone(queryInfo));
      let list = harness.tabs;
      if (queryInfo && typeof queryInfo === "object") {
        list = list.filter((t) => {
          if ("active" in queryInfo && Boolean(t.active) !== Boolean(queryInfo.active)) return false;
          if ("pinned" in queryInfo && Boolean(t.pinned) !== Boolean(queryInfo.pinned)) return false;
          if ("audible" in queryInfo && Boolean(t.audible) !== Boolean(queryInfo.audible)) return false;
          if ("discarded" in queryInfo && Boolean(t.discarded) !== Boolean(queryInfo.discarded)) return false;
          if ("hidden" in queryInfo && Boolean(t.hidden) !== Boolean(queryInfo.hidden)) return false;
          if ("windowId" in queryInfo && t.windowId !== queryInfo.windowId) return false;
          if (queryInfo.currentWindow || queryInfo.lastFocusedWindow) {
            const wid = t.windowId === undefined ? harness.currentWindowId : t.windowId;
            if (wid !== harness.currentWindowId) return false;
          }
          if (queryInfo.url) {
            const pats = Array.isArray(queryInfo.url) ? queryInfo.url : [queryInfo.url];
            const ok = pats.some((p) => {
              const re = new RegExp("^" + String(p).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
              return re.test(String(t.url || ""));
            });
            if (!ok) return false;
          }
          return true;
        });
      }
      return list.map((t) => clone(t));
    },
    async get(tabId) {
      const t = harness.tabs.find((x) => x.id === tabId);
      if (!t) throw new Error("Invalid tab ID: " + tabId);
      return clone(t);
    },
    async discard(ids) {
      harness.tabsDiscardCalls.push(clone(ids));
      const list = Array.isArray(ids) ? ids : [ids];
      const results = [];
      for (const id of list) {
        if (options.discardFailFor && options.discardFailFor.includes(id)) {
          if (!Array.isArray(ids)) throw new Error("Cannot discard tab " + id);
          continue;
        }
        const t = harness.tabs.find((x) => x.id === id);
        if (t) t.discarded = true;
        results.push(t ? clone(t) : { id, discarded: true });
      }
      if (options.discardFails) throw new Error("discard failed");
      return Array.isArray(ids) ? results : (results[0] || { id: ids, discarded: true });
    },
    async reload(tabId, reloadProperties) {
      harness.tabsReloadCalls.push({ tabId, reloadProperties: clone(reloadProperties || {}) });
    },
    async update(tabId, props) {
      harness.tabsUpdateCalls.push({ tabId, props: clone(props) });
      return clone(harness.tabs.find((x) => x.id === tabId) || { id: tabId, ...props });
    },
    async create(props) {
      harness.tabsCreateCalls.push(clone(props));
      const id = (harness.tabs.at(-1)?.id || 0) + 1;
      const tab = { id, active: true, windowId: harness.currentWindowId, ...clone(props) };
      harness.tabs.push(tab);
      return clone(tab);
    },
    async remove(tabIds) {
      const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
      harness.tabs = harness.tabs.filter((t) => !ids.includes(t.id));
    },
    async sendMessage() { return undefined; },
    async captureVisibleTab() { return "data:image/png;base64,"; },
  };

  const alarms = {
    onAlarm: alarmOnAlarm,
    _alarms: new Map(),
    create(name, info) {
      const n = typeof name === "string" ? name : "";
      const inf = typeof name === "string" ? info : name;
      harness.alarmsCreated.push({ name: n, info: clone(inf || {}) });
      alarms._alarms.set(n, clone(inf || {}));
    },
    clear(name) {
      harness.alarmsCleared.push(name);
      const had = alarms._alarms.has(name);
      alarms._alarms.delete(name);
      return Promise.resolve(had);
    },
    clearAll() { harness.alarmsCleared.push("*"); alarms._alarms.clear(); return Promise.resolve(true); },
    get(name) { return Promise.resolve(clone(alarms._alarms.get(name))); },
    getAll() { return Promise.resolve([...alarms._alarms.entries()].map(([name, info]) => ({ name, ...info }))); },
  };

  const contextMenus = {
    onClicked: contextMenuOnClicked,
    create(props) {
      const p = clone(props || {});
      harness.contextMenusCreated.push(p);
      if (options.contextMenusThrow) throw new Error("context menu failure");
      return p.id;
    },
    update() {},
    remove() { return Promise.resolve(); },
    removeAll() { harness.contextMenusCreated.length = 0; return Promise.resolve(); },
  };

  const commands = {
    onCommand: commandOnCommand,
    getAll() { return Promise.resolve([]); },
  };

  const browserAction = {
    async setBadgeText(opts) { harness.badgeTextCalls.push(clone(opts)); },
    async setBadgeBackgroundColor(opts) { harness.badgeColorCalls.push(clone(opts)); },
    async setTitle(opts) { return opts; },
    async setIcon() {},
  };

  const dns = {
    resolve(host, flags) {
      harness.dnsCalls.push({ host, flags: clone(flags || []) });
      if (typeof harness.dnsHandler === "function") return Promise.resolve().then(() => harness.dnsHandler(host, flags, harness));
      if (harness.dnsHandler === "reject") return Promise.reject(new Error("dns failure"));
      if (harness.dnsHandler === false) return Promise.reject(new Error("dns failure"));
      return Promise.resolve({ addresses: ["93.184.216.34"], canonicalName: "" });
    },
  };

  const browsingData = {
    async remove(removeOptions, dataToRemove) {
      harness.browsingDataCalls.push({ options: clone(removeOptions || {}), types: clone(dataToRemove || {}) });
      if (typeof harness.browsingDataHandler === "function") {
        return harness.browsingDataHandler(clone(removeOptions || {}), clone(dataToRemove || {}), harness);
      }
      if (harness.browsingDataHandler === "reject") throw new Error("browsingData failure");
      return undefined;
    },
    async removeCache() { harness.browsingDataCalls.push({ options: {}, types: { cache: true } }); },
    async removeCookies() {},
  };

  const contentScripts = options.contentScripts
    ? {
        registrations: [],
        async register(spec) {
          harness.contentScriptRegistrations = harness.contentScriptRegistrations || [];
          harness.contentScriptRegistrations.push(clone(spec));
          return { unregister: async () => {} };
        },
      }
    : undefined;

  const permissions = {
    async contains(p) {
      const have = new Set(Array.isArray(manifest.permissions) ? manifest.permissions : []);
      return p.every((x) => have.has(x));
    },
    async getAll() { return { permissions: clone(manifest.permissions || []), origins: [] }; },
    async request() { return true; },
    async remove() { return true; },
  };

  const baseBrowser = {
    storage: {
      local: { get: (keys) => { harness.storageGetCalls.push(clone(keys === undefined ? null : keys)); return Promise.resolve(storageGet(keys)); }, set: storageSet, remove: storageRemove, clear: async () => { harness.storageSetCalls.push({ clear: true }); for (const k of Object.keys(storage)) delete storage[k]; }, onChanged },
      sync: (() => {
        const syncStore = clone(options.syncStorage || {});
        return {
          get: async (keys) => { if (keys == null) return clone(syncStore); const ks = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys); const out = {}; for (const k of ks) if (k in syncStore) out[k] = clone(syncStore[k]); return out; },
          set: async (obj) => { Object.assign(syncStore, clone(obj)); },
          remove: async (keys) => { for (const k of (Array.isArray(keys) ? keys : [keys])) delete syncStore[k]; },
          onChanged: eventRegistry(harness),
        };
      })(),
      session: { get: async () => ({}), set: async () => {}, remove: async () => {}, onChanged: eventRegistry(harness) },
      onChanged,
    },
    runtime,
    tabs,
    alarms,
    contextMenus,
    commands,
    browserAction,
    pageAction: browserAction,
    dns,
    browsingData,
    permissions,
    webRequest,
    extension: { getURL: (p) => runtime.getURL(p) },
    i18n: { getMessage: (k) => k, getUILanguage: () => "en-US" },
    browserSettings: {},
    // Optional APIs that are deliberately absent unless a test opts in.
    contentScripts,
    notifications: options.notifications
      ? { create: async (...a) => { (harness.notificationCalls = harness.notificationCalls || []).push(clone(a)); return "n"; }, onClicked: eventRegistry(harness) }
      : undefined,
    management: options.management || undefined,
    windows: options.windows || {
      getCurrent: async () => ({ id: harness.currentWindowId }),
      getLastFocused: async () => ({ id: harness.currentWindowId }),
      getAll: async () => [{ id: harness.currentWindowId, focused: true }],
    },
    webNavigation: options.webNavigation || undefined,
    idle: options.idle || { onStateChanged: eventRegistry(harness), queryState: async () => "active" },
  };
  if (options.zenSlimEngine !== undefined) baseBrowser.zenSlimEngine = options.zenSlimEngine;
  if (options.browserExtra && typeof options.browserExtra === "object") Object.assign(baseBrowser, options.browserExtra);

  const accessed = harness.accessedBrowserProps;
  const browser = new Proxy(baseBrowser, {
    get(target, prop) {
      if (typeof prop === "string") accessed.push(prop);
      return target[prop];
    },
    has(target, prop) { return prop in target; },
  });

  harness.browser = browser;
  harness.storageStore = storage;
  harness.runtime = runtime;
  harness.tabsApi = tabs;
  harness.webRequest = webRequest;
  harness.browserAction = browserAction;
  harness.browsingData = browsingData;
  harness.dns = dns;
  harness.alarms = alarms;
  harness.contextMenus = contextMenus;
  harness.commands = commands;

  // Fire helper methods ----------------------------------------------------------
  harness.fireAlarm = async (name) => {
    const chosen = name !== undefined ? name : harness.alarmsCreated.at(-1)?.name || "";
    for (const l of [...alarmOnAlarm.listeners]) {
      const info = { name: chosen, scheduledTime: clock.now };
      try {
        const r = l(info);
        if (r && typeof r.then === "function") await r;
      } catch (e) {
        harness.errors.push(e);
      }
    }
    await harness.flush();
  };
  harness.fireWebRequest = async (eventName, details) => {
    const ev = webRequest[eventName];
    if (!ev) throw new Error("unknown webRequest event: " + eventName);
    const work = (async () => {
      let result;
      for (const l of [...ev.listeners]) {
        let r;
        try {
          r = l(clone(details));
        } catch (e) {
          harness.errors.push(e);
          throw e;
        }
        if (r && typeof r.then === "function") r = await r;
        if (r !== undefined && r !== null) result = r;
      }
      return result;
    })();
    return clone(await withRealTimeout(work, 5000, `webRequest ${eventName}`));
  };
  harness.fireTabActivated = async (info) => {
    for (const l of [...tabsOnActivated.listeners]) {
      const r = l(clone(info));
      if (r && typeof r.then === "function") r.catch((e) => harness.errors.push(e));
    }
    await harness.flush();
  };
  harness.fireTabUpdated = async (tabId, changeInfo, tab) => {
    for (const l of [...tabsOnUpdated.listeners]) {
      const r = l(tabId, clone(changeInfo), clone(tab || harness.tabs.find((t) => t.id === tabId) || {}));
      if (r && typeof r.then === "function") r.catch((e) => harness.errors.push(e));
    }
    await harness.flush();
  };
  harness.fireTabRemoved = async (tabId) => {
    for (const l of [...tabsOnRemoved.listeners]) {
      const r = l(tabId, { windowId: harness.currentWindowId, isWindowClosing: false });
      if (r && typeof r.then === "function") r.catch((e) => harness.errors.push(e));
    }
    await harness.flush();
  };
  harness.fireCommand = async (command) => {
    for (const l of [...commandOnCommand.listeners]) {
      const r = l(command, harness.tabs.find((t) => t.active) || {});
      if (r && typeof r.then === "function") r.catch((e) => harness.errors.push(e));
    }
    await harness.flush();
  };
  harness.fireContextMenuClick = async (info, tab) => {
    for (const l of [...contextMenuOnClicked.listeners]) {
      const r = l(clone(info), clone(tab || {}));
      if (r && typeof r.then === "function") r.catch((e) => harness.errors.push(e));
    }
    await harness.flush();
  };
  harness.fireStorageChanged = async (changes, areaName = "local") => {
    for (const [k, v] of Object.entries(changes || {})) {
      storage[k] = clone(v);
    }
    emitStorageChanged(changes || {}, areaName);
    await harness.flush();
  };
  harness.disconnectNative = () => {
    for (const p of harness.nativePorts) p.disconnect();
  };

  // Flush and clock helpers ------------------------------------------------------
  harness.flush = async (rounds = 4) => {
    for (let i = 0; i < rounds; i++) await hostSetImmediate();
  };
  harness.tick = async (ms) => {
    clock.tick(ms);
    await harness.flush();
  };
  harness.tickLoop = async (totalMs, stepMs = 100) => {
    let left = totalMs;
    while (left > 0) {
      const step = Math.min(stepMs, left);
      clock.tick(step);
      left -= step;
      await harness.flush(2);
    }
    await harness.flush();
  };
  harness.waitFor = async (fn, { maxMs = 5000, stepMs = 50, realRounds = 2 } = {}) => {
    let elapsed = 0;
    for (;;) {
      await harness.flush(realRounds);
      if (fn()) return true;
      if (elapsed >= maxMs) break;
      const step = Math.min(stepMs, maxMs - elapsed);
      clock.tick(step);
      elapsed += step;
    }
    await harness.flush(realRounds);
    return Boolean(fn());
  };

  // WASM fake & sandbox ----------------------------------------------------------
  const fakeExports = createFakeWasm(harness);
  harness.wasmExports = fakeExports;
  harness.wasm = {
    memory: fakeExports.memory,
    get calls() { return harness.wasmCalls; },
    get deallocs() { return harness.wasmDeallocs; },
  };

  const fetchFake = async (url, init) => {
    harness.fetches.push(String(url));
    if (harness.wasmControl.fetchHook) {
      return harness.wasmControl.fetchHook(String(url), harness);
    }
    if (harness.wasmControl.hangFetch) return new Promise(() => {});
    if (harness.wasmControl.failFetch) throw new Error(String(harness.wasmControl.failFetch));
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        if (harness.wasmControl.hangArrayBuffer) return new Promise(() => {});
        return new ArrayBuffer(8);
      },
      async text() { return ""; },
    };
  };

  const HostWebAssembly = globalThis.WebAssembly;
  const fakeWebAssembly = {
    Memory: HostWebAssembly.Memory,
    validate: () => true,
    compile: async () => ({}),
    instantiate: async (bytes, imports) => {
      if (harness.wasmControl.instantiateHook) return harness.wasmControl.instantiateHook(bytes, imports, harness);
      if (harness.wasmControl.hangInstantiate) return new Promise(() => {});
      if (harness.wasmControl.failInstantiate) throw new Error(String(harness.wasmControl.failInstantiate));
      return { module: {}, instance: { exports: fakeExports } };
    },
    instantiateStreaming: async (resp, imports) => ({ module: {}, instance: { exports: fakeExports } }),
  };

  // Sandbox ----------------------------------------------------------------------
  const sandbox = {};
  const navigator = {
    userAgent: "Mozilla/5.0 (test) Zen/1.0",
    platform: "Linux x86_64",
    language: "en-US",
    languages: ["en-US"],
    onLine: true,
    clipboard: {
      writeText: async (text) => {
        (harness.clipboardCalls = harness.clipboardCalls || []).push(String(text));
      },
    },
  };
  if (options.navigator) Object.assign(navigator, options.navigator);

  const confirmFn = (msg) => {
    harness.confirmCalls.push(String(msg));
    return Boolean(harness.confirmValue);
  };

  sandbox.console = {
    log: (...a) => { (harness.consoleLogs = harness.consoleLogs || []).push(a.map(String).join(" ")); },
    info: (...a) => { (harness.consoleLogs = harness.consoleLogs || []).push(a.map(String).join(" ")); },
    warn: (...a) => { (harness.consoleWarns = harness.consoleWarns || []).push(a.map(String).join(" ")); },
    error: (...a) => { (harness.consoleErrors = harness.consoleErrors || []).push(a.map(String).join(" ")); },
    debug: () => {},
    trace: () => {},
    assert: () => {},
  };
  sandbox.URL = URL;
  sandbox.URLSearchParams = URLSearchParams;
  sandbox.TextEncoder = TextEncoder;
  sandbox.TextDecoder = TextDecoder;
  sandbox.crypto = {
    getRandomValues: (arr) => {
      if (arr && typeof arr.length === "number") {
        for (let i = 0; i < arr.length; i++) arr[i] = (0x12345678 + i * 2654435761) & 0xffffffff;
      }
      return arr;
    },
    randomUUID: () => "00000000-0000-4000-8000-000000000000",
    subtle: webcrypto.subtle,
  };
  sandbox.structuredClone = structuredClone;
  sandbox.atob = (s) => Buffer.from(String(s), "base64").toString("binary");
  sandbox.btoa = (s) => Buffer.from(String(s), "binary").toString("base64");
  sandbox.performance = { now: () => clock.now };
  sandbox.queueMicrotask = (fn) => { Promise.resolve().then(fn); };
  sandbox.setTimeout = (fn, ms, ...args) => clock.setTimeout(fn, ms, ...args);
  sandbox.clearTimeout = (id) => clock.clearTimeout(id);
  sandbox.setInterval = (fn, ms, ...args) => clock.setInterval(fn, ms, ...args);
  sandbox.clearInterval = (id) => clock.clearInterval(id);
  sandbox.fetch = fetchFake;
  sandbox.WebAssembly = fakeWebAssembly;
  sandbox.navigator = navigator;
  sandbox.browser = browser;
  sandbox.chrome = browser;
  sandbox.confirm = confirmFn;
  sandbox.alert = (msg) => { (harness.alertCalls = harness.alertCalls || []).push(String(msg)); };
  sandbox.prompt = () => null;
  sandbox.matchMedia = (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  sandbox.getComputedStyle = () => ({ getPropertyValue: () => "" });
  sandbox.requestAnimationFrame = (fn) => clock.setTimeout(() => fn(clock.now), 16);
  sandbox.cancelAnimationFrame = (id) => clock.clearTimeout(id);
  sandbox.__clockNow = () => clock.now;

  // Minimal document/window stubs for background contexts; popups get real DOM.
  let dom = null;
  if (options.html) {
    dom = createDom(options.html);
    sandbox.document = dom.document;
    dom.document._harness = harness;
    harness.document = dom.document;
  } else {
    const stubDoc = createDom("<!doctype html><html><head></head><body></body></html>").document;
    stubDoc._harness = harness;
    sandbox.document = stubDoc;
    harness.document = stubDoc;
  }
  harness.windowListeners = new Map();
  const windowStub = {
    addEventListener(type, fn) {
      if (!harness.windowListeners.has(type)) harness.windowListeners.set(type, []);
      harness.windowListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const l = harness.windowListeners.get(type) || [];
      harness.windowListeners.set(type, l.filter((f) => f !== fn));
    },
    dispatchEvent(ev) {
      const l = harness.windowListeners.get(ev.type) || [];
      for (const fn of [...l]) callHandler(fn, windowStub, ev);
      return true;
    },
    confirm: confirmFn,
    alert: sandbox.alert,
    open: () => null,
    close: () => {},
    location: { href: "moz-extension://test/popup.html", protocol: "moz-extension:", host: "test", hostname: "test" },
    matchMedia: sandbox.matchMedia,
    getComputedStyle: sandbox.getComputedStyle,
    navigator,
    document: sandbox.document,
    setTimeout: sandbox.setTimeout,
    clearTimeout: sandbox.clearTimeout,
    setInterval: sandbox.setInterval,
    clearInterval: sandbox.clearInterval,
    fetch: sandbox.fetch,
    browser,
    _harness: harness,
  };
  // Make popup code that calls window.setTimeout/document work via the context.
  sandbox.window = windowStub;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  harness.window = windowStub;
  windowStub.window = windowStub;

  const context = vm.createContext(sandbox, { name: options.name || path.basename(extDir) });
  harness.context = context;
  harness.sandbox = sandbox;

  // Override Date.now inside the realm so timers/Date.now agree.
  try {
    vm.runInContext("Date.now = () => __clockNow();", context);
  } catch (_) {}

  harness.loadFile = async (filePath) => {
    const code = readText(filePath);
    try {
      const result = vm.runInContext(code, context, { filename: filePath });
      if (result && typeof result.then === "function") {
        result.catch((e) => harness.errors.push(e));
      }
      return result;
    } catch (e) {
      throw e;
    }
  };
  harness.load = async (scripts) => {
    const list = typeof scripts === "string" ? [scripts] : scripts;
    for (const rel of list) {
      const filePath = path.isAbsolute(rel) ? rel : path.join(extDir, rel);
      await harness.loadFile(filePath);
    }
    await harness.flush();
  };
  harness.eval = (code) => vm.runInContext(code, context);

  // Load an extension popup from real HTML + JS. -------------------------------
  harness.loadPopup = async (popupDir = extDir, opts = {}) => {
    const htmlFile = path.join(popupDir, opts.htmlFile || "popup.html");
    const jsFile = path.join(popupDir, opts.jsFile || "popup.js");
    const html = readText(htmlFile);
    const newDom = createDom(html);
    sandbox.document = newDom.document;
    newDom.document._harness = harness;
    harness.document = newDom.document;
    windowStub.document = newDom.document;
    windowStub.location.href = "moz-extension://test/" + (opts.htmlFile || "popup.html");
    harness.popupHTML = html;
    harness.popupDir = popupDir;
    // Make DOM constructors/classes available to popup code if needed.
    sandbox.Event = function Event(type, init) { return makeEvent(type, init); };
    sandbox.CustomEvent = sandbox.Event;
    sandbox.MutationObserver = class {
      constructor(cb) { this.cb = cb; }
      observe() {}
      disconnect() {}
      takeRecords() { return []; }
    };
    sandbox.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
    sandbox.HTMLElement = FakeElement;
    sandbox.Element = FakeElement;
    await harness.loadFile(jsFile);
    await harness.flush();
    // Lifecycle events: popup.js often attaches DOMContentLoaded or runs immediately.
    newDom.document.readyState = "complete";
    newDom.document.dispatchEvent(makeEvent("DOMContentLoaded", { bubbles: true }));
    for (const fn of harness.windowListeners.get("DOMContentLoaded") || []) {
      try { const r = fn(makeEvent("DOMContentLoaded", { bubbles: true })); if (r && r.then) r.catch((e) => harness.errors.push(e)); } catch (e) { harness.errors.push(e); }
    }
    for (const fn of harness.windowListeners.get("load") || []) {
      try { const r = fn(makeEvent("load", { bubbles: false })); if (r && r.then) r.catch((e) => harness.errors.push(e)); } catch (e) { harness.errors.push(e); }
    }
    await harness.flush();
    // Some popups call refresh() on load via promise chain; wait a bit more.
    await harness.flush();
    return harness.document;
  };

  // Query helpers ---------------------------------------------------------------
  harness.$ = (id) => harness.document.getElementById(id);
  harness.visibleText = (el = harness.document.body) => {
    const parts = [];
    const walk = (n) => {
      if (n.nodeType === 3) { parts.push(n.textContent); return; }
      if (n.nodeType !== 1) return;
      if (n.hidden || n.hasAttribute("hidden")) return;
      if (n.style && n.style.display === "none") return;
      for (const c of n.childNodes) walk(c);
    };
    if (el) walk(el);
    return parts.join(" ").replace(/\s+/g, " ").trim();
  };
  harness.allVisible = () => {
    const out = [];
    const walk = (n, hidden) => {
      if (n.nodeType !== 1) return;
      const isHidden = hidden || n.hidden || n.hasAttribute("hidden") || (n.style && n.style.display === "none");
      if (!isHidden) out.push(n);
      for (const c of n.childNodes) walk(c, isHidden);
    };
    walk(harness.document.body, false);
    return out;
  };
  harness.findByText = (regex, { tags = null, root = harness.document.body, visible = true } = {}) => {
    const rx = regex instanceof RegExp ? regex : new RegExp(regex, "i");
    const nodes = root.querySelectorAll("*").filter((e) => {
      if (tags && !tags.includes(e.localName)) return false;
      if (visible && harness.visibleText(e) !== harness.visibleText(e)) return false;
      return true;
    });
    // Prefer the deepest match (element whose own text matches and has no matching child)
    const matches = nodes.filter((e) => {
      const own = e.childNodes.filter((c) => c.nodeType === 3).map((c) => c.textContent).join(" ").trim();
      return rx.test(e.textContent) && (!e.children.length || rx.test(own));
    });
    return matches.length ? matches : nodes.filter((e) => rx.test(e.textContent));
  };
  harness.buttonByText = (regex) => {
    const rx = regex instanceof RegExp ? regex : new RegExp(regex, "i");
    const btns = [...harness.document.querySelectorAll("button"), ...harness.document.querySelectorAll("[role='button']")];
    return btns.find((b) => rx.test(b.textContent) || rx.test(b.getAttribute("aria-label") || "") || rx.test(b.title)) || null;
  };
  harness.controlsByText = (regex) => {
    const rx = regex instanceof RegExp ? regex : new RegExp(regex, "i");
    return [...harness.document.querySelectorAll("button,a,input,select,textarea,summary,[role='button'],[role='tab']")]
      .filter((e) => rx.test(e.textContent) || rx.test(e.value) || rx.test(e.getAttribute("aria-label") || "") || rx.test(e.title));
  };
  harness.fire = (el, type, init = {}) => {
    if (!el) throw new Error("cannot fire event on null element");
    return el.dispatchEvent(makeEvent(type, { bubbles: true, ...init, target: el }));
  };
  harness.click = (el) => {
    if (!el) throw new Error("cannot click null element");
    el.click();
  };
  harness.setValue = (el, value, { fire = true } = {}) => {
    if (!el) throw new Error("cannot set value on null element");
    el.value = value;
    if (fire) {
      el.dispatchEvent(makeEvent("input", { bubbles: true }));
      el.dispatchEvent(makeEvent("change", { bubbles: true }));
    }
  };
  harness.setChecked = (el, checked, { fire = true } = {}) => {
    if (!el) throw new Error("cannot set checked on null element");
    el.checked = checked;
    if (fire) {
      el.dispatchEvent(makeEvent("input", { bubbles: true }));
      el.dispatchEvent(makeEvent("change", { bubbles: true }));
    }
  };

  harness.cleanup = () => {
    clock.clearAll();
  };

  return harness;
}

// Convenience wrapper for loading a shield background.
export async function loadShieldBackground(options = {}) {
  const h = createHarness({ extDir: SHIELD_EXT, ...options });
  await h.load(["wasm_bridge.js", "background.js"]);
  await h.flush();
  return h;
}

export async function loadSlimBackground(options = {}) {
  const h = createHarness({ extDir: SLIM_EXT, ...options });
  await h.load(["background.js"]);
  await h.flush();
  return h;
}

export async function loadPowerBackground(options = {}) {
  const h = createHarness({ extDir: SLIM_POWER_EXT, ...options });
  await h.load(["background.js"]);
  await h.flush();
  return h;
}

// Run a popup from an extension directory.
export async function loadPopup(extDir = SHIELD_EXT, options = {}) {
  const h = createHarness({ extDir, ...options });
  await h.loadPopup(extDir, options);
  return h;
}
