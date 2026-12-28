// Local E2E harness for the CF wasm entry (no Cloudflare): drives
// fondasi_handle exactly like the Durable Object host will, with
// JS bridges for cf_now_ns / cf_random_fill. Proves the register ->
// session -> todos flow and image persistence across a simulated
// isolate restart (fresh instance + exported image).
//
// Usage: bun cf/local-test.mjs [app.wasm]   (default cf/src/app.wasm)
import { readFileSync } from "node:fs";

const wasmPath = process.argv[2] ?? new URL("./src/app.wasm", import.meta.url).pathname;
const bytes = readFileSync(wasmPath);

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
  },
};

async function makeInstance() {
  const { instance: inst } = await WebAssembly.instantiate(bytes, imports);
  instance = inst;
  inst.exports.__wasm_call_ctors?.();
  return inst;
}

const ENV = "BASE_URL=https://example.com\nAPP_ENV=prod\n";

function handle(inst, method, path, headers, body, image) {
  const ex = inst.exports;
  const reqText =
    `${method} ${path}\n` +
    Object.entries(headers).map(([k, v]) => `${k}: ${v}\n`).join("") +
    `\n${body ?? ""}`;
  const enc = new TextEncoder();
  const envB = enc.encode(ENV);
  const reqB = enc.encode(reqText);
  const respCap = 1 << 20;
  const imgCap = Math.max(image.byteLength + (2 << 20), 2 << 20);
  const alloc = (n) => ex.blood_alloc(Math.max(n, 1), 16) >>> 0;
  const envPtr = alloc(envB.byteLength);
  const reqPtr = alloc(reqB.byteLength);
  const imgPtr = alloc(image.byteLength);
  const respPtr = alloc(respCap);
  const imgOutPtr = alloc(imgCap);
  new Uint8Array(ex.memory.buffer, envPtr, envB.byteLength).set(envB);
  new Uint8Array(ex.memory.buffer, reqPtr, reqB.byteLength).set(reqB);
  new Uint8Array(ex.memory.buffer, imgPtr, image.byteLength).set(image);
  const rc = ex.fondasi_handle(envPtr, envB.byteLength, reqPtr, reqB.byteLength, imgPtr, image.byteLength, respPtr, respCap, imgOutPtr, imgCap);
  let parsed = null;
  if (rc >= 0n) {
    const respLen = Number(rc & 0xffffffffn);
    const imgLen = Number(rc >> 32n);
    const raw = new TextDecoder().decode(new Uint8Array(ex.memory.buffer, respPtr, respLen));
    const marker = raw.indexOf("\n---BODY---\n");
    const head = raw.slice(0, marker).split("\n");
    parsed = {
      status: Number(head[0]),
      contentType: head[1],
      headers: head.slice(2).join("\n"),
      body: raw.slice(marker + "\n---BODY---\n".length),
      imageOut: new Uint8Array(ex.memory.buffer, imgOutPtr, imgLen).slice(),
    };
  }
  ex.blood_free(envPtr, Math.max(envB.byteLength, 1));
  ex.blood_free(reqPtr, Math.max(reqB.byteLength, 1));
  ex.blood_free(imgPtr, Math.max(image.byteLength, 1));
  ex.blood_free(respPtr, respCap);
  ex.blood_free(imgOutPtr, imgCap);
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

let image = new Uint8Array(0);
let inst = await makeInstance();

let res = handle(inst, "GET", "/health", {}, "", image);
image = res.imageOut;
check(res.status === 200 && res.body === "ok\n", "GET /health");

res = handle(inst, "GET", "/register", {}, "", image);
image = res.imageOut;
absorb(res);
check(res.status === 200, "GET /register 200");
const tok1 = csrf(res);

const form = new URLSearchParams({ email: "ada@example.com", password: "password123", csrf_token: tok1 });
res = handle(inst, "POST", "/register", { Cookie: cookieHeader(), "Content-Type": "application/x-www-form-urlencoded" }, form.toString(), image);
image = res.imageOut;
absorb(res);
check(res.status === 303, `POST /register 303 (got ${res.status}: ${res.body.slice(0, 200)})`);
check(jar.has("fondasi_session"), "session cookie set");

res = handle(inst, "GET", "/todos", { Cookie: cookieHeader() }, "", image);
image = res.imageOut;
check(res.status === 200, "GET /todos authed 200");
const tok2 = csrf(res);

const form2 = new URLSearchParams({ title: "Buy milk", csrf_token: tok2 });
res = handle(inst, "POST", "/todos", { Cookie: cookieHeader(), "Content-Type": "application/x-www-form-urlencoded" }, form2.toString(), image);
image = res.imageOut;
absorb(res);
check(res.status === 200 || res.status === 303, `POST /todos (got ${res.status})`);

res = handle(inst, "GET", "/todos", { Cookie: cookieHeader() }, "", image);
image = res.imageOut;
check(res.body.includes("Buy milk"), "todos page lists created todo");
check(image.byteLength >= 8192, `image exported (${image.byteLength} bytes)`);

// Simulated isolate restart: fresh instance, only the image carries over.
inst = await makeInstance();
res = handle(inst, "GET", "/todos", { Cookie: cookieHeader() }, "", image);
image = res.imageOut;
check(res.status === 200 && res.body.includes("Buy milk"), "todos survive isolate restart via image");

console.log("LOCALTEST PASS");
