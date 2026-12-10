import { ensureValidAccessToken } from "./auth.js";

const API_BASE = "https://api.tiny.com.br/public-api/v3";

function buildQueryString(query = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

/**
 * Chamada autenticada à API oficial da Tiny/Olist v3.
 * Se o access_token expirar bem no meio (relógio dessincronizado, etc.),
 * fazemos uma única tentativa extra de refresh + retry antes de desistir.
 */
export async function tinyRequest(path, { method = "GET", query, body } = {}) {
  const doFetch = async (forceRefresh) => {
    const accessToken = await ensureValidAccessToken(forceRefresh);
    const url = `${API_BASE}${path}${buildQueryString(query)}`;
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return res;
  };

  let res = await doFetch(false);

  if (res.status === 401) {
    res = await doFetch(true);
  }

  const text = await res.text();
  const data = text ? JSON.parse(text) : null;

  if (!res.ok) {
    const message =
      (data && (data.message || data.error_description || data.error)) ||
      text ||
      `HTTP ${res.status}`;
    throw new Error(`Tiny API respondeu ${res.status} em ${path}: ${message}`);
  }

  return data;
}
