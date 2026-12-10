// Servidor MCP remoto para a Tiny/Olist ERP, pronto pra rodar como
// Cloudflare Worker — sem bundler e sem o SDK oficial do MCP.
//
// Por quê sem o SDK? O @modelcontextprotocol/sdk (+ zod) bundlado dá umas
// 580KB minificado. Pra publicar aqui eu preciso colar o conteúdo inteiro
// do arquivo numa chamada de ferramenta de deploy — um blob desse tamanho
// tem risco real de corromper na transcrição. Implementando à mão só o
// pedaço do protocolo MCP que a gente usa (initialize, tools/list,
// tools/call sobre JSON-RPC 2.0, transporte "Streamable HTTP" em modo
// stateless/JSON) o arquivo inteiro fica  nessa faixa de ~20KB, e dá pra
// colar com segurança. O formato das respostas foi validado batendo contra
// o SDK oficial de verdade antes (ver cloudflare/test-worker.mjs no
// projeto local) — os dois devolvem exatamente o mesmo shape de JSON-RPC.

// ---------------------------------------------------------------------------
// OAuth com a Tiny/Olist (accounts.tiny.com.br) + storage em KV
// ---------------------------------------------------------------------------

const AUTH_BASE = "https://accounts.tiny.com.br/realms/tiny/protocol/openid-connect";
const AUTHORIZE_URL = `${AUTH_BASE}/auth`;
const TOKEN_URL = `${AUTH_BASE}/token`;
const API_BASE = "https://api.tiny.com.br/public-api/v3";

const REFRESH_SAFETY_MARGIN_MS = 60_000;
const DEFAULT_REFRESH_TTL_SECONDS = 24 * 60 * 60;
const TOKENS_KEY = "tokens";

function requireClientCredentials(env) {
  if (!env.CLIENT_ID || !env.CLIENT_SECRET) {
    throw new Error(
      "CLIENT_ID/CLIENT_SECRET ainda não configurados neste Worker. Crie o " +
        "aplicativo no Tiny (Configurações > Aplicativos) usando esta URL + " +
        "/callback como redirect URI, e configure os dois secrets no Worker."
    );
  }
}

