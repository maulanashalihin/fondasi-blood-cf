// Cloudflare host for the fondasi-blood wasm entry (fase 2:
// DO SQLite storage backend, no DB image marshaling).
//
// One Durable Object ("app") owns the app. Per request the JS
// host marshals env + request into the unary fondasi_handle()
// wasm export; SQL itself crosses back through the cf_do_sql
// import, executed synchronously over ctx.storage.sql against
// the current object's database (activeCtx is set for exactly
// the duration of the synchronous wasm call).
//
// Routes: /health answered here (static parity), /import-sql is
// a TEMPORARY one-time fase-2 migration route (remove after the
// image dump has been imported), everything else goes to Blood.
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
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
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
          cf_random_fill(ptr, len) {
            crypto.getRandomValues(
              new Uint8Array(instance.exports.memory.buffer, ptr, len),
            );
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

function dropInstance() {
  instancePromise = null;
}

const MARKER = "\n---BODY---\n";

export class FondasiDb {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    // Static liveness parity with the native reactor /health.
    if (url.pathname === "/health") {
      return new Response("ok\n");
    }
    // TEMP-MIGRATE (fase 2): import a sqlite .dump into DO SQL
    // inside one transactionSync. Remove after the one-time
    // migration from the bsqlite image has been verified.
    if (url.pathname === "/import-sql" && request.method === "POST") {
      try {
        const dump = await request.text();
        const stmts = dump
          .split(";\n")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
          .map((s) => s + ";");
        this.ctx.storage.transactionSync(() => {
          for (const stmt of stmts) this.ctx.storage.sql.exec(stmt);
        });
        const users = this.ctx.storage.sql.exec("SELECT COUNT(*) FROM users").raw().toArray();
        const todos = this.ctx.storage.sql.exec("SELECT COUNT(*) FROM todos").raw().toArray();
        return new Response(
          JSON.stringify({
            statements: stmts.length,
            users: Number(users[0][0]),
            todos: Number(todos[0][0]),
            dbSize: this.ctx.storage.sql.databaseSize,
          }) + "\n",
          { headers: { "content-type": "application/json" } },
        );
      } catch (e) {
        return new Response(`import failed: ${e}\n`, { status: 500 });
      }
    }
    const t0 = Date.now();
    try {
      const instance = await getInstance();
      const ex = instance.exports;
      const headLines = [`${request.method} ${url.pathname}${url.search}`];
      request.headers.forEach((v, k) => headLines.push(`${k}: ${v}`));
      const bodyText = request.method === "GET" || request.method === "HEAD"
        ? ""
        : await request.text();
      const reqText = headLines.join("\n") + "\n\n" + bodyText;

      const envText =
        `BASE_URL=${this.env.BASE_URL ?? url.origin}\n` +
        `APP_ENV=${this.env.APP_ENV ?? "prod"}\n` +
        `GOOGLE_CLIENT_ID=${this.env.GOOGLE_CLIENT_ID ?? ""}\n` +
        `GOOGLE_CLIENT_SECRET=${this.env.GOOGLE_CLIENT_SECRET ?? ""}\n`;

      const envB = enc.encode(envText);
      const reqB = enc.encode(reqText);
      const respCap = 1 << 20;
      const alloc = (n) => ex.blood_alloc(Math.max(n, 1), 16) >>> 0;
      const envPtr = alloc(envB.byteLength);
      const reqPtr = alloc(reqB.byteLength);
      const respPtr = alloc(respCap);
      let rc;
      let respText = "";
      try {
        new Uint8Array(ex.memory.buffer, envPtr, envB.byteLength).set(envB);
        new Uint8Array(ex.memory.buffer, reqPtr, reqB.byteLength).set(reqB);
        activeCtx = this.ctx;
        try {
          rc = ex.fondasi_handle(
            envPtr, envB.byteLength,
            reqPtr, reqB.byteLength,
            respPtr, respCap,
          );
        } finally {
          activeCtx = null;
        }
        if (rc >= 0n) {
          respText = dec.decode(
            new Uint8Array(ex.memory.buffer, respPtr, Number(rc)),
          );
        }
      } finally {
        ex.blood_free(envPtr, Math.max(envB.byteLength, 1));
        ex.blood_free(reqPtr, Math.max(reqB.byteLength, 1));
        ex.blood_free(respPtr, respCap);
      }
      if (rc < 0n) {
        dropInstance();
        return new Response(`fondasi_handle stage ${rc}\n`, { status: 502 });
      }
      const markerAt = respText.indexOf(MARKER);
      const head = respText.slice(0, markerAt).split("\n");
      const status = Number(head[0]);
      const contentType = head[1];
      const headers = new Headers();
      if (contentType) headers.set("Content-Type", contentType);
      for (const line of head.slice(2)) {
        const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
        const colon = clean.indexOf(":");
        if (colon > 0) headers.append(clean.slice(0, colon), clean.slice(colon + 1).trim());
      }
      headers.set("x-fondasi-ms", String(Date.now() - t0));
      return new Response(respText.slice(markerAt + MARKER.length), {
        status,
        headers,
      });
    } catch (e) {
      dropInstance();
      return new Response(`fondasi_handle threw: ${e}\n`, { status: 502 });
    }
  }
}

export default {
  async fetch(request, env) {
    const stub = env.DB.get(env.DB.idFromName("app"));
    return stub.fetch(request);
  },
};
