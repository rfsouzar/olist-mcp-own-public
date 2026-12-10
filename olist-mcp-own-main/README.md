# olist-mcp-own

Servidor MCP para a **API oficial da Tiny / Olist ERP (v3)**. Ele roda como
**Cloudflare Worker** na sua própria conta e conecta o Claude direto ao seu
ERP, sem nenhum intermediário pago.

São **88 tools**, que cobrem pedidos, produtos, variações, kits, estoque,
contatos, financeiro, notas fiscais, logística, CRM e cadastros. As tools de
escrita permitem criar e editar produtos, variações, preços, tags, kits e
lançar movimentações de estoque.

> Projeto independente e não oficial. Não tem vínculo com a Olist nem com a
> Tiny. Use por sua conta e risco: as tools de escrita alteram dados reais do
> seu ERP.

---

## Como funciona

```
Claude (web / desktop / mobile)
   │  JSON-RPC 2.0 · Streamable HTTP (stateless)
   ▼
Cloudflare Worker  (cloudflare/src/worker-minimal.js)
   ├─ GET  /                      página inicial
   ├─ GET  /authorize?key=<chave>  inicia o OAuth2 com a Tiny
   ├─ GET  /callback              recebe o code e grava os tokens no KV
   └─ POST /mcp                   initialize · tools/list · tools/call
                                  (chave no header Authorization ou em /mcp/<chave>)
   │
   ├─ KV      TOKENS          access/refresh token da Tiny
   ├─ var     CLIENT_ID       client id do aplicativo Tiny
   ├─ secret  CLIENT_SECRET   client secret do aplicativo Tiny
   └─ secret  MCP_ACCESS_KEY  chave que protege /mcp e /authorize
   ▼
api.tiny.com.br/public-api/v3
```

- **Um arquivo só, sem dependências.** O `worker-minimal.js` implementa à mão
  só a parte do protocolo MCP que o projeto usa: `initialize`, `tools/list` e
  `tools/call`. Não precisa de bundler nem de `npm install` para publicar.
- **Sessão no KV.** Os tokens da Tiny ficam no KV do seu Worker. O access
  token (4h) é renovado sozinho; se a API devolver 401, o Worker renova e tenta
  de novo. O refresh token dura ~1 dia sem uso; depois disso é preciso
  autorizar de novo.
- **Chave de acesso obrigatória.** Sem o secret `MCP_ACCESS_KEY`, o Worker
  responde 503 para tudo.

---

## Pré-requisitos

- Uma conta **Tiny / Olist ERP** com a extensão **"Gestão de Aplicativos"**,
  que existe a partir do plano **Construa**. Ela é necessária para gerar o
  `client_id` e o `client_secret`.
- Uma conta **Cloudflare**. O plano gratuito de Workers e KV é suficiente.
- Um plano do **Claude** que permita adicionar conectores personalizados.

---

## Instalação

### 1. Gere a sua chave de acesso

É uma senha longa e aleatória: quem tiver essa chave consegue ler e alterar o
seu ERP. Guarde num gerenciador de senhas.

```bash
# macOS / Linux
openssl rand -hex 24
```

```powershell
# Windows (PowerShell)
[guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N")
```

### 2. Crie o KV namespace

No painel Cloudflare: **Storage & Databases → KV → Create namespace**, com o
nome `olist-mcp-tokens`. Anote o **ID**.

### 3. Publique o Worker

Escolha uma das duas opções.

**Opção A — Painel Cloudflare (sem terminal)**

1. **Workers & Pages → Create → Create Worker**, com o nome `olist-mcp-own`,
   e clique em **Deploy**.
2. **Edit code**: apague o conteúdo, cole o de
   `cloudflare/src/worker-minimal.js` e clique em **Deploy**.
3. **Settings → Bindings → Add → KV namespace**: nome da variável `TOKENS` e
   o namespace do passo 2.
4. Anote a URL do Worker, no formato
   `https://olist-mcp-own.<seu-subdominio>.workers.dev`.

**Opção B — Wrangler (terminal)**

```bash
cd cloudflare
cp wrangler.toml.example wrangler.toml   # preencha o ID do KV
npm install
npx wrangler login
npx wrangler deploy                     # mostra a URL do Worker
```

### 4. Crie o aplicativo na Tiny

1. No ERP: **Configurações → Geral → Aplicativos → + novo aplicativo**.
2. Em **URL de redirecionamento**, use a URL do Worker + `/callback`:
   ```
   https://olist-mcp-own.<seu-subdominio>.workers.dev/callback
   ```
