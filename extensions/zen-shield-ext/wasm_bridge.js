"use strict";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let wasmExports = null;
let wasmReadyPromise = null;

async function initShieldWasm() {
  if (wasmExports) return wasmExports;
  if (wasmReadyPromise) return wasmReadyPromise;

  wasmReadyPromise = (async () => {
    const url = browser.runtime.getURL("zen_shield.wasm");
    const resp = await fetch(url);
    const bytes = await resp.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    wasmExports = instance.exports;
    return wasmExports;
  })();

  return wasmReadyPromise;
}

function shieldCallSync(payload) {
  if (!wasmExports) {
    return { ok: false, error: "wasm_not_ready" };
  }
  const jsonBytes = encoder.encode(JSON.stringify(payload));
  const inLen = jsonBytes.length;
  const inPtr = wasmExports.alloc(inLen);
  if (inPtr === 0 && inLen > 0) {
    return { ok: false, error: "wasm_oom" };
  }

  try {
    const memIn = new Uint8Array(wasmExports.memory.buffer, inPtr, inLen);
    memIn.set(jsonBytes);
    const packed = wasmExports.shield_call(inPtr, inLen);
    // Unpack ((out_ptr << 32) | out_len) via BigInt (u64 return from WASM)
    const big = typeof packed === "bigint" ? packed : BigInt(packed);
    const outPtr = Number((big >> 32n) & 0xffffffffn);
    const outLen = Number(big & 0xffffffffn);
    if (outLen === 0) {
      return { ok: false, error: "empty_response" };
    }
    const memOut = new Uint8Array(wasmExports.memory.buffer, outPtr, outLen);
    const outText = decoder.decode(memOut);
    wasmExports.dealloc(outPtr, outLen);
    return JSON.parse(outText);
  } finally {
    if (inPtr !== 0 && inLen > 0) {
      wasmExports.dealloc(inPtr, inLen);
    }
  }
}
