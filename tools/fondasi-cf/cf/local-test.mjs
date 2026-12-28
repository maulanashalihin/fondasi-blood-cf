// Local E2E harness for the CF wasm entry (fase 2: DO SQL backend).
// Drives fondasi_handle exactly like the Durable Object host will,
// with JS bridges: cf_now_ns, cf_random_fill, and cf_do_sql over
// bun:sqlite (file-backed, so an instance restart = new wasm
// instance over the same DB file). Proves register -> session ->
// todos and persistence across the restart.
//
// Usage: bun cf/local-test.mjs [app.wasm] [db-path]
import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";

const wasmPath = process.argv[2] ?? new URL("./src/app.wasm", import.meta.url).pathname;
const dbPath = process.argv[3] ?? "/tmp/fondasi-cf-local-test.db";
rmSync(dbPath, { force: true });
rmSync(dbPath + "-wal", { force: true });
rmSync(dbPath + "-shm", { force: true });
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
    cf_random_fill(ptr, len) {
      crypto.getRandomValues(new Uint8Array(instance.exports.memory.buffer, ptr, len));
      return 1;
    },
    cf_now_ns() {
      return BigInt(Date.now()) * 1000000n;
    },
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
        let stmt = null;
        const multi = params.length === 0 &&
          sql.split(";").map((s) => s.trim()).filter((s) => s.length > 0).length > 1;
        if (multi) {
          // Bun prepare() would silently run only the first statement;
          // db.exec runs the whole script (CF exec does this natively).
          db.exec(sql);
          rows = [];
        } else {
          try {
            stmt = db.prepare(sql);
          } catch {
            if (params.length === 0) {
              db.exec(sql);
              rows = [];
              stmt = null;
            } else {
              throw new Error("prepare failed");
            }
          }
        }
        if (stmt) {
          if (stmt.readonly) {
            rows = stmt.values(...params);
          } else {
            const res = stmt.run(...params);
            changes = res.changes;
            lastRowid = Number(db.query("SELECT last_insert_rowid() AS id").get().id);
          }
        }
      } catch (e) {
        if (process.env.DEBUG_SQL) console.error("[dosql]", sql.slice(0, 120), "ERR", String(e).slice(0, 200));
        return -2;
      }
      if (process.env.DEBUG_SQL) console.error("[dosql]", sql.slice(0, 120), "rows=", rows.length, "changes=", changes);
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
async function makeInstance() {
  const { instance: inst } = await WebAssembly.instantiate(bytes, imports);
  instance = inst;
  inst.exports.__wasm_call_ctors?.();
  return inst;
}

const ENV = "BASE_URL=https://example.com\nAPP_ENV=prod\n";

function handle(inst, method, path, headers, body) {
  const ex = inst.exports;
  const reqText =
    `${method} ${path}\n` +
    Object.entries(headers).map(([k, v]) => `${k}: ${v}\n`).join("") +
    `\n${body ?? ""}`;
  const envB = enc.encode(ENV);
  const reqB = enc.encode(reqText);
  const respCap = 1 << 20;
  const alloc = (n) => ex.blood_alloc(Math.max(n, 1), 16) >>> 0;
  const envPtr = alloc(envB.byteLength);
  const reqPtr = alloc(reqB.byteLength);
  const respPtr = alloc(respCap);
  new Uint8Array(ex.memory.buffer, envPtr, envB.byteLength).set(envB);
  new Uint8Array(ex.memory.buffer, reqPtr, reqB.byteLength).set(reqB);
  const rc = ex.fondasi_handle(envPtr, envB.byteLength, reqPtr, reqB.byteLength, respPtr, respCap);
  let parsed = null;
  if (rc >= 0n) {
    const raw = dec.decode(new Uint8Array(ex.memory.buffer, respPtr, Number(rc)));
    const marker = raw.indexOf("\n---BODY---\n");
    const head = raw.slice(0, marker).split("\n");
    parsed = {
      status: Number(head[0]),
      contentType: head[1],
      headers: head.slice(2).join("\n"),
      body: raw.slice(marker + "\n---BODY---\n".length),
    };
  }
  ex.blood_free(envPtr, Math.max(envB.byteLength, 1));
  ex.blood_free(reqPtr, Math.max(reqB.byteLength, 1));
  ex.blood_free(respPtr, respCap);
  if (rc < 0n) throw new Error(`fondasi_handle rc=${rc} for ${method} ${path}`);
  return parsed;
}

const jar = new Map();
function cookieHeader() {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}
function absorb(res) {
  for (const line of res.headers.split("\n")) {
    if (line.toLowerCase().startsWith("set-cookie:")) {
      const pair = line.slice(line.indexOf(":") + 1).trim().split(";")[0];
      const eq = pair.indexOf("=");
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
}
function csrf(res) {
  const m = res.body.match(/name="csrf_token" value="([^"]+)"/);
  if (!m) throw new Error("no csrf_token in body:\n" + res.body.slice(0, 500));
  return m[1];
}
function check(cond, label) {
  console.log(`${cond ? "ok" : "FAIL"} - ${label}`);
  if (!cond) process.exit(1);
}

let inst = await makeInstance();

let res = handle(inst, "GET", "/health", {}, "");
check(res.status === 200 && res.body === "ok\n", "GET /health");

res = handle(inst, "GET", "/register", {}, "");
check(res.status === 200, "GET /register 200");
const tok1 = csrf(res);
absorb(res);

const form = new URLSearchParams({ email: "ada@example.com", password: "password123", csrf_token: tok1 });
res = handle(inst, "POST", "/register", { Cookie: cookieHeader(), "Content-Type": "application/x-www-form-urlencoded" }, form.toString());
absorb(res);
check(res.status === 303, `POST /register 303 (got ${res.status}: ${res.body.slice(0, 200)})`);
check(jar.has("fondasi_session"), "session cookie set");

res = handle(inst, "GET", "/todos", { Cookie: cookieHeader() }, "");
check(res.status === 200, "GET /todos authed 200");
const tok2 = csrf(res);

const form2 = new URLSearchParams({ title: "Buy milk", csrf_token: tok2 });
res = handle(inst, "POST", "/todos", { Cookie: cookieHeader(), "Content-Type": "application/x-www-form-urlencoded" }, form2.toString());
absorb(res);
check(res.status === 200 || res.status === 303, `POST /todos (got ${res.status})`);

res = handle(inst, "GET", "/todos", { Cookie: cookieHeader() }, "");
check(res.body.includes("Buy milk"), "todos page lists created todo");

// Simulated isolate restart: fresh instance, same DB file.
inst = await makeInstance();
res = handle(inst, "GET", "/todos", { Cookie: cookieHeader() }, "");
check(res.status === 200 && res.body.includes("Buy milk"), "todos survive instance restart via DO SQL file");

console.log("LOCALTEST PASS");
