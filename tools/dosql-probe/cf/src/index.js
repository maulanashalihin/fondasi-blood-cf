// CF host for the dosql probe: implements env.cf_do_sql over
// ctx.storage.sql (synchronous). activeCtx is set for the duration
// of each synchronous wasm call, so pooled instances always reach
// the current object's storage.
import wasmModule from "./app.wasm";

const dec = new TextDecoder();
const enc = new TextEncoder();
let instancePromise = null;
let activeCtx = null;

function decodeParams(buf) {
  const vals = [];
  let pos = 0;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (pos < buf.byteLength) {
    const tag = buf[pos];
    const len = dv.getUint32(pos + 1, true);
    const payload = buf.subarray(pos + 5, pos + 5 + len);
    if (tag === 0) vals.push(null);
    else if (tag === 1) vals.push(Number(dv.getBigInt64(pos + 5, true)));
    else if (tag === 2) vals.push(dec.decode(payload));
    else if (tag === 3) vals.push(payload.slice().buffer);
    else throw new Error("bad param tag " + tag);
    pos += 5 + len;
  }
  return vals;
}

function encodeCell(parts, value) {
  if (value === null || value === undefined) {
    parts.push(new Uint8Array([0]));
    parts.push(new Uint8Array(4));
    return;
  }
  if (typeof value === "number" && Number.isInteger(value)) {
    const h = new Uint8Array(5);
    h[0] = 1;
    new DataView(h.buffer).setUint32(1, 8, true);
    const p = new Uint8Array(8);
    new DataView(p.buffer).setBigInt64(0, BigInt(value), true);
    parts.push(h, p);
    return;
  }
  if (typeof value === "string" || typeof value === "number") {
    const bytes = enc.encode(String(value));
    const h = new Uint8Array(5);
    h[0] = 2;
    new DataView(h.buffer).setUint32(1, bytes.byteLength, true);
    parts.push(h, bytes);
    return;
  }
  if (value instanceof ArrayBuffer) {
    const bytes = new Uint8Array(value);
    const h = new Uint8Array(5);
    h[0] = 3;
    new DataView(h.buffer).setUint32(1, bytes.byteLength, true);
    parts.push(h, bytes);
    return;
  }
  const bytes = new Uint8Array(value);
  const h = new Uint8Array(5);
  h[0] = 3;
  new DataView(h.buffer).setUint32(1, bytes.byteLength, true);
  parts.push(h, bytes);
}

function getInstance() {
  if (!instancePromise) {
    instancePromise = (async () => {
      let instance;
      const imports = {
        env: {
          cf_do_sql(sqlPtr, sqlLen, paramsPtr, paramsLen, outPtr, outCap) {
            const mem = instance.exports.memory.buffer;
            const sql = dec.decode(new Uint8Array(mem, sqlPtr, sqlLen));
            let params;
            try {
              params = decodeParams(new Uint8Array(mem, paramsPtr, paramsLen));
            } catch {
              return -2;
            }
            let rows = [];
            let changes = 0;
            let lastRowid = 0;
            try {
              const cur = activeCtx.storage.sql.exec(sql, ...params);
              rows = cur.raw().toArray();
              changes = cur.rowsWritten;
              const idRows = activeCtx.storage.sql
                .exec("SELECT last_insert_rowid()")
                .raw()
                .toArray();
              lastRowid = idRows.length ? Number(idRows[0][0]) : 0;
            } catch {
              return -2;
            }
            const cols = rows.length ? rows[0].length : 0;
            const head = new Uint8Array(24);
            const hv = new DataView(head.buffer);
            hv.setUint32(0, rows.length, true);
            hv.setUint32(4, cols, true);
            hv.setBigInt64(8, BigInt(changes), true);
            hv.setBigInt64(16, BigInt(lastRowid), true);
            const parts = [head];
            for (const row of rows) for (const v of row) encodeCell(parts, v);
            let total = 0;
            for (const p of parts) total += p.byteLength;
            const out = new Uint8Array(
              instance.exports.memory.buffer,
              outPtr,
              Math.min(total, outCap),
            );
            let off = 0;
            for (const p of parts) {
              if (off >= outCap) break;
              out.set(p.subarray(0, Math.min(p.byteLength, outCap - off)), off);
              off += p.byteLength;
            }
            return total;
          },
        },
      };
      const r = await WebAssembly.instantiate(wasmModule, imports);
      instance = r instanceof WebAssembly.Instance ? r : r.instance;
      instance.exports.__wasm_call_ctors?.();
      return instance;
    })();
  }
  return instancePromise;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body) + "\n", {
    status,
    headers: { "content-type": "application/json" },
  });
}

export class DosqlCounter {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const fnName = url.pathname === "/txn" ? "dosql_txn" : "dosql_step";
    const t0 = Date.now();
    try {
      const instance = await getInstance();
      activeCtx = this.ctx;
      let rc;
      try {
        rc = instance.exports[fnName]();
      } finally {
        activeCtx = null;
      }
      return json({ fn: fnName, rc, ms: Date.now() - t0 });
    } catch (e) {
      instancePromise = null;
      return json({ fn: fnName, error: String(e) }, 502);
    }
  }
}

export default {
  async fetch(request, env) {
    const stub = env.DB.get(env.DB.idFromName("counter"));
    return stub.fetch(request);
  },
};
