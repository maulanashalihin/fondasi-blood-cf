// Local harness for the dosql probe: implements the cf_do_sql
// wasm import over bun:sqlite, mirroring the Cloudflare DO SQL
// host semantics (sync exec, encoded rows back, changes+rowid).
import { Database } from "bun:sqlite";

const wasmPath = process.argv[2] ?? new URL("./src/app.wasm", import.meta.url).pathname;
const dbPath = process.argv[3] ?? ":memory:";
const db = new Database(dbPath);

const dec = new TextDecoder();
const enc = new TextEncoder();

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
    else if (tag === 3) vals.push(payload.slice());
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
  if (typeof value === "bigint") {
    const h = new Uint8Array(5);
    h[0] = 1;
    new DataView(h.buffer).setUint32(1, 8, true);
    const p = new Uint8Array(8);
    new DataView(p.buffer).setBigInt64(0, value, true);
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
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  const h = new Uint8Array(5);
  h[0] = 3;
  new DataView(h.buffer).setUint32(1, bytes.byteLength, true);
  parts.push(h, bytes);
}

let instance = null;
const imports = {
  env: {
    cf_do_sql(sqlPtr, sqlLen, paramsPtr, paramsLen, outPtr, outCap) {
      const mem = instance.exports.memory.buffer;
      const sql = dec.decode(new Uint8Array(mem, sqlPtr, sqlLen));
      const params = decodeParams(new Uint8Array(mem, paramsPtr, paramsLen));
      let rows = [];
      let changes = 0;
      let lastRowid = 0;
      try {
        const stmt = db.prepare(sql);
        if (stmt.readonly) {
          rows = stmt.values(...params);
        } else {
          const res = stmt.run(...params);
          changes = res.changes;
          lastRowid = Number(db.query("SELECT last_insert_rowid() AS id").get().id);
        }
      } catch (e) {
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
      const out = new Uint8Array(instance.exports.memory.buffer, outPtr, Math.min(total, outCap));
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

const bytes = await Bun.file(wasmPath).arrayBuffer();
const r = await WebAssembly.instantiate(bytes, imports);
instance = r.instance;
instance.exports.__wasm_call_ctors?.();

function check(cond, label) {
  console.log(`${cond ? "ok" : "FAIL"} - ${label}`);
  if (!cond) process.exit(1);
}

for (let i = 1; i <= 3; i++) {
  const rc = instance.exports.dosql_step();
  check(rc === i, `dosql_step #${i} -> ${rc}`);
}
const txn = instance.exports.dosql_txn();
check(txn === 101, `dosql_txn (Bun allows BEGIN) -> ${txn}`);
const after = instance.exports.dosql_step();
check(after === 5, `count after txn insert -> ${after}`);
console.log("DOSQL LOCALTEST PASS");
