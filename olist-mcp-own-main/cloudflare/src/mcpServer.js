import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getAuthStatus } from "./tinyAuth.js";
import { tinyRequest } from "./tinyClient.js";

function textResult(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text }] };
}

function errorResult(err) {
  return { content: [{ type: "text", text: `Erro: ${err.message}` }], isError: true };
}

/**
 * Monta o McpServer para UMA requisição. Em modo stateless (sem
 * sessionIdGenerator) isso é seguro e barato de refazer a cada fetch() do
 * Worker — não há estado em memória entre requisições numa Worker isolate
 * de qualquer forma, então recriar por request é o padrão recomendado.
 */
export function createServer(env, baseUrl) {
  const server = new McpServer({
    name: "olist-mcp-own",
    version: "1.0.0",
  });

  server.registerTool(
    "olist_authenticate",
    {
      title: "Autenticar com a Tiny/Olist",
      description:
        "Retorna o link para autorizar o acesso à sua conta Tiny/Olist. Abra-o " +
        "no navegador e faça login — depois disso as outras tools olist_* " +
        "já funcionam. Rode de novo sempre que uma tool disser que a sessão " +
        "expirou.",
      inputSchema: {},
    },
    async () =>
      textResult(
        `Abra este link no navegador para autorizar o acesso à sua conta Tiny/Olist:\n\n${baseUrl}/authorize`
      )
  );

  server.registerTool(
    "olist_auth_status",
    {
      title: "Status da autenticação",
      description: "Mostra se há uma sessão salva com a Tiny/Olist e quando ela expira.",
      inputSchema: {},
    },
    async () => {
      try {
        return textResult(await getAuthStatus(env));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "olist_pedidos_list",
    {
      title: "Listar pedidos",
      description: "Lista pedidos de venda (GET /pedidos) com filtros opcionais.",
      inputSchema: {
        numero: z.number().int().optional().describe("Número do pedido"),
        nomeCliente: z.string().optional(),
        cpfCnpj: z.string().optional(),
        dataInicial: z.string().optional().describe("YYYY-MM-DD — data de criação do pedido"),
        dataFinal: z.string().optional().describe("YYYY-MM-DD — data de criação do pedido"),
        situacao: z
          .number()
          .int()
          .min(0)
          .max(9)
          .optional()
          .describe(
            "0 Aberta, 1 Faturada, 2 Cancelada, 3 Aprovada, 4 Preparando envio, " +
              "5 Enviada, 6 Entregue, 7 Pronto envio, 8 Dados incompletos, 9 Não entregue"
          ),
        origemPedido: z.number().int().min(0).max(1).optional().describe("0 Venda, 1 PDV"),
        orderBy: z.enum(["asc", "desc"]).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
    },
    async (args) => {
      try {
        return textResult(await tinyRequest(env, "/pedidos", { query: args }));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "olist_pedidos_get",
    {
      title: "Obter pedido",
      description: "Detalha um pedido específico (GET /pedidos/{idPedido}), incluindo itens.",
      inputSchema: {
        idPedido: z.string().describe("ID interno do pedido (campo `id` de olist_pedidos_list)"),
      },
    },
    async ({ idPedido }) => {
      try {
        return textResult(await tinyRequest(env, `/pedidos/${idPedido}`));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "olist_contatos_list",
    {
      title: "Listar contatos",
      description: "Lista contatos/clientes (GET /contatos) com filtros opcionais.",
      inputSchema: {
        nome: z.string().optional(),
        situacao: z
          .enum(["B", "A", "I", "E"])
          .optional()
          .describe("B ativo, A ativo c/ acesso, I inativo, E excluído"),
        cpfCnpj: z.string().optional(),
        celular: z.string().optional(),
        orderBy: z.enum(["asc", "desc"]).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
    },
    async (args) => {
      try {
        return textResult(await tinyRequest(env, "/contatos", { query: args }));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "olist_contatos_get",
    {
      title: "Obter contato",
      description: "Detalha um contato específico (GET /contatos/{idContato}), incluindo e-mail e telefone.",
      inputSchema: {
        idContato: z.string(),
      },
    },
    async ({ idContato }) => {
      try {
        return textResult(await tinyRequest(env, `/contatos/${idContato}`));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "olist_produtos_list",
    {
      title: "Listar produtos",
      description: "Lista produtos (GET /produtos) com filtros opcionais.",
      inputSchema: {
        nome: z.string().optional(),
        codigo: z.string().optional(),
        situacao: z.enum(["A", "I", "E"]).optional().describe("A ativo, I inativo, E excluído"),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
    },
    async (args) => {
      try {
        return textResult(await tinyRequest(env, "/produtos", { query: args }));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "olist_produtos_get",
    {
      title: "Obter produto",
      description: "Detalha um produto específico (GET /produtos/{idProduto}).",
      inputSchema: {
        idProduto: z.string(),
      },
    },
    async ({ idProduto }) => {
      try {
        return textResult(await tinyRequest(env, `/produtos/${idProduto}`));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "olist_estoque_get",
    {
      title: "Consultar estoque",
      description: "Consulta o saldo de estoque de um produto (GET /estoque/{idProduto}).",
      inputSchema: {
        idProduto: z.string(),
      },
    },
    async ({ idProduto }) => {
      try {
        return textResult(await tinyRequest(env, `/estoque/${idProduto}`));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}
