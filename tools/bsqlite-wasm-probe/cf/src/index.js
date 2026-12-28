// Cloudflare Worker host for the Blood bsqlite probe wasm.
// The module has zero imports: instantiate once per isolate, call
// __wasm_call_ctors, then invoke the exported bsqlite_probe_run(),
// which does a full bsqlite memory-volume round-trip
// (create table -> bound insert -> bound select) and returns
// 0 = matched, 1 = mismatch, 2 = bsqlite error.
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

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return new Response("ok\n");
    }
    const t0 = Date.now();
    try {
      const instance = await getInstance();
      const rc = instance.exports.bsqlite_probe_run();
      const body = { wasm: "bsqlite_probe", rc, ok: rc === 0, ms: Date.now() - t0 };
      return new Response(JSON.stringify(body) + "\n", {
        status: rc === 0 ? 200 : 500,
        headers: { "content-type": "application/json" },
      });
    } catch (e) {
      // A trapped wasm instance is poisoned; drop it so the next
      // request instantiates a fresh one.
      instancePromise = null;
      return new Response(JSON.stringify({ error: String(e) }) + "\n", {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
  },
};
