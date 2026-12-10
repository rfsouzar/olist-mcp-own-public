import fs from "node:fs";
import { CONFIG_PATH } from "./paths.js";

let cached = null;

/**
 * Lê config.json (criado pelo usuário a partir de config.example.json).
 * Lançamos um erro com instruções claras em vez de deixar o processo
 * quebrar com uma stack trace confusa — quem lê isso normalmente é o
 * próprio usuário, via mensagem de erro de uma tool no Claude.
 */
export function loadConfig() {
  if (cached) return cached;

  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(
      `config.json não encontrado em ${CONFIG_PATH}.\n` +
        "Copie config.example.json para config.json e preencha clientId, " +
        "clientSecret e redirectUri com os dados do aplicativo que você " +
        "criou em https://app.tiny.com.br (Configurações > Aplicativos)."
    );
  }

  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));

  for (const field of ["clientId", "clientSecret", "redirectUri"]) {
    if (!raw[field]) {
      throw new Error(
        `config.json está sem o campo obrigatório "${field}". ` +
          "Confira os dados do aplicativo criado no Tiny/Olist."
      );
    }
  }

  cached = {
    clientId: raw.clientId,
    clientSecret: raw.clientSecret,
    redirectUri: raw.redirectUri,
    port: raw.port || 8787,
  };
  return cached;
}