3. Salve. Depois edite o aplicativo e, em **Chaves de acesso**, copie o
   **Client ID** e o **Client Secret**.

### 5. Configure as variáveis do Worker

| Nome | Tipo | Valor |
|---|---|---|
| `CLIENT_ID` | Text | Client ID da Tiny |
| `CLIENT_SECRET` | **Secret** | Client Secret da Tiny |
| `MCP_ACCESS_KEY` | **Secret** | A chave do passo 1 |

Pelo painel, use **Settings → Variables and Secrets**. Pelo terminal:

```bash
npx wrangler secret put CLIENT_SECRET
npx wrangler secret put MCP_ACCESS_KEY
# CLIENT_ID vai em [vars] no wrangler.toml; rode "npx wrangler deploy" de novo
```

### 6. Conecte no Claude

1. No Claude: **Configurações → Conectores → Adicionar conector
   personalizado**.
2. **Nome:** `Olist ERP` (ou o que preferir).
3. **URL:**
   ```
   https://olist-mcp-own.<seu-subdominio>.workers.dev/mcp
   ```
4. **Autenticação:** escolha **Sem login**. O OAuth do Claude não é usado
   aqui, porque a autorização da Tiny é feita no próprio Worker (passo 7).
5. Em **Cabeçalhos de requisição → Adicionar cabeçalho**:

   | Nome | Valor |
   |---|---|
   | `Authorization` | `Bearer <SUA_CHAVE>` |

   Escreva a palavra `Bearer`, um espaço e a chave do passo 1. O Claude
   guarda o valor de forma segura e não mostra de novo.
6. Salve e, numa conversa, ative o conector no menu de ferramentas.

**Alternativa sem cabeçalho:** se o seu cliente MCP não permite cabeçalhos,
coloque a chave no final da URL: `https://…workers.dev/mcp/<SUA_CHAVE>`.
Funciona igual, mas a chave fica visível na tela de configuração, então
prefira o cabeçalho.

### 7. Autorize a sua conta Tiny

Peça ao Claude para rodar **`olist_authenticate`**. Ele devolve o link
`/authorize?key=...`; abra no navegador, faça login na Tiny e autorize até
aparecer **"Conectado!"**.

Para conferir, rode **`olist_auth_status`**.

---

## Uso no dia a dia

- **"Sessão expirada":** rode `olist_authenticate` e abra o link de novo. Isso
  acontece quando o conector fica mais de ~1 dia sem uso.
- **As tools novas não aparecem depois de publicar:** desconecte e reconecte
  o conector no Claude, que guarda a lista de tools.
- **Para aprovar as escritas uma vez só:** marque "Sempre permitir" nas tools
  de escrita, no próprio Claude.

---

## Tools disponíveis (88)

| Grupo | Tools |
|---|---|
| Sessão | `olist_authenticate`, `olist_auth_status` |
| Pedidos | `olist_pedidos_list`, `olist_pedidos_get`, `olist_pedidos_marcadores_list` |
| Produtos (leitura) | `olist_produtos_list`, `olist_produtos_get`, `olist_produtos_kit_get`, `olist_produtos_fabricado_get`, `olist_produtos_custos_list`, `olist_produtos_anexos_list`, `olist_produtos_tags_list` |
| Produtos (escrita) | `olist_produtos_create`, `olist_produtos_update`, `olist_produtos_delete`, `olist_produtos_variacao_create`, `olist_produtos_variacao_update`, `olist_produtos_variacao_delete`, `olist_produtos_preco_update`, `olist_produtos_variacao_preco_update`, `olist_produtos_kit_update`, `olist_produtos_tags_create`, `olist_produtos_tags_update`, `olist_produtos_tags_delete` |
| Estoque | `olist_estoque_get`, `olist_estoque_update`, `olist_estoque_logs_list`, `olist_depositos_list`, `olist_depositos_get` |
| Contatos | `olist_contatos_list`, `olist_contatos_get`, `olist_contatos_pessoas_list`, `olist_contatos_pessoas_get`, `olist_contatos_tipos_list` |
| Financeiro | `olist_contas_pagar_list/get`, `olist_contas_pagar_marcadores_list`, `olist_contas_pagar_recebimentos_list`, `olist_contas_receber_list/get`, `olist_contas_receber_marcadores_list`, `olist_contas_receber_recebimentos_list`, `olist_categorias_receita_despesa_list`, `olist_formas_pagamento_list/get`, `olist_formas_recebimento_list/get` |
| Notas fiscais | `olist_notas_list`, `olist_notas_get`, `olist_notas_itens_get`, `olist_notas_link_get`, `olist_notas_xml_get`, `olist_notas_marcadores_list` |
| Compras / serviços | `olist_ordem_compra_list/get`, `olist_ordem_compra_marcadores_list`, `olist_ordem_servico_list/get`, `olist_ordem_servico_marcadores_list`, `olist_servicos_list/get` |
| Logística | `olist_expedicao_list/get`, `olist_expedicao_etiquetas_list`, `olist_separacao_list/get`, `olist_formas_envio_list/get` |
| CRM | `olist_crm_assuntos_list/get`, `olist_crm_assuntos_acoes_list/get`, `olist_crm_assuntos_anotacoes_list`, `olist_crm_assuntos_marcadores_list`, `olist_crm_estagios_list/get` |
| Cadastros | `olist_empresa_info`, `olist_categorias_get`, `olist_categorias_arvore_list`, `olist_marcas_list`, `olist_listas_precos_list/get`, `olist_intermediadores_list/get`, `olist_tags_list`, `olist_grupos_tags_list`, `olist_usuarios_list`, `olist_vendedores_list` |

