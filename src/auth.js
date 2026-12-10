import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";
import { URL } from "node:url";
import { loadConfig } from "./config.js";
import { TOKENS_PATH } from "./paths.js";

const AUTH_BASE = "https://accounts.tiny.com.br/realms/tiny/protocol/openid-connect";
const AUTHORIZE_URL = `${AUTH_BASE}/auth`;
const TOKEN_URL = `${AUTH_BASE}/token`;

// Margem de segurança: renovamos o access_token um pouco antes de expirar
// de verdade, pra nunca correr o risco de uma tool disparar uma chamada
// com um token que expira no meio do caminho.
const REFRESH_SAFETY_MARGIN_MS = 60_000;

// A Tiny não manda "expires_in" pro refresh_token em todo lugar da doc,
// então usamos o valor deles (1 dia) como fallback caso a resposta não
// informe refresh_expires_in.
const DEFAULT_REFRESH_TTL_SECONDS = 24 * 60 * 60;

let authServer = null; // instância do servidor HTTP local de callback, se estiver rodando

function readTokens() {
  if (!fs.existsSync(TOKENS_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(TOKENS_PATH, "utf8"));
  } catch {
    return null;
  }
}

function writeTokens(tokens) {
  fs.writeFileSync(TOKENS_PATH, JSON.stringify(tokens, null, 2), {
    mode: 0o600,
  });
}

function tokensFromResponse(body) {
  const now = Date.now();
  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    access_expires_at: now + (body.expires_in ?? 4 * 60 * 60) * 1000,
    refresh_expires_at:
      now + (body.refresh_expires_in ?? DEFAULT_REFRESH_TTL_SECONDS) * 1000,
    obtained_at: now,
  };
}

async function requestToken(params) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `Falha ao obter token da Tiny (HTTP ${res.status}): ${text}`
    );
  }
  return JSON.parse(text);
}

export function buildAuthorizationUrl(state) {
  const config = loadConfig();
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("scope", "openid");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  return url.toString();
}

async function exchangeCodeForTokens(code) {
  const config = loadConfig();
  const body = await requestToken({
    grant_type: "authorization_code",
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
    code,
  });
  const tokens = tokensFromResponse(body);
  writeTokens(tokens);
  return tokens;
}

async function refreshTokens(refresh_token) {
  const config = loadConfig();
  const body = await requestToken({
    grant_type: "refresh_token",
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token,
  });
  const tokens = tokensFromResponse(body);
  writeTokens(tokens);
  return tokens;
}

/**
 * Garante um access_token válido para a próxima chamada à API da Tiny,
 * renovando via refresh_token quando necessário. Lança um erro com
 * instruções claras quando não há sessão nenhuma ou quando o refresh_token
 * também já expirou (nesses casos só reautenticar manualmente resolve —
 * a Tiny expira o refresh_token em ~1 dia sem uso, então isso é esperado
 * se o servidor ficar muito tempo sem ser usado).
 */
export async function ensureValidAccessToken(forceRefresh = false) {
  const tokens = readTokens();
  if (!tokens) {
    throw new Error(
      "Nenhuma sessão salva ainda. Rode a tool `olist_authenticate` primeiro " +
        "para autorizar o acesso à sua conta Tiny/Olist."
    );
  }

  if (
    !forceRefresh &&
    Date.now() < tokens.access_expires_at - REFRESH_SAFETY_MARGIN_MS
  ) {
    return tokens.access_token;
  }

  if (Date.now() >= tokens.refresh_expires_at) {
    throw new Error(
      "Sua sessão com a Tiny expirou (o refresh token dura só ~1 dia sem uso). " +
        "Rode a tool `olist_authenticate` de novo para reautorizar."
    );
  }

  const refreshed = await refreshTokens(tokens.refresh_token);
  return refreshed.access_token;
}

export function getAuthStatus() {
  const tokens = readTokens();
  if (!tokens) return { authenticated: false };
  const now = Date.now();
  return {
    authenticated: true,
    accessTokenValid: now < tokens.access_expires_at,
    accessTokenExpiresAt: new Date(tokens.access_expires_at).toISOString(),
    refreshTokenValid: now < tokens.refresh_expires_at,
    refreshTokenExpiresAt: new Date(tokens.refresh_expires_at).toISOString(),
  };
}

/**
 * Abre (se ainda não estiver aberto) um servidor HTTP local só pra capturar
 * o redirect do OAuth e trocar o `code` por tokens. Não bloqueia — a tool
 * que chama isso devolve a URL de autorização na hora e o login acontece
 * em paralelo, no navegador do usuário.
 */
export function startAuthFlow() {
  const config = loadConfig();
  const state = crypto.randomBytes(16).toString("hex");
  const authUrl = buildAuthorizationUrl(state);

  if (authServer) {
    return { authUrl, alreadyListening: true };
  }

  authServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://localhost:${config.port}`);
    if (reqUrl.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }

    const code = reqUrl.searchParams.get("code");
    const returnedState = reqUrl.searchParams.get("state");
    const errorParam = reqUrl.searchParams.get("error");

    if (errorParam) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<h1>Autorização negada</h1><p>${errorParam}</p>`);
      return;
    }
    if (returnedState !== state) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>state inválido</h1><p>Tente rodar olist_authenticate de novo.</p>");
      return;
    }

    try {
      await exchangeCodeForTokens(code);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<h1>Conectado!</h1><p>Pode fechar esta aba e voltar pro Claude.</p>"
      );
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<h1>Erro ao trocar o código por token</h1><p>${err.message}</p>`);
    } finally {
      // Um listener por processo é suficiente; fechamos depois de usado.
      authServer.close();
      authServer = null;
    }
  });

  authServer.listen(config.port);

  // Evita deixar o servidor pendurado pra sempre se o usuário nunca
  // completar o login (ex.: fechou a aba).
  setTimeout(() => {
    if (authServer) {
      authServer.close();
      authServer = null;
    }
  }, 10 * 60 * 1000).unref();

  return { authUrl, alreadyListening: false };
}
