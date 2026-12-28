// Cloudflare Worker + Durable Object host for the Blood bsqlite
// probe wasm. The module has zero imports: instantiate once per
// isolate, call __wasm_call_ctors, then invoke its exports.
//
// Routes:
//   GET /          bsqlite_probe_run() -> {rc, ok}   (in-memory vol)
//   GET /counter   Durable Object "counter": one
//                  bsqlite_counter_step(image, out, count) call.
//                  The DO stores the exported DB image in its own
//                  storage between requests, so COUNT(*) persists
//                  across requests and isolate eviction.
//
// counter_step returns image bytes written (>= 0) or a negative
// stage code; see src/counter.blood.
import wasmModule from "./app.wasm";
import httpModule from "./http.wasm";

const instancePromises = new Map();

function getInstance(module = wasmModule) {
  if (!instancePromises.has(module)) {
    instancePromises.set(
      module,
      (async () => {
        const r = await WebAssembly.instantiate(module, {});
        const instance = r instanceof WebAssembly.Instance ? r : r.instance;
        instance.exports.__wasm_call_ctors?.();
        return instance;
      })(),
    );
  }
  return instancePromises.get(module);
}

function dropInstance(module = wasmModule) {
  instancePromises.delete(module);
}

// One synchronous wasm step: copy image in, call, copy image out.
// Synchronous on purpose: JS holds no await between alloc and call,
// so a pooled instance is never re-entered mid-step.
function runStep(instance, image) {
  const ex = instance.exports;
  const cap = image.byteLength + 1048576;
  const inPtr = ex.blood_alloc(Math.max(image.byteLength, 1), 16) >>> 0;
  const outPtr = ex.blood_alloc(cap, 16) >>> 0;
  const countPtr = ex.blood_alloc(8, 8) >>> 0;
  try {
    new Uint8Array(ex.memory.buffer, inPtr, image.byteLength).set(image);
    const written = ex.bsqlite_counter_step(
      inPtr, image.byteLength, outPtr, cap, countPtr,
    );
    const count = Number(
      new DataView(ex.memory.buffer).getBigInt64(countPtr, true),
    );
    const out =
      written >= 0
        ? new Uint8Array(ex.memory.buffer, outPtr, written).slice()
        : null;
    return { written, count, out };
  } finally {
    ex.blood_free(inPtr, Math.max(image.byteLength, 1));
    ex.blood_free(outPtr, cap);
    ex.blood_free(countPtr, 8);
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body) + "\n", {
    status,
    headers: { "content-type": "application/json" },
  });
}

export class Counter {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const t0 = Date.now();
    try {
      const stored = await this.ctx.storage.get("img");
      const image = stored ? new Uint8Array(stored) : new Uint8Array(0);
      const instance = await getInstance();
      const { written, count, out } = runStep(instance, image);
      if (written < 0) {
        return json({ error: "counter_step failed", stage: written }, 500);
      }
      await this.ctx.storage.put("img", out);
      return json({ count, imgBytes: out.byteLength, ms: Date.now() - t0 });
    } catch (e) {
      // A trapped wasm instance is poisoned; drop it so the next
      // request (here or at /) instantiates a fresh one.
      dropInstance();
      return json({ error: String(e) }, 500);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return new Response("ok\n");
    }
    if (url.pathname === "/argon") {
      const t1 = performance.now();
      try {
        const instance = await getInstance();
        const ex = instance.exports;
        const pw = new TextEncoder().encode("password123");
        const salt = new TextEncoder().encode("0123456789abcdef");
        const pwPtr = ex.blood_alloc(pw.byteLength, 16) >>> 0;
        const saltPtr = ex.blood_alloc(salt.byteLength, 16) >>> 0;
        const outPtr = ex.blood_alloc(32, 16) >>> 0;
        new Uint8Array(ex.memory.buffer, pwPtr, pw.byteLength).set(pw);
        new Uint8Array(ex.memory.buffer, saltPtr, salt.byteLength).set(salt);
        const rc = ex.bsqlite_argon2id(
          pwPtr, pw.byteLength, saltPtr, salt.byteLength, outPtr, 32,
        );
        const hex = [...new Uint8Array(ex.memory.buffer, outPtr, 32)]
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        ex.blood_free(pwPtr, pw.byteLength);
        ex.blood_free(saltPtr, salt.byteLength);
        ex.blood_free(outPtr, 32);
        return json({ rc, hash16: hex.slice(0, 16), ms: Math.round(performance.now() - t1) });
      } catch (e) {
        dropInstance();
        return json({ error: String(e), ms: Date.now() - t1 }, 500);
      }
    }
    if (url.pathname === "/http") {
      try {
        const instance = await getInstance(httpModule);
        const rc = instance.exports.http_probe_run();
        return json({ wasm: "http_probe", rc, ok: rc === 0 }, rc === 0 ? 200 : 500);
      } catch (e) {
        dropInstance(httpModule);
        return json({ error: String(e) }, 500);
      }
    }
    if (url.pathname === "/counter") {
      const stub = env.COUNTER.get(env.COUNTER.idFromName("counter"));
      return stub.fetch(request);
    }
    const t0 = Date.now();
    try {
      const instance = await getInstance();
      const rc = instance.exports.bsqlite_probe_run();
      return json(
        { wasm: "bsqlite_probe", rc, ok: rc === 0, ms: Date.now() - t0 },
        rc === 0 ? 200 : 500,
      );
    } catch (e) {
      dropInstance();
      return json({ error: String(e) }, 500);
    }
  },
};
