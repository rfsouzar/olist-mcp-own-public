import assert from "node:assert/strict";
import worker from "./src/worker-minimal.js";

function makeFakeKv() {
  const store = new Map();
  return {
    async get(key) {
      const e = store.get(key);
      if (!e) return null;
      if (e.expiresAt && Date.now() > e.expiresAt) { store.delete(key); return null; }
      return e.value;
    },
    async put(key, value, opts = {}) {
      store.set(key, { value, expiresAt: opts.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : null });
    },
    async delete(key) { store.delete(key); },
  };
}

const KEY = "chave-de-teste-123";
const env = { CLIENT_ID: "fake-client-id", CLIENT_SECRET: "fake-client-secret", MCP_ACCESS_KEY: KEY, TOKENS: makeFakeKv() };

const realFetch = global.fetch;
global.fetch = async (u, opts) => {
  const url = String(u);
  if (url.includes("protocol/openid-connect/token")) {
    return new Response(JSON.stringify({ access_token: "fresh", refresh_token: "fresh-r", expires_in: 14400, refresh_expires_in: 86400 }), { status: 200 });
  }
  if (url.includes("/public-api/v3/pedidos")) {
    return new Response(JSON.stringify({ itens: [{ id: 999, numeroPedido: 1 }] }), { status: 200 });
  }
  return realFetch(u, opts);
};

const BASE = "https://olist-mcp-own.example.workers.dev";

console.log("GET / ->", (await worker.fetch(new Request(BASE + "/"), env)).status);

// --- chave de acesso -------------------------------------------------------
const post = (path, e = env, headers = {}) =>
  worker.fetch(new Request(BASE + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list" }) }), e);
assert.equal((await post("/mcp")).status, 401, "/mcp sem chave deve dar 401");
assert.equal((await post("/mcp/errada")).status, 401, "chave errada deve dar 401");
assert.equal((await post("/mcp", env, { authorization: `Bearer ${KEY}` })).status, 200, "Bearer com a chave deve passar");
assert.equal((await post(`/mcp/${KEY}`, { ...env, MCP_ACCESS_KEY: undefined })).status, 503, "sem MCP_ACCESS_KEY deve falhar fechado");
assert.equal((await worker.fetch(new Request(BASE + "/authorize"), env)).status, 401, "/authorize sem chave deve dar 401");
console.log("chave de acesso -> ok (401 sem/errada, 200 com Bearer, 503 sem secret)");

const authRes = await worker.fetch(new Request(`${BASE}/authorize?key=${KEY}`), env);
assert.equal(authRes.status, 302);
const state = new URL(authRes.headers.get("location")).searchParams.get("state");
console.log("GET /authorize ->", authRes.status, "state:", state);

const cbRes = await worker.fetch(new Request(`${BASE}/callback?code=fake&state=${state}`), env);
console.log("GET /callback ->", cbRes.status, await cbRes.text());

async function mcp(body) {
  const res = await worker.fetch(new Request(`${BASE}/mcp/${KEY}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env);
  return { status: res.status, body: res.status === 202 ? null : await res.json() };
}

console.log("\ninitialize ->", JSON.stringify(await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })));

// notificação (sem id) -> 202, sem corpo
const notif = await worker.fetch(new Request(`${BASE}/mcp/${KEY}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }), env);
console.log("notifications/initialized ->", notif.status);

const tools = (await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" })).body.result.tools;
assert.equal(tools.length, 88);
console.log("\ntools/list -> count:", tools.length);

const authLink = (await mcp({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "olist_authenticate", arguments: {} } })).body.result.content[0].text;
assert.ok(authLink.includes(`/authorize?key=${KEY}`));
console.log("olist_authenticate -> link com ?key= ok");

console.log("\nolist_auth_status ->", JSON.stringify((await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "olist_auth_status", arguments: {} } })).body));

console.log("\nolist_pedidos_list ->", JSON.stringify((await mcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "olist_pedidos_list", arguments: { limit: 5 } } })).body));

console.log("\ntool desconhecida ->", JSON.stringify((await mcp({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nao_existe", arguments: {} } })).body));

console.log("\nmétodo desconhecido ->", JSON.stringify((await mcp({ jsonrpc: "2.0", id: 6, method: "foo/bar", params: {} })).body));

// simula token expirado + refresh_token também expirado -> erro amigável, sem crash
await env.TOKENS.put("tokens", JSON.stringify({ access_token: "x", refresh_token: "y", access_expires_at: 0, refresh_expires_at: 0 }));
console.log("\nsessão totalmente expirada ->", JSON.stringify((await mcp({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "olist_pedidos_list", arguments: {} } })).body));

process.exit(0);
