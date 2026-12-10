import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createServer } from "./mcpServer.js";
import {
  buildAuthorizationUrl,
  exchangeCodeForTokens,
  saveOAuthState,
  consumeOAuthState,
} from "./tinyAuth.js";

function randomState() {
  return crypto.randomUUID().replace(/-/g, "");
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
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
         <p><a href="/authorize">Autorizar acesso à conta Tiny/Olist</a></p>`
      );
    }

    if (url.pathname === "/authorize" && request.method === "GET") {
      let authUrl;
      try {
        const state = randomState();
        await saveOAuthState(env, state);
        authUrl = buildAuthorizationUrl(env, redirectUri, state);
      } catch (err) {
        return html(`<h1>Erro</h1><p>${err.message}</p>`, 500);
      }
      return Response.redirect(authUrl, 302);
    }

    if (url.pathname === "/callback" && request.method === "GET") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const errorParam = url.searchParams.get("error");

      if (errorParam) {
        return html(`<h1>Autorização negada</h1><p>${errorParam}</p>`, 400);
      }
      if (!state || !(await consumeOAuthState(env, state))) {
        return html(
          "<h1>state inválido ou expirado</h1><p>Abra /authorize de novo.</p>",
          400
        );
      }
      try {
        await exchangeCodeForTokens(env, redirectUri, code);
        return html("<h1>Conectado!</h1><p>Pode fechar esta aba e voltar pro Claude.</p>");
      } catch (err) {
        return html(`<h1>Erro ao trocar o código por token</h1><p>${err.message}</p>`, 500);
      }
    }

    if (url.pathname === "/mcp") {
      const server = createServer(env, baseUrl);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // modo stateless: cada requisição é independente
        enableJsonResponse: true,
      });
      await server.connect(transport);
      return transport.handleRequest(request);
    }

    return new Response("not found", { status: 404 });
  },
};
