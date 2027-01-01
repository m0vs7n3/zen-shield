import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { SHIELD_EXT, clone, createHarness, defaultCoreResponse } from "./harness.mjs";

async function loadBridge(options = {}) {
  const h = createHarness({ extDir: SHIELD_EXT, ...options });
  await h.load(["wasm_bridge.js"]);
  await h.flush();
  // Initialize through the fake fetch/WebAssembly path.
  await h.eval("initShieldWasm()");
  await h.flush();
  h.call = async (payload) => clone(await h.eval(`shieldCallSync(${JSON.stringify(payload)})`));
  return h;
}

describe("wasm_bridge shieldCallSync", () => {
  test("roundtrip returns parsed JSON and deallocates input and output", async () => {
    const h = await loadBridge({
      coreHandler: (req, idx, harness) => {
        if (req.cmd === "get_state") return { ok: true, stats: { blocked_lan: 2 }, domain_statuses: [] };
        return defaultCoreResponse(req, harness);
      },
    });
    const res = await h.call({ cmd: "get_state" });
    assert.equal(res.ok, true);
    assert.equal(res.stats.blocked_lan, 2);
    assert.equal(h.wasmResponses.length, 1);
    const resp = h.wasmResponses[0];
    const pairs = h.wasmDeallocs.map((d) => `${d.ptr}:${d.len}`);
    assert.ok(pairs.includes(`${resp.inPtr}:${resp.inLen}`), "input deallocated");
    assert.ok(pairs.includes(`${resp.outPtr}:${resp.outLen}`), "output deallocated");
  });

  test("malformed JSON response returns error object, does not throw, frees both buffers", async () => {
    const h = await loadBridge();
    h.wasmControl.rawResponse = "{this is not json";
    const res = await h.call({ cmd: "get_state" });
    assert.ok(res && res.ok === false, "malformed response becomes ok:false");
    assert.equal(typeof res.error, "string");
    const resp = h.wasmResponses[0];
    const pairs = h.wasmDeallocs.map((d) => `${d.ptr}:${d.len}`);
    assert.ok(pairs.includes(`${resp.inPtr}:${resp.inLen}`), "input freed on parse failure");
    assert.ok(pairs.includes(`${resp.outPtr}:${resp.outLen}`), "output freed on parse failure");
  });

  test("core error response is normalized to ok:false with string error", async () => {
    const h = await loadBridge({
      coreHandler: (req) => {
        if (req.cmd === "init") return { ok: true };
        return { ok: false, error: "engine_error" };
      },
    });
    const res = await h.call({ cmd: "get_state" });
    assert.equal(res.ok, false);
    assert.equal(res.error, "engine_error");
    const resp = h.wasmResponses[0];
    const pairs = h.wasmDeallocs.map((d) => `${d.ptr}:${d.len}`);
    assert.ok(pairs.includes(`${resp.inPtr}:${resp.inLen}`));
    assert.ok(pairs.includes(`${resp.outPtr}:${resp.outLen}`));
  });

  test("out-of-bounds output pointer/length is rejected without throwing and input is freed", async () => {
    const h = await loadBridge();
    h.wasmControl.shieldCallOverride = (ptr, len, harness) => {
      const badPtr = harness.wasmExports.memory.buffer.byteLength + 128;
      const packed = (BigInt(badPtr) << 32n) | 16n;
      return { raw: packed.toString() };
    };
    const res = await h.call({ cmd: "get_state" });
    assert.equal(res.ok, false);
    assert.equal(typeof res.error, "string");
    assert.ok(res.error.length > 0);
    const resp = h.wasmResponses[0];
    const pairs = h.wasmDeallocs.map((d) => `${d.ptr}:${d.len}`);
    assert.ok(pairs.includes(`${resp.inPtr}:${resp.inLen}`), "input freed after bounds failure");
  });

  test("zero-length output is rejected and input freed", async () => {
    const h = await loadBridge();
    h.wasmControl.shieldCallOverride = (ptr, len, harness) => {
      const outPtr = 2048;
      const packed = (BigInt(outPtr) << 32n) | 0n;
      return { raw: packed.toString() };
    };
    const res = await h.call({ cmd: "get_state" });
    assert.equal(res.ok, false);
    const resp = h.wasmResponses[0];
    const pairs = h.wasmDeallocs.map((d) => `${d.ptr}:${d.len}`);
    assert.ok(pairs.includes(`${resp.inPtr}:${resp.inLen}`), "input freed on zero-length output");
  });

  test("alloc returning 0 returns wasm_oom error", async () => {
    const h = await loadBridge();
    const origAlloc = h.wasmExports.alloc;
    h.wasmExports.alloc = () => 0;
    try {
      const res = await h.call({ cmd: "get_state" });
      assert.equal(res.ok, false);
      assert.match(String(res.error), /oom/i);
    } finally {
      h.wasmExports.alloc = origAlloc;
    }
  });

  test("memory growth during shield_call does not break output decoding", async () => {
    const h = await loadBridge({
      coreHandler: (req, idx, harness) => {
        if (req.cmd === "get_state") return { ok: true, stats: { blocked_lan: 7 } };
        return defaultCoreResponse(req, harness);
      },
    });
    h.wasmControl.growOnCall = true;
    const res = await h.call({ cmd: "get_state" });
    assert.equal(res.ok, true);
    assert.equal(res.stats.blocked_lan, 7);
    const resp = h.wasmResponses[0];
    const pairs = h.wasmDeallocs.map((d) => `${d.ptr}:${d.len}`);
    assert.ok(pairs.includes(`${resp.inPtr}:${resp.inLen}`));
    assert.ok(pairs.includes(`${resp.outPtr}:${resp.outLen}`));
  });

  test("init failure rejects but resets so a later init can retry", async () => {
    const h = createHarness({ extDir: SHIELD_EXT });
    await h.load(["wasm_bridge.js"]);
    h.wasmControl.failFetch = "network down";
    let failed = false;
    try {
      await h.eval("initShieldWasm()");
    } catch (_e) {
      failed = true;
    }
    assert.equal(failed, true, "init rejects on fetch failure");
    h.wasmControl.failFetch = null;
    await h.eval("initShieldWasm()");
    await h.flush();
    const res = clone(await h.eval("shieldCallSync({cmd:'get_state'})"));
    assert.equal(res.ok, true, "bridge can retry init after a failure");
  });

  test("reset invalidates live exports and calls return not_ready while pending", async () => {
    const h = await loadBridge();
    assert.equal((await h.call({ cmd: "get_state" })).ok, true);
    h.eval("initShieldWasm.reset()");
    const afterReset = await h.call({ cmd: "get_state" });
    assert.equal(afterReset.ok, false);
    assert.equal(afterReset.error, "not_ready", "calls after reset fail with not_ready");

    // Start a new init that hangs: while pending, calls must still return not_ready.
    h.wasmControl.hangFetch = true;
    const pending = h.eval("initShieldWasm()");
    await h.flush();
    const whilePending = await h.call({ cmd: "get_state" });
    assert.equal(whilePending.ok, false);
    assert.equal(whilePending.error, "not_ready");
    // Recover with reset + non-hanging init.
    h.wasmControl.hangFetch = false;
    h.eval("initShieldWasm.reset()");
    await h.eval("initShieldWasm()");
    await h.flush();
    assert.equal((await h.call({ cmd: "get_state" })).ok, true, "recovers after reset");
    void pending;
  });

  test("generation race: superseded late init cannot overwrite newer ready exports", async () => {
    const h = createHarness({ extDir: SHIELD_EXT });
    await h.load(["wasm_bridge.js"]);
    let oldFetchResolve = null;
    let fetchCount = 0;
    let instantiateCount = 0;
    h.wasmControl.fetchHook = () => {
      fetchCount++;
      if (fetchCount === 1) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: () =>
            new Promise((resolve) => {
              oldFetchResolve = () => resolve(new ArrayBuffer(8));
            }),
        };
      }
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) };
    };
    // A stale instantiation would install a poison export if it won the race.
    h.wasmControl.instantiateHook = async (bytes, imports, harness) => {
      instantiateCount++;
      if (instantiateCount >= 2) {
        const memory = harness.wasmExports.memory;
        const poison = {
          memory,
          alloc: () => 0,
          dealloc: () => {},
          shield_call: () => 0n,
        };
        return { module: {}, instance: { exports: poison } };
      }
      return { module: {}, instance: { exports: harness.wasmExports } };
    };

    const oldInit = h.eval("initShieldWasm()");
    await h.flush();
    // Supersede the hung generation, then start a fresh successful init.
    h.eval("initShieldWasm.reset()");
    await h.eval("initShieldWasm()");
    await h.flush();
    const ready = clone(await h.eval("shieldCallSync({cmd:'get_state'})"));
    assert.equal(ready.ok, true, "new generation is live");

    // Now let the abandoned generation finish late.
    oldFetchResolve();
    await oldInit;
    await h.flush();
    const afterLate = clone(await h.eval("shieldCallSync({cmd:'get_state'})"));
    assert.equal(afterLate.ok, true, "late superseded init did not overwrite ready exports");
    assert.equal(instantiateCount, 2, "stale generation still instantiated but was discarded");
    // Calling init again while current exports are live reuses them, no new fetch.
    const before = fetchCount;
    await h.eval("initShieldWasm()");
    assert.equal(fetchCount, before, "init is idempotent when current exports are live");
  });

  test("timed-out init reset prevents stale exports from becoming callable", async () => {
    const h = createHarness({ extDir: SHIELD_EXT });
    await h.load(["wasm_bridge.js"]);
    let release;
    h.wasmControl.fetchHook = () => ({
      ok: true,
      status: 200,
      arrayBuffer: () =>
        new Promise((resolve) => {
          release = () => resolve(new ArrayBuffer(8));
        }),
    });
    const stale = h.eval("initShieldWasm()");
    await h.flush();
    h.eval("initShieldWasm.reset()");
    const notReady = clone(await h.eval("shieldCallSync({cmd:'get_state'})"));
    assert.equal(notReady.ok, false);
    assert.equal(notReady.error, "not_ready");
    release();
    await stale;
    await h.flush();
    const stillNotReady = clone(await h.eval("shieldCallSync({cmd:'get_state'})"));
    assert.equal(stillNotReady.ok, false, "stale resolution must not make exports live after reset");
    assert.equal(stillNotReady.error, "not_ready");
  });
});
