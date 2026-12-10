import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";

const server = createServer();
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

const client = new Client({ name: "smoke-test", version: "0.0.0" });

await Promise.all([
  server.connect(serverTransport),
  client.connect(clientTransport),
]);

const { tools } = await client.listTools();
console.log(`Tools registradas: ${tools.length}`);
for (const t of tools) console.log(` - ${t.name}`);

// Sem config.json, olist_auth_status deve responder com um erro claro,
// não explodir o processo.
const authStatus = await client.callTool({ name: "olist_auth_status", arguments: {} });
console.log("\nolist_auth_status ->", JSON.stringify(authStatus, null, 2));

const authenticate = await client.callTool({ name: "olist_authenticate", arguments: {} });
console.log("\nolist_authenticate ->", JSON.stringify(authenticate, null, 2));

const pedidosList = await client.callTool({
  name: "olist_pedidos_list",
  arguments: { dataInicial: "2026-07-01", dataFinal: "2026-07-31", limit: 10 },
});
console.log("\nolist_pedidos_list ->", JSON.stringify(pedidosList, null, 2));

process.exit(0);