---

## Cuidados conhecidos da API Tiny v3

- **`estoque.controlar` em variações:** o `olist_produtos_get` no produto
  **pai** devolve as variações sempre com `controlar: false`, o que não é
  confiável. Ao usar `olist_produtos_variacao_update`, mande sempre
  `estoque.controlar: true`. Sem isso, os kits que consomem matéria-prima
  passam a mostrar estoque 0.
- **Os `PUT` substituem tudo:** produto e variação são substituição completa,
  então reenvie todos os campos que quer manter.
- **Simples → Kit:** a API não converte o tipo. Duplique o produto na tela da
  Tiny, que preserva o tipo Kit e o vínculo com a matéria-prima, e ajuste o
  resto via API.
- **Rate limit (HTTP 429):** espere ~20s e refaça só as chamadas que falharam.
- **`olist_estoque_update`:** use `tipo` `B` (balanço), `E` (entrada) ou `S`
  (saída). Os campos `deposito.id` e `precoUnitario` são obrigatórios.

---

## Segurança

- **A chave é a senha do seu ERP.** Quem tiver a chave pode ler, criar,
  alterar e **excluir** dados. Não publique a chave, nem a URL com
  `/mcp/<chave>`, em prints, repositórios ou grupos.
- **Trocar a chave:** atualize o secret `MCP_ACCESS_KEY` e edite o cabeçalho
  `Authorization` (ou a URL) do conector no Claude.
- **Cortar o acesso na hora:** revogue o aplicativo na Tiny, ou apague a chave
  `tokens` do KV `TOKENS`.
- `/authorize` também exige a chave. Assim ninguém consegue ligar outra conta
  Tiny no seu Worker.
- Nunca faça commit de `wrangler.toml` com IDs reais, nem de `.dev.vars`; os
  dois já estão no `.gitignore`.

---

## Desenvolvimento

### Testes

```bash
node cloudflare/test-worker-minimal.mjs
```

Usa KV e `fetch` falsos, sem chamar a Tiny. O teste valida:
- a chave de acesso: 401 sem chave ou com chave errada, 503 sem o secret;
- o fluxo OAuth;
- o protocolo MCP e as 88 tools.

### Adicionar uma tool

Cada tool é um objeto dentro de `makeTools(env, baseUrl)` em
`cloudflare/src/worker-minimal.js`:

```js
{
  name: "olist_pedidos_get",
  description: "Detalha um pedido específico (GET /pedidos/{idPedido}), incluindo itens.",
  inputSchema: {
    type: "object",
    properties: { idPedido: { type: "string", description: "ID interno do pedido" } },
    required: ["idPedido"],
    additionalProperties: false,
  },
  handler: async ({ idPedido }) => textResult(await tinyRequest(env, `/pedidos/${idPedido}`)),
},
```

- Para escrita, use
  `tinyRequest(env, path, { method: "POST" | "PUT" | "DELETE", body })` e
  devolva com `writeResult(...)`.
- Os endpoints e parâmetros da Tiny estão em
  https://api-docs.erp.olist.com/api-reference.
- Depois de publicar, reconecte o conector no Claude.

### Versão minificada

```bash
cd cloudflare && npm run build   # gera dist/worker-minimal.min.js
```

---

## Licença

[MIT](LICENSE)
