// Testa tinyRequest: caminho feliz e o retry automático em 401 (token expirado
// no meio do caminho), tudo com fetch mockado.
import fs from "node:fs";
import { TOKENS_PATH } from "../src/paths.js";
import { tinyRequest } from "../src/tinyClient.js";

const now = Date.now();
fs.writeFileSync(
  TOKENS_PATH,
  JSON.stringify({
    access_token: "stale-token",
    refresh_token: "still-valid-refresh",
    access_expires_at: now + 4 * 60 * 60 * 1000,
    refresh_expires_at: now + 24 * 60 * 60 * 1000,
    obtained_at: now,
  })
);

let tokenCalls = 0;
let apiCalls = 0;

global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.includes("protocol/openid-connect/token")) {
    tokenCalls++;
    return new Response(
      JSON.stringify({
        access_token: "fresh-token",
        refresh_token: "still-valid-refresh",
        expires_in: 14400,
        refresh_expires_in: 86400,
      }),
      { status: 200 }
    );
  }
  if (u.includes("/public-api/v3/pedidos")) {
    apiCalls++;
    const auth = opts.headers.Authorization;
    if (auth === "Bearer stale-token") {
      // Simula a Tiny recusando um token que, do nosso lado, parecia válido.
      return new Response(JSON.stringify({ error: "token expirado" }), { status: 401 });
    }
    if (auth === "Bearer fresh-token") {
      return new Response(JSON.stringify({ itens: [{ id: 1, numeroPedido: 42 }] }), { status: 200 });
    }
  }
  throw new Error(`chamada inesperada em teste: ${u}`);
};

const result = await tinyRequest("/pedidos", { query: { limit: 5 } });
console.log("resultado:", JSON.stringify(result));
console.log("chamadas ao endpoint de token:", tokenCalls, "(esperado: 1)");
console.log("chamadas à API pedidos:", apiCalls, "(esperado: 2 -> 401 depois 200)");

if (tokenCalls !== 1 || apiCalls !== 2 || result.itens[0].numeroPedido !== 42) {
  console.error("FALHOU");
  process.exit(1);
}
console.log("OK: retry automático em 401 funcionou.");
process.exit(0);
