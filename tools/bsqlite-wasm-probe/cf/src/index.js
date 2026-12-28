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

let instancePromise = null;

function getInstance() {
  if (!instancePromise) {
    instancePromise = (async () => {
      const r = await WebAssembly.instantiate(wasmModule, {});
      const instance = r instanceof WebAssembly.Instance ? r : r.instance;
      instance.exports.__wasm_call_ctors?.();
      return instance;
    })();
  }
  return instancePromise;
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
      instancePromise = null;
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
      instancePromise = null;
      return json({ error: String(e) }, 500);
    }
  },
};
