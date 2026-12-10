// Autenticação OAuth com a Tiny/Olist, adaptada para Cloudflare Workers:
// nada de arquivo local — o "tokens.json" vira uma chave no KV, e o
// servidor HTTP local vira o próprio Worker respondendo em /authorize e
// /callback.

const AUTH_BASE = "https://accounts.tiny.com.br/realms/tiny/protocol/openid-connect";
const AUTHORIZE_URL = `${AUTH_BASE}/auth`;
const TOKEN_URL = `${AUTH_BASE}/token`;

const REFRESH_SAFETY_MARGIN_MS = 60_000;
const DEFAULT_REFRESH_TTL_SECONDS = 24 * 60 * 60; // fallback: doc da Tiny diz ~1 dia
const TOKENS_KEY = "tokens";

function tokensFromResponse(body) {
  const now = Date.now();
  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    access_expires_at: now + (body.expires_in ?? 4 * 60 * 60) * 1000,
    refresh_expires_at:
      now + (body.refresh_expires_in ?? DEFAULT_REFRESH_TTL_SECONDS) * 1000,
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
    throw new Error(`Falha ao obter token da Tiny (HTTP ${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

function requireClientCredentials(env) {
  if (!env.CLIENT_ID || !env.CLIENT_SECRET) {
    throw new Error(
      "CLIENT_ID/CLIENT_SECRET ainda não configurados neste Worker. " +
        "Crie o aplicativo no Tiny (Configurações > Aplicativos) usando " +
        "esta URL + /callback como redirect URI, e peça pra configurar " +
        "os secrets no Worker com os dados gerados."
    );
  }
}

export function buildAuthorizationUrl(env, redirectUri, state) {
  requireClientCredentials(env);
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("client_id", env.CLIENT_ID);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", "openid");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  return url.toString();
}

export async function exchangeCodeForTokens(env, redirectUri, code) {
  requireClientCredentials(env);
  const body = await requestToken({
    grant_type: "authorization_code",
    client_id: env.CLIENT_ID,
    client_secret: env.CLIENT_SECRET,
    redirect_uri: redirectUri,
    code,
  });
  const tokens = tokensFromResponse(body);
  await env.TOKENS.put(TOKENS_KEY, JSON.stringify(tokens));
  return tokens;
}

async function refreshTokens(env, refresh_token) {
  requireClientCredentials(env);
  const body = await requestToken({
    grant_type: "refresh_token",
    client_id: env.CLIENT_ID,
    client_secret: env.CLIENT_SECRET,
    refresh_token,
  });
  const tokens = tokensFromResponse(body);
  await env.TOKENS.put(TOKENS_KEY, JSON.stringify(tokens));
  return tokens;
}

/**
 * Garante um access_token válido, renovando via refresh_token quando
 * necessário. Cada chamada lê o KV do zero (sem cache em memória) porque
 * uma Worker isolate não tem garantia de sobreviver entre requisições —
 * o KV é a única fonte de verdade persistente aqui.
 */
export async function ensureValidAccessToken(env, forceRefresh = false) {
  const raw = await env.TOKENS.get(TOKENS_KEY);
  if (!raw) {
    throw new Error(
      "Nenhuma sessão salva ainda. Abra /authorize neste servidor (link " +
        "devolvido pela tool olist_authenticate) para autorizar o acesso " +
        "à sua conta Tiny/Olist."
    );
  }
  const tokens = JSON.parse(raw);

  if (
    !forceRefresh &&
    Date.now() < tokens.access_expires_at - REFRESH_SAFETY_MARGIN_MS
  ) {
    return tokens.access_token;
  }

  if (Date.now() >= tokens.refresh_expires_at) {
    throw new Error(
      "Sua sessão com a Tiny expirou (o refresh token dura só ~1 dia sem " +
        "uso). Rode a tool `olist_authenticate` de novo para reautorizar."
    );
  }

  const refreshed = await refreshTokens(env, tokens.refresh_token);
  return refreshed.access_token;
}

export async function getAuthStatus(env) {
  const raw = await env.TOKENS.get(TOKENS_KEY);
  if (!raw) return { authenticated: false };
  const tokens = JSON.parse(raw);
  const now = Date.now();
  return {
    authenticated: true,
    accessTokenValid: now < tokens.access_expires_at,
    accessTokenExpiresAt: new Date(tokens.access_expires_at).toISOString(),
    refreshTokenValid: now < tokens.refresh_expires_at,
    refreshTokenExpiresAt: new Date(tokens.refresh_expires_at).toISOString(),
  };
}

// CSRF do fluxo OAuth: como o Worker não tem memória persistente entre
// requisições, o "state" também precisa passar pelo KV (com TTL curto —
// só precisa sobreviver ao tempo de login no navegador).
export async function saveOAuthState(env, state) {
  await env.TOKENS.put(`oauth_state:${state}`, "1", { expirationTtl: 600 });
}

export async function consumeOAuthState(env, state) {
  const key = `oauth_state:${state}`;
  const exists = await env.TOKENS.get(key);
  if (exists) await env.TOKENS.delete(key);
  return Boolean(exists);
}
