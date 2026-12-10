// Simula o provedor OAuth da Tiny pra testar o servidor de callback local
// e a troca code -> tokens, sem depender de rede/credenciais reais.
import fs from "node:fs";
import { startAuthFlow, getAuthStatus } from "../src/auth.js";
import { TOKENS_PATH } from "../src/paths.js";

if (fs.existsSync(TOKENS_PATH)) fs.unlinkSync(TOKENS_PATH);

const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  if (String(url).includes("protocol/openid-connect/token")) {
    return new Response(
      JSON.stringify({
        access_token: "fake-access-token",
        refresh_token: "fake-refresh-token",
        expires_in: 14400,
        refresh_expires_in: 86400,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  return realFetch(url, opts);
};

const { authUrl } = startAuthFlow();
const state = new URL(authUrl).searchParams.get("state");
console.log("state gerado:", state);

const callbackUrl = `http://localhost:8787/callback?code=fake-code&state=${state}`;
const res = await fetch(callbackUrl);
console.log("status do callback:", res.status);
console.log("body:", await res.text());

await new Promise((r) => setTimeout(r, 100));

console.log("tokens.json existe?", fs.existsSync(TOKENS_PATH));
console.log("auth status:", JSON.stringify(getAuthStatus(), null, 2));

process.exit(0);
