// Smoke test do worker bundlado, simulando o runtime da Cloudflare com
// Request/Response/fetch nativos do Node (todos Web Standard) + um KV falso
// em memória e a rede da Tiny mockada.
import worker from "./dist/worker.bundle.js";

function makeFakeKv() {
  const store = new Map();
  return {
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt && Date.now() > entry.expiresAt) {
        store.delete(key);
        return null;
      }
      return entry.value;
    },
    async put(key, value, opts = {}) {
      const expiresAt = opts.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : null;
      store.set(key, { value, expiresAt });
    },
    async delete(key) {
      store.delete(key);
    },
    _dump: () => Object.fromEntries(store),
  };
}

const env = {
  CLIENT_ID: "fake-client-id",
  CLIENT_SECRET: "fake-client-secret",
  TOKENS: makeFakeKv(),
};

const realFetch = global.fetch;
global.fetch = async (u, opts) => {
  const url = String(u);
  if (url.includes("protocol/openid-connect/token")) {
    return new Response(
      JSON.stringify({
        access_token: "fresh-access-token",
        refresh_token: "fresh-refresh-token",
        expires_in: 14400,
        refresh_expires_in: 86400,
      }),
      { status: 200 }
    );
  }
  if (url.includes("/public-api/v3/pedidos")) {
    return new Response(
      JSON.stringify({ itens: [{ id: 999, numeroPedido: 1 }], paginacao: { total: 1 } }),
      { status: 200 }
    );
  }
  return realFetch(u, opts);
};

const BASE = "https://olist-mcp-own.example.workers.dev";

// 1) health page
{
  const res = await worker.fetch(new Request(BASE + "/"), env);
  console.log("GET / ->", res.status);
}

// 2) /authorize deve redirecionar (302) pra accounts.tiny.com.br com state
let state;
{
  const res = await worker.fetch(new Request(BASE + "/authorize"), env);
  const location = res.headers.get("location");
  console.log("GET /authorize ->", res.status, location);
  state = new URL(location).searchParams.get("state");
}

// 3) /callback troca o code por tokens
{
  const res = await worker.fetch(
    new Request(`${BASE}/callback?code=fake-code&state=${state}`),
    env
  );
  console.log("GET /callback ->", res.status, await res.text());
}

// 4) MCP: initialize
async function mcpCall(body) {
  const res = await worker.fetch(
    new Request(BASE + "/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    }),
    env
  );
  const text = await res.text();
  return { status: res.status, text };
}

const init = await mcpCall({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke-test", version: "0.0.0" },
  },
});
console.log("\ninitialize ->", init.status, init.text.slice(0, 300));

const list = await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
console.log("\ntools/list ->", list.status, list.text.slice(0, 500));

const authStatus = await mcpCall({
  jsonrpc: "2.0",
  id: 3,
  method: "tools/call",
  params: { name: "olist_auth_status", arguments: {} },
});
console.log("\nolist_auth_status ->", authStatus.status, authStatus.text);

const pedidos = await mcpCall({
  jsonrpc: "2.0",
  id: 4,
  method: "tools/call",
  params: { name: "olist_pedidos_list", arguments: { limit: 5 } },
});
console.log("\nolist_pedidos_list ->", pedidos.status, pedidos.text);

process.exit(0);
