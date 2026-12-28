"use strict";

const wasmEncoder = new TextEncoder();
const wasmDecoder = new TextDecoder();

let wasmExports = null;
let wasmReadyPromise = null;

async function initShieldWasm() {
  if (wasmExports) return wasmExports;
  if (wasmReadyPromise) return wasmReadyPromise;

  wasmReadyPromise = (async () => {
    try {
      const url = browser.runtime.getURL("zen_shield.wasm");
      const resp = await fetch(url);
      if (resp && resp.ok === false) {
        throw new Error(`wasm_fetch_failed:${resp.status || 0}`);
      }
      const bytes = await resp.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, {});
      wasmExports = instance.exports;
      return wasmExports;
    } catch (err) {
      wasmReadyPromise = null;
      throw err;
    }
  })();

  return wasmReadyPromise;
}

function resetShieldWasmForTests() {
  wasmExports = null;
  wasmReadyPromise = null;
}

initShieldWasm.reset = resetShieldWasmForTests;

function toU32(value) {
  if (typeof value === "bigint") return Number(value & 0xffffffffn);
  const n = Number(value);
  if (!Number.isFinite(n)) return NaN;
  return n >>> 0;
}

function unpackU64(packed) {
  if (typeof packed === "bigint") {
    return {
      hi: Number((packed >> 32n) & 0xffffffffn),
      lo: Number(packed & 0xffffffffn),
    };
  }
  if (typeof packed === "number" && Number.isFinite(packed) && packed >= 0) {
    const big = BigInt(Math.trunc(packed));
    return {
      hi: Number((big >> 32n) & 0xffffffffn),
      lo: Number(big & 0xffffffffn),
    };
  }
  return null;
}

function shieldCallSync(payload) {
  const exp = wasmExports;
  if (!exp) {
    return { ok: false, error: "wasm_not_ready" };
  }
  const memory = exp.memory;
  if (!memory || typeof memory.buffer !== "object" || memory.buffer === null) {
    return { ok: false, error: "wasm_memory_unavailable" };
  }

  let jsonText;
  try {
    jsonText = JSON.stringify(payload);
  } catch (_e) {
    return { ok: false, error: "payload_serialize_failed" };
  }
  if (typeof jsonText !== "string") {
    return { ok: false, error: "payload_serialize_failed" };
  }

  let inPtr = 0;
  let inLen = 0;
  let outPtr = 0;
  let outLen = 0;

  const safeDealloc = (ptr, len) => {
    if (!ptr || !len) return;
    try {
      exp.dealloc(ptr, len);
    } catch (_e) {
      // Never let cleanup mask the original result.
    }
  };

  try {
    const encoded = wasmEncoder.encode(jsonText);
    inLen = encoded.length;
    if (inLen === 0) {
      return { ok: false, error: "empty_payload" };
    }

    const rawInPtr = toU32(exp.alloc(inLen));
    if (!Number.isFinite(rawInPtr) || rawInPtr === 0) {
      return { ok: false, error: "wasm_oom" };
    }
    inPtr = rawInPtr;

    const inBuffer = memory.buffer;
    if (inPtr >= inBuffer.byteLength || inLen > inBuffer.byteLength - inPtr) {
      return { ok: false, error: "wasm_bounds" };
    }
    // Copy immediately; the view is never retained across calls because the
    // WASM memory buffer can be detached/replaced when memory grows.
    new Uint8Array(inBuffer, inPtr, inLen).set(encoded);

    const packed = unpackU64(exp.shield_call(inPtr, inLen));
    if (!packed) {
      return { ok: false, error: "wasm_bad_result" };
    }
    if (packed.lo === 0) {
      return { ok: false, error: "empty_response" };
    }
    if (packed.hi === 0) {
      return { ok: false, error: "wasm_bounds" };
    }

    const outBuffer = memory.buffer;
    if (
      packed.hi >= outBuffer.byteLength ||
      packed.lo > outBuffer.byteLength - packed.hi
    ) {
      return { ok: false, error: "wasm_bounds" };
    }
    outPtr = packed.hi;
    outLen = packed.lo;

    const outView = new Uint8Array(outBuffer, outPtr, outLen);
    const outBytes = outView.slice();
    const outText = wasmDecoder.decode(outBytes);

    let parsed;
    try {
      parsed = JSON.parse(outText);
    } catch (_e) {
      return { ok: false, error: "invalid_json" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "invalid_response" };
    }
    if (parsed.ok !== true) {
      const err =
        typeof parsed.error === "string" && parsed.error
          ? parsed.error
          : "wasm_error";
      return { ok: false, error: err };
    }
    return parsed;
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    return { ok: false, error: `wasm_call_failed:${detail}` };
  } finally {
    safeDealloc(outPtr, outLen);
    safeDealloc(inPtr, inLen);
  }
}

if (typeof globalThis !== "undefined") {
  globalThis.__zenShieldBridge = {
    initShieldWasm,
    shieldCallSync,
    resetShieldWasmForTests,
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    initShieldWasm,
    shieldCallSync,
    resetShieldWasmForTests,
  };
}