async function requestToken(params) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Falha ao obter token da Tiny (HTTP ${res.status}): ${text}`);
  return JSON.parse(text);
}

function tokensFromResponse(body) {
  const now = Date.now();
  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    access_expires_at: now + (body.expires_in ?? 4 * 60 * 60) * 1000,
    refresh_expires_at: now + (body.refresh_expires_in ?? DEFAULT_REFRESH_TTL_SECONDS) * 1000,
  };
}

function buildAuthorizationUrl(env, redirectUri, state) {
  requireClientCredentials(env);
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("client_id", env.CLIENT_ID);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", "openid");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  return url.toString();
}

async function exchangeCodeForTokens(env, redirectUri, code) {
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

async function ensureValidAccessToken(env, forceRefresh = false) {
  const raw = await env.TOKENS.get(TOKENS_KEY);
  if (!raw) {
    throw new Error(
      "Nenhuma sessão salva ainda. Abra /authorize neste servidor (link " +
        "devolvido pela tool olist_authenticate) para autorizar o acesso à " +
        "sua conta Tiny/Olist."
    );
  }
  const tokens = JSON.parse(raw);
  if (!forceRefresh && Date.now() < tokens.access_expires_at - REFRESH_SAFETY_MARGIN_MS) {
    return tokens.access_token;
  }
  if (Date.now() >= tokens.refresh_expires_at) {
    throw new Error(
      "Sua sessão com a Tiny expirou (refresh token dura ~1 dia sem uso). " +
        "Rode a tool `olist_authenticate` de novo para reautorizar."
    );
  }
  const refreshed = await refreshTokens(env, tokens.refresh_token);
  return refreshed.access_token;
}

async function getAuthStatus(env) {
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

async function saveOAuthState(env, state) {
  await env.TOKENS.put(`oauth_state:${state}`, "1", { expirationTtl: 600 });
}

async function consumeOAuthState(env, state) {
  const key = `oauth_state:${state}`;
  const exists = await env.TOKENS.get(key);
  if (exists) await env.TOKENS.delete(key);
  return Boolean(exists);
}

function buildQueryString(query = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

async function tinyRequest(env, path, { method = "GET", query, body } = {}) {
  const doFetch = async (forceRefresh) => {
    const accessToken = await ensureValidAccessToken(env, forceRefresh);
    const url = `${API_BASE}${path}${buildQueryString(query)}`;
    return fetch(url, {
      method,
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  };
  let res = await doFetch(false);
  if (res.status === 401) res = await doFetch(true);
  const text = await res.text();
  // Endpoints de escrita podem responder 204 sem corpo, ou texto não-JSON.
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    let message =
      (data && (data.mensagem || data.message || data.error_description || data.error)) || text || `HTTP ${res.status}`;
    // Erros de validação da Tiny vêm em `detalhes: [{ campo, mensagem }]`.
    if (data && Array.isArray(data.detalhes) && data.detalhes.length) {
      message += " | " + data.detalhes.map((d) => `${d.campo}: ${d.mensagem}`).join("; ");
    }
    throw new Error(`Tiny API respondeu ${res.status} em ${path}: ${message}`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Definição das tools (nome, descrição, JSON Schema de entrada, handler)
// ---------------------------------------------------------------------------

function textResult(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text }] };
}
function errorResult(err) {
  return { content: [{ type: "text", text: `Erro: ${err.message}` }], isError: true };
}
// Tools de escrita: a Tiny às vezes devolve corpo vazio (204) — nesse caso
// responde { sucesso: true } pra deixar claro que a operação passou.
function writeResult(value) {
  return textResult(value ?? { sucesso: true });
}

// Fragmentos reutilizados de JSON Schema (paginação padrão da API Tiny v3).
const PAG = {
  limit: { type: "integer", minimum: 1, maximum: 100, description: "Limite da paginação (padrão 100)" },
  offset: { type: "integer", minimum: 0, description: "Offset da paginação (padrão 0)" },
};
const ORDER_BY = { type: "string", enum: ["asc", "desc"] };

function makeTools(env, baseUrl) {
  return [
    {
      name: "olist_authenticate",
      description:
        "Retorna o link para autorizar o acesso à sua conta Tiny/Olist. Abra-o no " +
        "navegador e faça login — depois disso as outras tools olist_* já funcionam. " +
        "Rode de novo sempre que uma tool disser que a sessão expirou.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async () =>
        textResult(
          `Abra este link no navegador para autorizar o acesso à sua conta Tiny/Olist:\n\n` +
            `${baseUrl}/authorize?key=${encodeURIComponent(env.MCP_ACCESS_KEY || "")}`
        ),
    },
    {
      name: "olist_auth_status",
      description: "Mostra se há uma sessão salva com a Tiny/Olist e quando ela expira.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async () => textResult(await getAuthStatus(env)),
    },
    {
      name: "olist_pedidos_list",
      description: "Lista pedidos de venda (GET /pedidos) com filtros opcionais.",
      inputSchema: {
        type: "object",
        properties: {
          numero: { type: "integer", description: "Número do pedido" },
          nomeCliente: { type: "string" },
          cpfCnpj: { type: "string" },
          dataInicial: { type: "string", description: "YYYY-MM-DD — data de criação do pedido" },
          dataFinal: { type: "string", description: "YYYY-MM-DD — data de criação do pedido" },
          situacao: {
            type: "integer",
            minimum: 0,
            maximum: 9,
            description:
              "0 Aberta, 1 Faturada, 2 Cancelada, 3 Aprovada, 4 Preparando envio, 5 Enviada, " +
              "6 Entregue, 7 Pronto envio, 8 Dados incompletos, 9 Não entregue",
          },
          origemPedido: { type: "integer", enum: [0, 1], description: "0 Venda, 1 PDV" },
          orderBy: { type: "string", enum: ["asc", "desc"] },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          offset: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/pedidos", { query: args })),
    },
    {
      name: "olist_pedidos_get",
      description: "Detalha um pedido específico (GET /pedidos/{idPedido}), incluindo itens.",
      inputSchema: {
        type: "object",
        properties: { idPedido: { type: "string", description: "ID interno do pedido (campo `id` de olist_pedidos_list)" } },
        required: ["idPedido"],
        additionalProperties: false,
      },
      handler: async ({ idPedido }) => textResult(await tinyRequest(env, `/pedidos/${idPedido}`)),
    },
    {
      name: "olist_contatos_list",
      description: "Lista contatos/clientes (GET /contatos) com filtros opcionais.",
      inputSchema: {
        type: "object",
        properties: {
          nome: { type: "string" },
          situacao: { type: "string", enum: ["B", "A", "I", "E"], description: "B ativo, A ativo c/ acesso, I inativo, E excluído" },
          cpfCnpj: { type: "string" },
          celular: { type: "string" },
          orderBy: { type: "string", enum: ["asc", "desc"] },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          offset: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/contatos", { query: args })),
    },
    {
      name: "olist_contatos_get",
      description: "Detalha um contato específico (GET /contatos/{idContato}), incluindo e-mail e telefone.",
      inputSchema: {
        type: "object",
        properties: { idContato: { type: "string" } },
        required: ["idContato"],
        additionalProperties: false,
      },
      handler: async ({ idContato }) => textResult(await tinyRequest(env, `/contatos/${idContato}`)),
    },
    {
      name: "olist_produtos_list",
      description: "Lista produtos (GET /produtos) com filtros opcionais.",
      inputSchema: {
        type: "object",
        properties: {
          nome: { type: "string" },
          codigo: { type: "string" },
          situacao: { type: "string", enum: ["A", "I", "E"], description: "A ativo, I inativo, E excluído" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          offset: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/produtos", { query: args })),
    },
    {
      name: "olist_produtos_get",
      description: "Detalha um produto específico (GET /produtos/{idProduto}).",
      inputSchema: {
        type: "object",
        properties: { idProduto: { type: "string" } },
        required: ["idProduto"],
        additionalProperties: false,
      },
      handler: async ({ idProduto }) => textResult(await tinyRequest(env, `/produtos/${idProduto}`)),
    },
    {
      name: "olist_estoque_get",
      description: "Consulta o saldo de estoque de um produto (GET /estoque/{idProduto}).",
      inputSchema: {
        type: "object",
        properties: { idProduto: { type: "string" } },
        required: ["idProduto"],
        additionalProperties: false,
      },
      handler: async ({ idProduto }) => textResult(await tinyRequest(env, `/estoque/${idProduto}`)),
    },
    {
      name: "olist_estoque_logs_list",
      description: "Lista o histórico de movimentações de estoque de um produto (GET /estoque/{idProduto}/logs-movimentacao).",
      inputSchema: {
        type: "object",
        properties: {
          idProduto: { type: "string" },
          dataInicio: { type: "string", description: "YYYY-MM-DD" },
          dataFim: { type: "string", description: "YYYY-MM-DD" },
          tipo: { type: "string", enum: ["E", "S", "B"], description: "E entrada, S saída, B balanço" },
          idDeposito: { type: "integer" },
          ...PAG,
        },
        required: ["idProduto"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, ...query }) => textResult(await tinyRequest(env, `/estoque/${idProduto}/logs-movimentacao`, { query })),
    },

    // --- Categorias --------------------------------------------------------
    {
      name: "olist_categorias_get",
      description: "Detalha uma categoria de produto (GET /categorias/{idCategoria}).",
      inputSchema: { type: "object", properties: { idCategoria: { type: "string" } }, required: ["idCategoria"], additionalProperties: false },
      handler: async ({ idCategoria }) => textResult(await tinyRequest(env, `/categorias/${idCategoria}`)),
    },
    {
      name: "olist_categorias_arvore_list",
      description: "Lista a árvore completa de categorias de produtos (GET /categorias/todas).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async () => textResult(await tinyRequest(env, "/categorias/todas")),
    },
    {
      name: "olist_categorias_receita_despesa_list",
      description: "Lista categorias financeiras de receita e despesa (GET /categorias-receita-despesa).",
      inputSchema: {
        type: "object",
        properties: { descricao: { type: "string" }, grupo: { type: "string" }, orderBy: ORDER_BY, ...PAG },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/categorias-receita-despesa", { query: args })),
    },

    // --- Contas a pagar ------------------------------------------------------
    {
      name: "olist_contas_pagar_get",
      description: "Detalha uma conta a pagar (GET /contas-pagar/{idContaPagar}).",
      inputSchema: { type: "object", properties: { idContaPagar: { type: "string" } }, required: ["idContaPagar"], additionalProperties: false },
      handler: async ({ idContaPagar }) => textResult(await tinyRequest(env, `/contas-pagar/${idContaPagar}`)),
    },
    {
      name: "olist_contas_pagar_list",
      description: "Lista contas a pagar (GET /contas-pagar) com filtros opcionais.",
      inputSchema: {
        type: "object",
        properties: {
          nomeCliente: { type: "string" },
          situacao: { type: "string", enum: ["aberto", "cancelada", "pago", "parcial", "prevista", "atrasadas", "emissao"] },
          dataInicialEmissao: { type: "string", description: "YYYY-MM-DD" },
          dataFinalEmissao: { type: "string", description: "YYYY-MM-DD" },
          dataInicialVencimento: { type: "string", description: "YYYY-MM-DD" },
          dataFinalVencimento: { type: "string", description: "YYYY-MM-DD" },
          numeroDocumento: { type: "string" },
          marcadores: { type: "array", items: { type: "string" } },
          idContato: { type: "integer" },
          orderBy: ORDER_BY,
          ...PAG,
        },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/contas-pagar", { query: args })),
    },
    {
      name: "olist_contas_pagar_marcadores_list",
      description: "Lista os marcadores de uma conta a pagar (GET /contas-pagar/{idContaPagar}/marcadores).",
      inputSchema: { type: "object", properties: { idContaPagar: { type: "string" } }, required: ["idContaPagar"], additionalProperties: false },
      handler: async ({ idContaPagar }) => textResult(await tinyRequest(env, `/contas-pagar/${idContaPagar}/marcadores`)),
    },
    {
      name: "olist_contas_pagar_recebimentos_list",
      description: "Lista os recebimentos/baixas de uma conta a pagar (GET /contas-pagar/{idContaPagar}/recebimentos).",
      inputSchema: { type: "object", properties: { idContaPagar: { type: "string" } }, required: ["idContaPagar"], additionalProperties: false },
      handler: async ({ idContaPagar }) => textResult(await tinyRequest(env, `/contas-pagar/${idContaPagar}/recebimentos`)),
    },

    // --- Contas a receber ------------------------------------------------------
    {
      name: "olist_contas_receber_get",
      description: "Detalha uma conta a receber (GET /contas-receber/{idContaReceber}).",
      inputSchema: { type: "object", properties: { idContaReceber: { type: "string" } }, required: ["idContaReceber"], additionalProperties: false },
      handler: async ({ idContaReceber }) => textResult(await tinyRequest(env, `/contas-receber/${idContaReceber}`)),
    },
    {
      name: "olist_contas_receber_list",
      description: "Lista contas a receber (GET /contas-receber) com filtros opcionais.",
      inputSchema: {
        type: "object",
        properties: {
          nomeCliente: { type: "string" },
          situacao: { type: "string", enum: ["aberto", "cancelada", "pago", "parcial", "prevista", "atrasadas", "emissao"] },
          dataInicialEmissao: { type: "string", description: "YYYY-MM-DD" },
          dataFinalEmissao: { type: "string", description: "YYYY-MM-DD" },
          dataInicialVencimento: { type: "string", description: "YYYY-MM-DD" },
          dataFinalVencimento: { type: "string", description: "YYYY-MM-DD" },
          numeroDocumento: { type: "string" },
          numeroBanco: { type: "string" },
          idNota: { type: "integer" },
          idVenda: { type: "integer" },
          marcadores: { type: "array", items: { type: "string" } },
          orderBy: ORDER_BY,
          ...PAG,
        },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/contas-receber", { query: args })),
    },
    {
      name: "olist_contas_receber_marcadores_list",
      description: "Lista os marcadores de uma conta a receber (GET /contas-receber/{idContaReceber}/marcadores).",
      inputSchema: { type: "object", properties: { idContaReceber: { type: "string" } }, required: ["idContaReceber"], additionalProperties: false },
      handler: async ({ idContaReceber }) => textResult(await tinyRequest(env, `/contas-receber/${idContaReceber}/marcadores`)),
    },
    {
      name: "olist_contas_receber_recebimentos_list",
      description: "Lista os recebimentos/baixas de uma conta a receber (GET /contas-receber/{idContaReceber}/recebimentos).",
      inputSchema: { type: "object", properties: { idContaReceber: { type: "string" } }, required: ["idContaReceber"], additionalProperties: false },
      handler: async ({ idContaReceber }) => textResult(await tinyRequest(env, `/contas-receber/${idContaReceber}/recebimentos`)),
    },

    // --- Contatos (extras) ---------------------------------------------------
    {
      name: "olist_contatos_pessoas_list",
      description: "Lista as pessoas de contato de um contato (GET /contatos/{idContato}/pessoas).",
      inputSchema: { type: "object", properties: { idContato: { type: "string" } }, required: ["idContato"], additionalProperties: false },
      handler: async ({ idContato }) => textResult(await tinyRequest(env, `/contatos/${idContato}/pessoas`)),
    },
    {
      name: "olist_contatos_pessoas_get",
      description: "Detalha uma pessoa de contato específica (GET /contatos/{idContato}/pessoas/{idPessoaContato}).",
      inputSchema: {
        type: "object",
        properties: { idContato: { type: "string" }, idPessoaContato: { type: "string" } },
        required: ["idContato", "idPessoaContato"],
        additionalProperties: false,
      },
      handler: async ({ idContato, idPessoaContato }) => textResult(await tinyRequest(env, `/contatos/${idContato}/pessoas/${idPessoaContato}`)),
    },
    {
      name: "olist_contatos_tipos_list",
      description: "Lista os tipos de contato cadastrados (GET /contatos/tipos).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async () => textResult(await tinyRequest(env, "/contatos/tipos")),
    },

    // --- CRM -----------------------------------------------------------------
    {
      name: "olist_crm_assuntos_get",
      description: "Detalha um assunto de CRM (GET /crm/assuntos/{idAssunto}).",
      inputSchema: { type: "object", properties: { idAssunto: { type: "string" } }, required: ["idAssunto"], additionalProperties: false },
      handler: async ({ idAssunto }) => textResult(await tinyRequest(env, `/crm/assuntos/${idAssunto}`)),
    },
    {
      name: "olist_crm_assuntos_list",
      description: "Lista assuntos/oportunidades de CRM (GET /crm/assuntos) com filtros opcionais.",
      inputSchema: {
        type: "object",
        properties: {
          situacao: { type: "string" },
          estrela: { type: "boolean" },
          arquivado: { type: "boolean" },
          idContato: { type: "integer" },
          idPessoaContato: { type: "integer" },
          nomeCliente: { type: "string" },
          statusCrm: { type: "string" },
          idEstagio: { type: "integer" },
          assunto: { type: "string" },
          filtrarPor: { type: "string" },
          dataInicial: { type: "string" },
          dataFinal: { type: "string" },
          marcadores: { type: "array", items: { type: "string" } },
          descricaoAcao: { type: "string" },
          idUsuario: { type: "integer" },
          idUsuarioResponsavel: { type: "integer" },
          ...PAG,
        },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/crm/assuntos", { query: args })),
    },
    {
      name: "olist_crm_assuntos_acoes_list",
      description: "Lista as ações de um assunto de CRM (GET /crm/assuntos/{idAssunto}/acoes).",
      inputSchema: { type: "object", properties: { idAssunto: { type: "string" } }, required: ["idAssunto"], additionalProperties: false },
      handler: async ({ idAssunto }) => textResult(await tinyRequest(env, `/crm/assuntos/${idAssunto}/acoes`)),
    },
    {
      name: "olist_crm_assuntos_acoes_get",
      description: "Detalha uma ação específica de um assunto de CRM (GET /crm/assuntos/{idAssunto}/acoes/{idAcao}).",
      inputSchema: {
        type: "object",
        properties: { idAssunto: { type: "string" }, idAcao: { type: "string" } },
        required: ["idAssunto", "idAcao"],
        additionalProperties: false,
      },
      handler: async ({ idAssunto, idAcao }) => textResult(await tinyRequest(env, `/crm/assuntos/${idAssunto}/acoes/${idAcao}`)),
    },
    {
      name: "olist_crm_assuntos_anotacoes_list",
      description: "Lista as anotações de um assunto de CRM (GET /crm/assuntos/{idAssunto}/anotacoes).",
      inputSchema: { type: "object", properties: { idAssunto: { type: "string" } }, required: ["idAssunto"], additionalProperties: false },
      handler: async ({ idAssunto }) => textResult(await tinyRequest(env, `/crm/assuntos/${idAssunto}/anotacoes`)),
    },
    {
      name: "olist_crm_assuntos_marcadores_list",
      description: "Lista os marcadores de um assunto de CRM (GET /crm/assuntos/{idAssunto}/marcadores).",
      inputSchema: { type: "object", properties: { idAssunto: { type: "string" } }, required: ["idAssunto"], additionalProperties: false },
      handler: async ({ idAssunto }) => textResult(await tinyRequest(env, `/crm/assuntos/${idAssunto}/marcadores`)),
    },
    {
      name: "olist_crm_estagios_get",
      description: "Detalha um estágio de funil de CRM (GET /crm/estagios/{idEstagio}).",
      inputSchema: { type: "object", properties: { idEstagio: { type: "string" } }, required: ["idEstagio"], additionalProperties: false },
      handler: async ({ idEstagio }) => textResult(await tinyRequest(env, `/crm/estagios/${idEstagio}`)),
    },
    {
      name: "olist_crm_estagios_list",
      description: "Lista os estágios de funil de CRM (GET /crm/estagios).",
      inputSchema: { type: "object", properties: { descricao: { type: "string" }, ...PAG }, additionalProperties: false },
      handler: async (args) => textResult(await tinyRequest(env, "/crm/estagios", { query: args })),
    },

    // --- Dados da empresa ------------------------------------------------------
    {
      name: "olist_empresa_info",
      description: "Retorna informações da conta/empresa conectada no Tiny/Olist (GET /info).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async () => textResult(await tinyRequest(env, "/info")),
    },

    // --- Depósitos ---------------------------------------------------------
    {
      name: "olist_depositos_list",
      description: "Lista os depósitos/locais de estoque cadastrados (GET /depositos).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async () => textResult(await tinyRequest(env, "/depositos")),
    },
    {
      name: "olist_depositos_get",
      description: "Detalha um depósito de estoque (GET /depositos/{idDeposito}).",
      inputSchema: { type: "object", properties: { idDeposito: { type: "string" } }, required: ["idDeposito"], additionalProperties: false },
      handler: async ({ idDeposito }) => textResult(await tinyRequest(env, `/depositos/${idDeposito}`)),
    },

    // --- Expedição -----------------------------------------------------------
    {
      name: "olist_expedicao_list",
      description: "Lista agrupamentos de expedição (GET /expedicao) com filtros opcionais.",
      inputSchema: {
        type: "object",
        properties: { idFormaEnvio: { type: "integer" }, dataInicial: { type: "string" }, dataFinal: { type: "string" }, orderBy: ORDER_BY, ...PAG },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/expedicao", { query: args })),
    },
    {
      name: "olist_expedicao_get",
      description: "Detalha um agrupamento de expedição (GET /expedicao/{idAgrupamento}).",
      inputSchema: { type: "object", properties: { idAgrupamento: { type: "string" } }, required: ["idAgrupamento"], additionalProperties: false },
      handler: async ({ idAgrupamento }) => textResult(await tinyRequest(env, `/expedicao/${idAgrupamento}`)),
    },
    {
      name: "olist_expedicao_etiquetas_list",
      description: "Obtém as etiquetas de um agrupamento de expedição (GET /expedicao/{idAgrupamento}/etiquetas).",
      inputSchema: { type: "object", properties: { idAgrupamento: { type: "string" } }, required: ["idAgrupamento"], additionalProperties: false },
      handler: async ({ idAgrupamento }) => textResult(await tinyRequest(env, `/expedicao/${idAgrupamento}/etiquetas`)),
    },

    // --- Formas de envio / pagamento / recebimento --------------------------
    {
      name: "olist_formas_envio_list",
      description: "Lista formas de envio cadastradas (GET /formas-envio).",
      inputSchema: {
        type: "object",
        properties: { nome: { type: "string" }, tipo: { type: "integer" }, situacao: { type: "integer" }, ...PAG },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/formas-envio", { query: args })),
    },
    {
      name: "olist_formas_envio_get",
      description: "Detalha uma forma de envio (GET /formas-envio/{idFormaEnvio}).",
      inputSchema: { type: "object", properties: { idFormaEnvio: { type: "string" } }, required: ["idFormaEnvio"], additionalProperties: false },
      handler: async ({ idFormaEnvio }) => textResult(await tinyRequest(env, `/formas-envio/${idFormaEnvio}`)),
    },
    {
      name: "olist_formas_pagamento_list",
      description: "Lista formas de pagamento cadastradas (GET /formas-pagamento).",
      inputSchema: {
        type: "object",
        properties: { nome: { type: "string" }, situacao: { type: "integer", enum: [1, 2], description: "1 habilitada, 2 desabilitada" }, ...PAG },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/formas-pagamento", { query: args })),
    },
    {
      name: "olist_formas_pagamento_get",
      description: "Detalha uma forma de pagamento (GET /formas-pagamento/{idFormaPagamento}).",
      inputSchema: { type: "object", properties: { idFormaPagamento: { type: "string" } }, required: ["idFormaPagamento"], additionalProperties: false },
      handler: async ({ idFormaPagamento }) => textResult(await tinyRequest(env, `/formas-pagamento/${idFormaPagamento}`)),
    },
    {
      name: "olist_formas_recebimento_list",
      description: "Lista formas de recebimento cadastradas (GET /formas-recebimento).",
      inputSchema: {
        type: "object",
        properties: { nome: { type: "string" }, situacao: { type: "integer", enum: [1, 2], description: "1 habilitada, 2 desabilitada" }, ...PAG },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/formas-recebimento", { query: args })),
    },
    {
      name: "olist_formas_recebimento_get",
      description: "Detalha uma forma de recebimento (GET /formas-recebimento/{idFormaRecebimento}).",
      inputSchema: { type: "object", properties: { idFormaRecebimento: { type: "string" } }, required: ["idFormaRecebimento"], additionalProperties: false },
      handler: async ({ idFormaRecebimento }) => textResult(await tinyRequest(env, `/formas-recebimento/${idFormaRecebimento}`)),
    },

    // --- Grupos de tags / Tags -----------------------------------------------
    {
      name: "olist_grupos_tags_list",
      description: "Lista grupos de tags (GET /grupos-tags).",
      inputSchema: { type: "object", properties: { pesquisa: { type: "string" }, ...PAG }, additionalProperties: false },
      handler: async (args) => textResult(await tinyRequest(env, "/grupos-tags", { query: args })),
    },
    {
      name: "olist_tags_list",
      description: "Lista tags cadastradas (GET /tags).",
      inputSchema: { type: "object", properties: { pesquisa: { type: "string" }, idGrupo: { type: "integer" }, ...PAG }, additionalProperties: false },
      handler: async (args) => textResult(await tinyRequest(env, "/tags", { query: args })),
    },

    // --- Intermediadores -----------------------------------------------------
    {
      name: "olist_intermediadores_list",
      description: "Lista intermediadores de pagamento/marketplace (GET /intermediadores).",
      inputSchema: { type: "object", properties: { nome: { type: "string" }, cnpj: { type: "string" }, ...PAG }, additionalProperties: false },
      handler: async (args) => textResult(await tinyRequest(env, "/intermediadores", { query: args })),
    },
    {
      name: "olist_intermediadores_get",
      description: "Detalha um intermediador (GET /intermediadores/{idIntermediador}).",
      inputSchema: { type: "object", properties: { idIntermediador: { type: "string" } }, required: ["idIntermediador"], additionalProperties: false },
      handler: async ({ idIntermediador }) => textResult(await tinyRequest(env, `/intermediadores/${idIntermediador}`)),
    },

    // --- Listas de preço -------------------------------------------------------
    {
      name: "olist_listas_precos_list",
      description: "Lista listas de preço cadastradas (GET /listas-precos).",
      inputSchema: { type: "object", properties: { nome: { type: "string" }, ...PAG }, additionalProperties: false },
      handler: async (args) => textResult(await tinyRequest(env, "/listas-precos", { query: args })),
    },
    {
      name: "olist_listas_precos_get",
      description: "Detalha uma lista de preço, opcionalmente filtrando por produto (GET /listas-precos/{idListaDePreco}).",
      inputSchema: {
        type: "object",
        properties: { idListaDePreco: { type: "string" }, idProduto: { type: "integer" } },
        required: ["idListaDePreco"],
        additionalProperties: false,
      },
      handler: async ({ idListaDePreco, ...query }) => textResult(await tinyRequest(env, `/listas-precos/${idListaDePreco}`, { query })),
    },

    // --- Marcas ----------------------------------------------------------------
    {
      name: "olist_marcas_list",
      description: "Lista marcas de produtos cadastradas (GET /marcas).",
      inputSchema: { type: "object", properties: { descricao: { type: "string" }, ...PAG }, additionalProperties: false },
      handler: async (args) => textResult(await tinyRequest(env, "/marcas", { query: args })),
    },

    // --- Notas fiscais -----------------------------------------------------
    {
      name: "olist_notas_list",
      description: "Lista notas fiscais (GET /notas) com filtros opcionais.",
      inputSchema: {
        type: "object",
        properties: {
          tipo: { type: "string", enum: ["E", "S"], description: "E entrada, S saída" },
          numero: { type: "string" },
          cpfCnpj: { type: "string" },
          dataInicial: { type: "string" },
          dataFinal: { type: "string" },
          situacao: { type: "integer", minimum: 1, maximum: 10 },
          numeroPedidoEcommerce: { type: "string" },
          idVendedor: { type: "integer" },
          idFormaEnvio: { type: "integer" },
          idVenda: { type: "integer" },
          marcadores: { type: "array", items: { type: "string" } },
          orderBy: ORDER_BY,
          ...PAG,
        },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/notas", { query: args })),
    },
    {
      name: "olist_notas_get",
      description: "Detalha uma nota fiscal (GET /notas/{idNota}).",
      inputSchema: { type: "object", properties: { idNota: { type: "string" } }, required: ["idNota"], additionalProperties: false },
      handler: async ({ idNota }) => textResult(await tinyRequest(env, `/notas/${idNota}`)),
    },
    {
      name: "olist_notas_itens_get",
      description: "Detalha um item específico de uma nota fiscal (GET /notas/{idNota}/itens/{idItem}).",
      inputSchema: {
        type: "object",
        properties: { idNota: { type: "string" }, idItem: { type: "string" } },
        required: ["idNota", "idItem"],
        additionalProperties: false,
      },
      handler: async ({ idNota, idItem }) => textResult(await tinyRequest(env, `/notas/${idNota}/itens/${idItem}`)),
    },
    {
      name: "olist_notas_link_get",
      description: "Obtém o link de acesso público de uma nota fiscal (GET /notas/{idNota}/link).",
      inputSchema: { type: "object", properties: { idNota: { type: "string" } }, required: ["idNota"], additionalProperties: false },
      handler: async ({ idNota }) => textResult(await tinyRequest(env, `/notas/${idNota}/link`)),
    },
    {
      name: "olist_notas_xml_get",
      description: "Obtém o XML de uma nota fiscal (GET /notas/{idNota}/xml).",
      inputSchema: { type: "object", properties: { idNota: { type: "string" } }, required: ["idNota"], additionalProperties: false },
      handler: async ({ idNota }) => textResult(await tinyRequest(env, `/notas/${idNota}/xml`)),
    },
    {
      name: "olist_notas_marcadores_list",
      description: "Lista os marcadores de uma nota fiscal (GET /notas/{idNota}/marcadores).",
      inputSchema: { type: "object", properties: { idNota: { type: "string" } }, required: ["idNota"], additionalProperties: false },
      handler: async ({ idNota }) => textResult(await tinyRequest(env, `/notas/${idNota}/marcadores`)),
    },

    // --- Ordem de compra ---------------------------------------------------
    {
      name: "olist_ordem_compra_list",
      description: "Lista ordens de compra (GET /ordem-compra) com filtros opcionais.",
      inputSchema: {
        type: "object",
        properties: {
          numero: { type: "integer" },
          dataInicial: { type: "string" },
          dataFinal: { type: "string" },
          marcadores: { type: "array", items: { type: "string" } },
          nomeFornecedor: { type: "string" },
          codigoFornecedor: { type: "string" },
          situacao: { type: "integer", enum: [0, 1, 2, 3], description: "0 Aberta, 1 Concluída, 2 Cancelada, 3 Em andamento" },
          orderBy: ORDER_BY,
          ...PAG,
        },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/ordem-compra", { query: args })),
    },
    {
      name: "olist_ordem_compra_get",
      description: "Detalha uma ordem de compra (GET /ordem-compra/{idOrdemCompra}).",
      inputSchema: { type: "object", properties: { idOrdemCompra: { type: "string" } }, required: ["idOrdemCompra"], additionalProperties: false },
      handler: async ({ idOrdemCompra }) => textResult(await tinyRequest(env, `/ordem-compra/${idOrdemCompra}`)),
    },
    {
      name: "olist_ordem_compra_marcadores_list",
      description: "Lista os marcadores de uma ordem de compra (GET /ordem-compra/{idOrdemCompra}/marcadores).",
      inputSchema: { type: "object", properties: { idOrdemCompra: { type: "string" } }, required: ["idOrdemCompra"], additionalProperties: false },
      handler: async ({ idOrdemCompra }) => textResult(await tinyRequest(env, `/ordem-compra/${idOrdemCompra}/marcadores`)),
    },

    // --- Ordem de serviço ------------------------------------------------------
    {
      name: "olist_ordem_servico_list",
      description: "Lista ordens de serviço (GET /ordem-servico) com filtros opcionais.",
      inputSchema: {
        type: "object",
        properties: {
          nomeCliente: { type: "string" },
          situacao: { type: "integer", minimum: 0, maximum: 7 },
          dataInicialEmissao: { type: "string" },
          dataFinalEmissao: { type: "string" },
          numeroOrdemServico: { type: "string" },
          marcadores: { type: "array", items: { type: "string" } },
          idContato: { type: "integer" },
          orderBy: ORDER_BY,
          ...PAG,
        },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/ordem-servico", { query: args })),
    },
    {
      name: "olist_ordem_servico_get",
      description: "Detalha uma ordem de serviço (GET /ordem-servico/{idOrdemServico}).",
      inputSchema: { type: "object", properties: { idOrdemServico: { type: "string" } }, required: ["idOrdemServico"], additionalProperties: false },
      handler: async ({ idOrdemServico }) => textResult(await tinyRequest(env, `/ordem-servico/${idOrdemServico}`)),
    },
    {
      name: "olist_ordem_servico_marcadores_list",
      description: "Lista os marcadores de uma ordem de serviço (GET /ordem-servico/{idOrdemServico}/marcadores).",
      inputSchema: { type: "object", properties: { idOrdemServico: { type: "string" } }, required: ["idOrdemServico"], additionalProperties: false },
      handler: async ({ idOrdemServico }) => textResult(await tinyRequest(env, `/ordem-servico/${idOrdemServico}/marcadores`)),
    },

    // --- Pedidos (extra) -----------------------------------------------------
    {
      name: "olist_pedidos_marcadores_list",
      description: "Lista os marcadores de um pedido (GET /pedidos/{idPedido}/marcadores).",
      inputSchema: { type: "object", properties: { idPedido: { type: "string" } }, required: ["idPedido"], additionalProperties: false },
      handler: async ({ idPedido }) => textResult(await tinyRequest(env, `/pedidos/${idPedido}/marcadores`)),
    },

    // --- Produtos (extras) ---------------------------------------------------
    {
      name: "olist_produtos_anexos_list",
      description: "Lista anexos e imagens de um produto (GET /produtos/{idProduto}/anexos).",
      inputSchema: { type: "object", properties: { idProduto: { type: "string" } }, required: ["idProduto"], additionalProperties: false },
      handler: async ({ idProduto }) => textResult(await tinyRequest(env, `/produtos/${idProduto}/anexos`)),
    },
    {
      name: "olist_produtos_fabricado_get",
      description: "Detalha a estrutura de um produto fabricado/composição (GET /produtos/{idProduto}/fabricado).",
      inputSchema: { type: "object", properties: { idProduto: { type: "string" } }, required: ["idProduto"], additionalProperties: false },
      handler: async ({ idProduto }) => textResult(await tinyRequest(env, `/produtos/${idProduto}/fabricado`)),
    },
    {
      name: "olist_produtos_kit_get",
      description: "Detalha os componentes de um produto kit (GET /produtos/{idProduto}/kit).",
      inputSchema: { type: "object", properties: { idProduto: { type: "string" } }, required: ["idProduto"], additionalProperties: false },
      handler: async ({ idProduto }) => textResult(await tinyRequest(env, `/produtos/${idProduto}/kit`)),
    },
    {
      name: "olist_produtos_tags_list",
      description: "Lista as tags de um produto (GET /produtos/{idProduto}/tags).",
      inputSchema: { type: "object", properties: { idProduto: { type: "string" } }, required: ["idProduto"], additionalProperties: false },
      handler: async ({ idProduto }) => textResult(await tinyRequest(env, `/produtos/${idProduto}/tags`)),
    },
    {
      name: "olist_produtos_custos_list",
      description: "Lista o histórico de custos de um produto (GET /produtos/{idProduto}/custos).",
      inputSchema: {
        type: "object",
        properties: { idProduto: { type: "string" }, dataInicial: { type: "string" }, dataFinal: { type: "string" }, ...PAG },
        required: ["idProduto"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, ...query }) => textResult(await tinyRequest(env, `/produtos/${idProduto}/custos`, { query })),
    },

    // --- Separação -----------------------------------------------------------
    {
      name: "olist_separacao_list",
      description: "Lista separações/picking (GET /separacao) com filtros opcionais.",
      inputSchema: {
        type: "object",
        properties: {
          situacao: { type: "integer", enum: [1, 2, 3, 4] },
          idFormaEnvio: { type: "integer" },
          dataInicial: { type: "string" },
          dataFinal: { type: "string" },
          orderBy: ORDER_BY,
          ...PAG,
        },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/separacao", { query: args })),
    },
    {
      name: "olist_separacao_get",
      description: "Detalha uma separação (GET /separacao/{idSeparacao}).",
      inputSchema: { type: "object", properties: { idSeparacao: { type: "string" } }, required: ["idSeparacao"], additionalProperties: false },
      handler: async ({ idSeparacao }) => textResult(await tinyRequest(env, `/separacao/${idSeparacao}`)),
    },

    // --- Serviços --------------------------------------------------------------
    {
      name: "olist_servicos_list",
      description: "Lista serviços cadastrados (GET /servicos) com filtros opcionais.",
      inputSchema: {
        type: "object",
        properties: {
          nome: { type: "string" },
          codigo: { type: "string" },
          situacao: { type: "string", enum: ["A", "I", "E"], description: "A ativo, I inativo, E excluído" },
          orderBy: ORDER_BY,
          ...PAG,
        },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/servicos", { query: args })),
    },
    {
      name: "olist_servicos_get",
      description: "Detalha um serviço (GET /servicos/{idServico}).",
      inputSchema: { type: "object", properties: { idServico: { type: "string" } }, required: ["idServico"], additionalProperties: false },
      handler: async ({ idServico }) => textResult(await tinyRequest(env, `/servicos/${idServico}`)),
    },

    // --- Usuários / Vendedores -------------------------------------------------
    {
      name: "olist_usuarios_list",
      description: "Lista usuários da conta Tiny/Olist (GET /usuarios).",
      inputSchema: {
        type: "object",
        properties: { id: { type: "integer" }, nome: { type: "string" }, tipo: { type: "string", enum: ["vendedor", "contador", ""] }, ...PAG },
        additionalProperties: false,
      },
      handler: async (args) => textResult(await tinyRequest(env, "/usuarios", { query: args })),
    },
    {
      name: "olist_vendedores_list",
      description: "Lista vendedores cadastrados (GET /vendedores).",
      inputSchema: { type: "object", properties: { nome: { type: "string" }, codigo: { type: "string" }, ...PAG }, additionalProperties: false },
      handler: async (args) => textResult(await tinyRequest(env, "/vendedores", { query: args })),
    },

    // -----------------------------------------------------------------------
    // Escrita: produtos, variações, preços, tags, kits e estoque
    // -----------------------------------------------------------------------
    {
      name: "olist_produtos_create",
      description:
        "Cria um produto novo na Tiny/Olist (POST /produtos). tipo: 'S' simples, 'V' com variações (informe `grade` + `variacoes`), 'K' kit (informe `kit`), 'F' fabricado (informe `producao`), 'M' matéria-prima. Pra DUPLICAR um produto existente: primeiro chame olist_produtos_get no produto original, monte os mesmos campos aqui trocando sku/descricao (e, se for produto com variação, gere um `variacoes` novo — cada variação também precisa de sku único), depois chame olist_produtos_get de novo pra conferir o resultado. Ação de escrita — cria dado real no catálogo.",
      inputSchema: {
        type: "object",
        properties: {
          sku: { type: "string", description: "Código/SKU do novo produto (deve ser único)" },
          tipo: {
            type: "string",
            enum: ["K", "S", "V", "F", "M"],
            description: "K kit, S simples, V com variações, F fabricado, M matéria-prima",
          },
          descricao: { type: "string" },
          descricaoComplementar: { type: "string" },
          unidade: { type: "string" },
          unidadePorCaixa: { type: "string" },
          ncm: { type: "string" },
          gtin: { type: "string" },
          origem: { type: "integer" },
          codigoEspecificadorSubstituicaoTributaria: { type: "string" },
          garantia: { type: "string" },
          observacoes: { type: "string" },
          marca: { type: "object", properties: { id: { type: "integer" } }, additionalProperties: false },
          categoria: { type: "object", properties: { id: { type: "integer" } }, additionalProperties: false },
          precos: {
            type: "object",
            properties: { preco: { type: "number" }, precoPromocional: { type: "number" }, precoCusto: { type: "number" } },
            additionalProperties: false,
          },
          dimensoes: {
            type: "object",
            properties: {
              largura: { type: "number" },
              altura: { type: "number" },
              comprimento: { type: "number" },
              diametro: { type: "number" },
              pesoLiquido: { type: "number" },
              pesoBruto: { type: "number" },
              embalagem: {
                type: "object",
                properties: { id: { type: "integer" }, tipo: { type: "integer", minimum: 0, maximum: 3 } },
                additionalProperties: false,
              },
            },
            additionalProperties: false,
          },
          tributacao: {
            type: "object",
            properties: {
              gtinEmbalagem: { type: "string" },
              valorIPIFixo: { type: "number" },
              classeIPI: { type: "string" },
            },
            additionalProperties: false,
          },
          seo: {
            type: "object",
            properties: {
              titulo: { type: "string" },
              descricao: { type: "string" },
              slug: { type: "string" },
              linkVideo: { type: "string" },
              keywords: { type: "array", items: { type: "string" } },
            },
            additionalProperties: false,
          },
          fornecedores: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "integer" },
                codigoProdutoNoFornecedor: { type: "string" },
                padrao: { type: "boolean" },
              },
              additionalProperties: false,
            },
          },
          estoque: {
            type: "object",
            description: "Obrigatório pra produto simples (S) ou com variação (V)",
            properties: {
              controlar: { type: "boolean" },
              sobEncomenda: { type: "boolean" },
              minimo: { type: "number" },
              maximo: { type: "number" },
              diasPreparacao: { type: "integer" },
              localizacao: { type: "string" },
              inicial: { type: "number" },
            },
            additionalProperties: false,
          },
          grade: {
            type: "array",
            description: "Obrigatório quando tipo='V' — nomes das chaves de variação, ex.: [\"Cor\", \"Tamanho\"]",
            items: { type: "string" },
          },
          variacoes: {
            type: "array",
            description: "Obrigatório quando tipo='V' — uma entrada por variação, cada uma com sku (único), gtin opcional, precos e estoque opcionais, e grade (array de {chave, valor}) obrigatório",
            items: { type: "object" },
          },
          kit: {
            type: "array",
            description: "Obrigatório quando tipo='K'",
            items: {
              type: "object",
              properties: {
                produto: {
                  type: "object",
                  properties: { id: { type: "integer" }, tipo: { type: "string" } },
                  additionalProperties: false,
                },
                quantidade: { type: "number" },
              },
              additionalProperties: false,
            },
          },
          producao: {
            type: "object",
            description: "Obrigatório quando tipo='F'",
            properties: { produtos: { type: "array" }, etapas: { type: "array", items: { type: "string" } } },
            additionalProperties: false,
          },
        },
        required: ["sku", "tipo", "descricao"],
        additionalProperties: false,
      },
      handler: async (args) => writeResult(await tinyRequest(env, "/produtos", { method: "POST", body: args })),
    },
    {
      name: "olist_produtos_update",
      description:
        "Atualiza um produto existente (PUT /produtos/{idProduto}). Envie todos os campos que quer manter, não só os que mudaram — é uma substituição, não um merge parcial. Ação de escrita.",
      inputSchema: {
        type: "object",
        properties: {
          idProduto: { type: "string" },
          sku: { type: "string" },
          descricao: { type: "string" },
          descricaoComplementar: { type: "string" },
          unidade: { type: "string" },
          unidadePorCaixa: { type: "string" },
          ncm: { type: "string" },
          gtin: { type: "string" },
          origem: { type: "integer" },
          codigoEspecificadorSubstituicaoTributaria: { type: "string" },
          garantia: { type: "string" },
          observacoes: { type: "string" },
          marca: { type: "object", properties: { id: { type: "integer" } }, additionalProperties: false },
          categoria: { type: "object", properties: { id: { type: "integer" } }, additionalProperties: false },
          precos: {
            type: "object",
            properties: { preco: { type: "number" }, precoPromocional: { type: "number" }, precoCusto: { type: "number" } },
            additionalProperties: false,
          },
          dimensoes: {
            type: "object",
            properties: {
              largura: { type: "number" },
              altura: { type: "number" },
              comprimento: { type: "number" },
              diametro: { type: "number" },
              pesoLiquido: { type: "number" },
              pesoBruto: { type: "number" },
              embalagem: {
                type: "object",
                properties: { id: { type: "integer" }, tipo: { type: "integer", minimum: 0, maximum: 3 } },
                additionalProperties: false,
              },
            },
            additionalProperties: false,
          },
          tributacao: {
            type: "object",
            properties: {
              gtinEmbalagem: { type: "string" },
              valorIPIFixo: { type: "number" },
              classeIPI: { type: "string" },
            },
            additionalProperties: false,
          },
          seo: {
            type: "object",
            properties: {
              titulo: { type: "string" },
              descricao: { type: "string" },
              slug: { type: "string" },
              linkVideo: { type: "string" },
              keywords: { type: "array", items: { type: "string" } },
            },
            additionalProperties: false,
          },
          fornecedores: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "integer" },
                codigoProdutoNoFornecedor: { type: "string" },
                padrao: { type: "boolean" },
              },
              additionalProperties: false,
            },
          },
          estoque: {
            type: "object",
            properties: {
              controlar: { type: "boolean" },
              sobEncomenda: { type: "boolean" },
              minimo: { type: "number" },
              maximo: { type: "number" },
              diasPreparacao: { type: "integer" },
              localizacao: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        required: ["idProduto", "sku", "descricao"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, ...body }) => writeResult(await tinyRequest(env, `/produtos/${idProduto}`, { method: "PUT", body })),
    },
    {
      name: "olist_produtos_delete",
      description:
        "Exclui um produto (DELETE /produtos/{idProduto}). AÇÃO IRREVERSÍVEL — não há undo. Confirme com o usuário antes de chamar.",
      inputSchema: {
        type: "object",
        properties: {
          idProduto: { type: "string" },
          excluirAnexosVinculados: { type: "boolean", description: "Também exclui anexos/imagens vinculados (padrão true na API)" },
        },
        required: ["idProduto"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, ...body }) => writeResult(await tinyRequest(env, `/produtos/${idProduto}`, { method: "DELETE", body })),
    },
    {
      name: "olist_produtos_variacao_create",
      description:
        "Cria uma variação nova para um produto do tipo 'V' já existente (POST /produtos/{idProduto}/variacoes). Use isso repetidamente pra cadastrar todas as variações (ex.: cada combinação de cor/tamanho) de um produto criado com olist_produtos_create (tipo='V'). Ação de escrita.",
      inputSchema: {
        type: "object",
        properties: {
          idProduto: { type: "string" },
          sku: { type: "string", description: "SKU único da variação" },
          gtin: { type: "string" },
          precos: {
            type: "object",
            properties: { preco: { type: "number" }, precoPromocional: { type: "number" } },
            additionalProperties: false,
          },
          estoque: { type: "object", properties: { inicial: { type: "number" } }, additionalProperties: false },
          grade: {
            type: "array",
            description: "Obrigatório — os atributos que definem esta variação, ex.: [{chave:\"Cor\",valor:\"Azul\"},{chave:\"Tamanho\",valor:\"M\"}]",
            items: {
              type: "object",
              properties: { chave: { type: "string" }, valor: { type: "string" } },
              required: ["chave", "valor"],
              additionalProperties: false,
            },
          },
        },
        required: ["idProduto", "sku", "grade"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, ...body }) => writeResult(await tinyRequest(env, `/produtos/${idProduto}/variacoes`, { method: "POST", body })),
    },
    {
      name: "olist_produtos_variacao_update",
      description:
        "Atualiza uma variação existente (PUT /produtos/{idProduto}/variacoes/{idVariacao}). Substituição completa, não merge parcial. Ação de escrita.",
      inputSchema: {
        type: "object",
        properties: {
          idProduto: { type: "string" },
          idVariacao: { type: "string" },
          sku: { type: "string" },
          descricaoComplementar: { type: "string" },
          unidade: { type: "string" },
          unidadePorCaixa: { type: "string" },
          ncm: { type: "string" },
          gtin: { type: "string" },
          origem: { type: "integer" },
          garantia: { type: "string" },
          observacoes: { type: "string" },
          marca: { type: "object", properties: { id: { type: "integer" } }, additionalProperties: false },
          categoria: { type: "object", properties: { id: { type: "integer" } }, additionalProperties: false },
          precos: {
            type: "object",
            properties: { preco: { type: "number" }, precoPromocional: { type: "number" }, precoCusto: { type: "number" } },
            additionalProperties: false,
          },
          dimensoes: {
            type: "object",
            properties: {
              largura: { type: "number" },
              altura: { type: "number" },
              comprimento: { type: "number" },
              diametro: { type: "number" },
              pesoLiquido: { type: "number" },
              pesoBruto: { type: "number" },
            },
            additionalProperties: false,
          },
          tributacao: {
            type: "object",
            properties: {
              gtinEmbalagem: { type: "string" },
              valorIPIFixo: { type: "number" },
              classeIPI: { type: "string" },
            },
            additionalProperties: false,
          },
          seo: {
            type: "object",
            properties: {
              titulo: { type: "string" },
              descricao: { type: "string" },
              slug: { type: "string" },
              linkVideo: { type: "string" },
              keywords: { type: "array", items: { type: "string" } },
            },
            additionalProperties: false,
          },
          fornecedores: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "integer" },
                codigoProdutoNoFornecedor: { type: "string" },
                padrao: { type: "boolean" },
              },
              additionalProperties: false,
            },
          },
          estoque: {
            type: "object",
            properties: {
              controlar: { type: "boolean" },
              sobEncomenda: { type: "boolean" },
              minimo: { type: "number" },
              maximo: { type: "number" },
              diasPreparacao: { type: "integer" },
              localizacao: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        required: ["idProduto", "idVariacao", "sku"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, idVariacao, ...body }) => writeResult(await tinyRequest(env, `/produtos/${idProduto}/variacoes/${idVariacao}`, { method: "PUT", body })),
    },
    {
      name: "olist_produtos_variacao_delete",
      description:
        "Exclui uma variação de produto (DELETE /produtos/{idProduto}/variacoes/{idVariacao}). AÇÃO IRREVERSÍVEL. Confirme com o usuário antes de chamar.",
      inputSchema: {
        type: "object",
        properties: { idProduto: { type: "string" }, idVariacao: { type: "string" } },
        required: ["idProduto", "idVariacao"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, idVariacao }) => writeResult(await tinyRequest(env, `/produtos/${idProduto}/variacoes/${idVariacao}`, { method: "DELETE" })),
    },
    {
      name: "olist_produtos_preco_update",
      description:
        "Atualiza só o preço de um produto (PUT /produtos/{idProduto}/preco) — mais direto que olist_produtos_update quando só o preço muda. Ação de escrita.",
      inputSchema: {
        type: "object",
        properties: { idProduto: { type: "string" }, preco: { type: "number" }, precoPromocional: { type: "number" } },
        required: ["idProduto", "preco"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, ...body }) => writeResult(await tinyRequest(env, `/produtos/${idProduto}/preco`, { method: "PUT", body })),
    },
    {
      name: "olist_produtos_variacao_preco_update",
      description:
        "Atualiza só o preço de uma variação (PUT /produtos/{idProduto}/variacoes/{idVariacao}/preco). Ação de escrita.",
      inputSchema: {
        type: "object",
        properties: {
          idProduto: { type: "string" },
          idVariacao: { type: "string" },
          preco: { type: "number" },
          precoPromocional: { type: "number" },
        },
        required: ["idProduto", "idVariacao", "preco"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, idVariacao, ...body }) => writeResult(await tinyRequest(env, `/produtos/${idProduto}/variacoes/${idVariacao}/preco`, { method: "PUT", body })),
    },
    {
      name: "olist_produtos_tags_create",
      description:
        "Adiciona tags a um produto, mantendo as que já existem (POST /produtos/{idProduto}/tags). Informe idTag (de uma tag já existente) OU nome (cria a tag se não existir). Ação de escrita.",
      inputSchema: {
        type: "object",
        properties: {
          idProduto: { type: "string" },
          tags: {
            type: "array",
            items: {
              type: "object",
              properties: {
                idTag: { type: "integer" },
                nome: { type: "string" },
                nomeGrupoTag: { type: "string", description: "Se o grupo não existir, é criado automaticamente" },
                idGrupoTag: { type: "integer" },
              },
              additionalProperties: false,
            },
          },
        },
        required: ["idProduto", "tags"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, tags }) => writeResult(await tinyRequest(env, `/produtos/${idProduto}/tags`, { method: "POST", body: tags })),
    },
    {
      name: "olist_produtos_tags_update",
      description:
        "Substitui TODAS as tags de um produto pela lista informada (PUT /produtos/{idProduto}/tags). Ação de escrita.",
      inputSchema: {
        type: "object",
        properties: {
          idProduto: { type: "string" },
          tags: {
            type: "array",
            items: {
              type: "object",
              properties: {
                idTag: { type: "integer" },
                nome: { type: "string" },
                nomeGrupoTag: { type: "string" },
                idGrupoTag: { type: "integer" },
              },
              additionalProperties: false,
            },
          },
        },
        required: ["idProduto", "tags"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, tags }) => writeResult(await tinyRequest(env, `/produtos/${idProduto}/tags`, { method: "PUT", body: tags })),
    },
    {
      name: "olist_produtos_tags_delete",
      description:
        "Remove todas as tags de um produto (DELETE /produtos/{idProduto}/tags). Ação de escrita.",
      inputSchema: {
        type: "object",
        properties: { idProduto: { type: "string" } },
        required: ["idProduto"],
        additionalProperties: false,
      },
      handler: async ({ idProduto }) => writeResult(await tinyRequest(env, `/produtos/${idProduto}/tags`, { method: "DELETE" })),
    },
    {
      name: "olist_produtos_kit_update",
      description:
        "Substitui a composição de um produto kit (PUT /produtos/{idProduto}/kit) — lista os produtos/quantidades que compõem o kit. Ação de escrita.",
      inputSchema: {
        type: "object",
        properties: {
          idProduto: { type: "string" },
          itens: {
            type: "array",
            items: {
              type: "object",
              properties: {
                produto: {
                  type: "object",
                  properties: { id: { type: "integer" }, tipo: { type: "string", enum: ["P", "S"] } },
                  additionalProperties: false,
                },
                quantidade: { type: "number" },
              },
              additionalProperties: false,
            },
          },
        },
        required: ["idProduto", "itens"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, itens }) => writeResult(await tinyRequest(env, `/produtos/${idProduto}/kit`, { method: "PUT", body: itens })),
    },
    {
      name: "olist_estoque_update",
      description:
        "Lança uma movimentação de estoque em um produto ou variação (POST /estoque/{idProduto}). tipo B = balanço (define o saldo do depósito exatamente na quantidade informada), E = entrada (soma), S = saída (subtrai). Informe deposito.id para escolher o depósito. Ação de escrita.",
      inputSchema: {
        type: "object",
        properties: {
          idProduto: { type: "string", description: "ID do produto ou da variação" },
          tipo: { type: "string", enum: ["B", "E", "S"] },
          quantidade: { type: "number" },
          precoUnitario: { type: "number" },
          data: { type: "string", description: "Opcional, ex.: 2026-10-26 12:00:00" },
          observacoes: { type: "string" },
          deposito: { type: "object", properties: { id: { type: "integer" } }, additionalProperties: false },
        },
        required: ["idProduto", "tipo", "quantidade", "precoUnitario"],
        additionalProperties: false,
      },
      handler: async ({ idProduto, ...body }) => writeResult(await tinyRequest(env, `/estoque/${idProduto}`, { method: "POST", body })),
    },
  ];
}

// ---------------------------------------------------------------------------
// Transporte MCP: JSON-RPC 2.0 sobre HTTP, modo stateless (sem sessão/SSE)
// ---------------------------------------------------------------------------

const PROTOCOL_VERSION = "2025-06-18";

async function handleMcpRequest(request, env, baseUrl) {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  let msg;
  try {
    msg = await request.json();
  } catch {
    return jsonRpcError(null, -32700, "Parse error");
  }

  // Notificações (sem "id") não têm resposta no corpo — só um 202.
  if (msg.id === undefined) {
    return new Response(null, { status: 202 });
  }

  const { id, method, params } = msg;

  try {
    if (method === "initialize") {
      return jsonRpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "olist-mcp-own", version: "1.0.0" },
      });
    }

    if (method === "tools/list") {
      const tools = makeTools(env, baseUrl).map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      }));
      return jsonRpcResult(id, { tools });
    }

    if (method === "tools/call") {
      const tool = makeTools(env, baseUrl).find((t) => t.name === params?.name);
      if (!tool) {
        return jsonRpcError(id, -32602, `Tool desconhecida: ${params?.name}`);
      }
      try {
        const result = await tool.handler(params?.arguments || {});
        return jsonRpcResult(id, result);
      } catch (err) {
        // Erro de negócio (ex.: sessão expirada) vira isError:true dentro do
        // resultado, não um erro JSON-RPC — é assim que o protocolo MCP
        // espera falhas de tool (o LLM lê o texto do erro e decide o que
        // fazer, em vez de a chamada inteira falhar no transporte).
        return jsonRpcResult(id, errorResult(err));
      }
    }

    return jsonRpcError(id, -32601, `Método desconhecido: ${method}`);
  } catch (err) {
    return jsonRpcError(id, -32603, err.message);
  }
}

function jsonRpcResult(id, result) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    headers: { "content-type": "application/json" },
  });
}

function jsonRpcError(id, code, message) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// Rotas HTTP
// ---------------------------------------------------------------------------

function html(body, status = 200) {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

function randomState() {
  return crypto.randomUUID().replace(/-/g, "");
}

// ---------------------------------------------------------------------------
// Chave de acesso (MCP_ACCESS_KEY)
// ---------------------------------------------------------------------------
//
// /mcp e /authorize só respondem a quem tiver a chave. Sem ela, qualquer um
// que descobrisse a URL do Worker poderia ler e alterar o ERP, ou ligar outra
// conta Tiny no lugar da sua. O jeito recomendado é mandar a chave no header
// "Authorization: Bearer <chave>" (o conector personalizado do Claude permite
// cabeçalhos). Para clientes sem cabeçalho, ela também é aceita no caminho:
// /mcp/<chave>.
// Sem MCP_ACCESS_KEY configurada o Worker recusa tudo (falha fechado).

const MISSING_KEY_MSG =
  "MCP_ACCESS_KEY não configurada neste Worker. Crie um secret MCP_ACCESS_KEY " +
  "(ex.: uma string aleatória de 32+ caracteres) e publique de novo.";

// Comparação em tempo constante, pra não vazar a chave por diferença de tempo.
function isValidKey(env, candidate) {
  const expected = env.MCP_ACCESS_KEY;
  if (!expected || !candidate || candidate.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ candidate.charCodeAt(i);
  return diff === 0;
}

function keyFromMcpRequest(request, url) {
  if (url.pathname.startsWith("/mcp/")) return decodeURIComponent(url.pathname.slice("/mcp/".length));
  const auth = request.headers.get("authorization") || "";
  return auth.replace(/^Bearer\s+/i, "");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const baseUrl = `${url.protocol}//${url.host}`;
    const redirectUri = `${baseUrl}/callback`;

    if (url.pathname === "/" && request.method === "GET") {
      return html(
        `<h1>olist-mcp-own</h1>
         <p>Servidor MCP próprio para a Tiny/Olist ERP (sem intermediário pago).</p>
         <p>Para autorizar a conta Tiny, use o link devolvido pela tool <code>olist_authenticate</code>
            ou abra <code>/authorize?key=SUA_CHAVE</code>.</p>`
      );
    }

    if (url.pathname === "/authorize" && request.method === "GET") {
      if (!env.MCP_ACCESS_KEY) return html(`<h1>Worker não configurado</h1><p>${MISSING_KEY_MSG}</p>`, 503);
      if (!isValidKey(env, url.searchParams.get("key"))) {
        return html("<h1>Acesso negado</h1><p>Use o link com <code>?key=</code> devolvido pela tool olist_authenticate.</p>", 401);
      }
      try {
        const state = randomState();
        await saveOAuthState(env, state);
        const authUrl = buildAuthorizationUrl(env, redirectUri, state);
        return Response.redirect(authUrl, 302);
      } catch (err) {
        return html(`<h1>Erro</h1><p>${err.message}</p>`, 500);
      }
    }

    if (url.pathname === "/callback" && request.method === "GET") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const errorParam = url.searchParams.get("error");
      if (errorParam) return html(`<h1>Autorização negada</h1><p>${errorParam}</p>`, 400);
      if (!state || !(await consumeOAuthState(env, state))) {
        return html("<h1>state inválido ou expirado</h1><p>Abra /authorize de novo.</p>", 400);
      }
      try {
        await exchangeCodeForTokens(env, redirectUri, code);
        return html("<h1>Conectado!</h1><p>Pode fechar esta aba e voltar pro Claude.</p>");
      } catch (err) {
        return html(`<h1>Erro ao trocar o código por token</h1><p>${err.message}</p>`, 500);
      }
    }

    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      if (!env.MCP_ACCESS_KEY) return new Response(MISSING_KEY_MSG, { status: 503 });
      if (!isValidKey(env, keyFromMcpRequest(request, url))) {
        return new Response("unauthorized", { status: 401 });
      }
      return handleMcpRequest(request, env, baseUrl);
    }

    return new Response("not found", { status: 404 });
  },
};
