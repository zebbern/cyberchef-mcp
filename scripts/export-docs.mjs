/**
 * Write docs/tools.json and docs/operations.json from the running server.
 * tools.json is the MCP tool list. operations.json is every catalog operation and its arguments.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describeOperation, loadCatalog } from "../src/catalog.ts";
import { shutdownWorkers } from "../src/execute.ts";
import { createChefServer } from "../src/server.ts";

const docs = path.resolve(import.meta.dirname, "../docs");

function writeJson(name, value) {
  writeFileSync(path.join(docs, name), `${JSON.stringify(value, null, 2)}\n`);
}

const server = createChefServer();
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "cyberchef-docs", version: "1.0.0" });
await server.connect(serverTransport);
await client.connect(clientTransport);

const tools = [];
let cursor;
do {
  const page = await client.listTools(cursor ? { cursor } : {});
  tools.push(...page.tools);
  cursor = typeof page.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : undefined;
} while (cursor);

writeJson("tools.json", {
  server: "cyberchef",
  tools,
  mountedTools: {
    name: "cc_<slug>",
    addedBy: ["enable_category", "enable_operations"],
    removedBy: ["disable_category", "disable_operations"],
    arguments: "input, inputEncoding, inputPath, outputPath, and overwrite, plus one field for each CyberChef argument. The field name is the argument name. Argument definitions are in operations.json.",
  },
});

const { version } = JSON.parse(readFileSync(path.join(import.meta.dirname, "cyberchef.json"), "utf8"));
const operations = loadCatalog().operations.map(({ name }) => describeOperation(name));

writeJson("operations.json", {
  source: `CyberChef ${version} Categories.json and OperationConfig.json`,
  count: operations.length,
  operations,
});

await client.close();
await server.close();
await shutdownWorkers();
console.error(`export-docs: ${tools.length} tools, ${operations.length} operations`);
