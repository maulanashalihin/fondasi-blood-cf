// Cloudflare host for the fondasi-blood wasm entry.
//
// One Durable Object ("app") owns the whole app: every request
// loads the bsqlite DB image from DO storage, runs ONE synchronous
// fondasi_handle() call (the full Blood dispatch: routing,
// handlers, writer actor, Shim.Bsql in image mode), stores the
// exported image back, and only then answers — a response the
// client sees is always persisted. Requests serialize inside the
// DO, which matches the single-writer Blood design.
//
// Bridges for the two wasm imports: cf_now_ns (Date.now) and
// cf_random_fill (crypto.getRandomValues). No JSPI needed: JS
// marshals at request boundaries and the wasm call is synchronous.
//
// Known v1 limits: bodies are text (all fondasi routes are);
// /public/* hand files are not served (Blood MemFs is empty);
// Google OAuth client is stubbed off (env GOOGLE_* empty).
import wasmModule from "./app.wasm";

let instancePromise = null;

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
    const t0 = Date.now();
    try {
      const instance = await getInstance();
      const ex = instance.exports;
      const image = (await this.ctx.storage.get("img")) ?? new Uint8Array(0);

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

      const enc = new TextEncoder();
      const envB = enc.encode(envText);
      const reqB = enc.encode(reqText);
      const respCap = 1 << 20;
      const imgCap = Math.max(image.byteLength + (4 << 20), 4 << 20);
      const alloc = (n) => ex.blood_alloc(Math.max(n, 1), 16) >>> 0;
      const envPtr = alloc(envB.byteLength);
      const reqPtr = alloc(reqB.byteLength);
      const imgPtr = alloc(image.byteLength);
      const respPtr = alloc(respCap);
      const imgOutPtr = alloc(imgCap);
      let rc;
      let respText = "";
      let imageOut = new Uint8Array(0);
      try {
        new Uint8Array(ex.memory.buffer, envPtr, envB.byteLength).set(envB);
        new Uint8Array(ex.memory.buffer, reqPtr, reqB.byteLength).set(reqB);
        new Uint8Array(ex.memory.buffer, imgPtr, image.byteLength).set(image);
        rc = ex.fondasi_handle(
          envPtr, envB.byteLength,
          reqPtr, reqB.byteLength,
          imgPtr, image.byteLength,
          respPtr, respCap,
          imgOutPtr, imgCap,
        );
        if (rc >= 0n) {
          const respLen = Number(rc & 0xffffffffn);
          const imgLen = Number(rc >> 32n);
          respText = new TextDecoder().decode(
            new Uint8Array(ex.memory.buffer, respPtr, respLen),
          );
          imageOut = new Uint8Array(ex.memory.buffer, imgOutPtr, imgLen).slice();
        }
      } finally {
        ex.blood_free(envPtr, Math.max(envB.byteLength, 1));
        ex.blood_free(reqPtr, Math.max(reqB.byteLength, 1));
        ex.blood_free(imgPtr, Math.max(image.byteLength, 1));
        ex.blood_free(respPtr, respCap);
        ex.blood_free(imgOutPtr, imgCap);
      }
      if (rc < 0n) {
        dropInstance();
        return new Response(`fondasi_handle stage ${rc}\n`, { status: 502 });
      }
      await this.ctx.storage.put("img", imageOut);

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
