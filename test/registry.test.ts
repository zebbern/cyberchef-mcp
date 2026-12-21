import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";
import { availabilityFor, loadCatalog, requireCategory, toolNameFor } from "../src/catalog.ts";
import { shutdownWorkers } from "../src/execute.ts";
import { operationInputShape } from "../src/schema.ts";
import { withSession } from "./session.ts";

after(shutdownWorkers);

const toolNames = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name);

/** Every array schema needs items: OpenAI rejects a tool without them. */
function arraysWithoutItems(schema: unknown, path = "$"): string[] {
  if (!schema || typeof schema !== "object") return [];
  const own = (schema as { type?: unknown }).type === "array" && !("items" in schema) ? [path] : [];
  return [...own, ...Object.entries(schema).flatMap(([key, value]) => arraysWithoutItems(value, `${path}.${key}`))];
}

describe("registry", { concurrency: 1 }, () => {
  test("the tool list stays small, and its schemas suit every client", async () => {
    await withSession(async ({ client }) => {
      const listed = await client.listTools();
      assert.equal(listed.tools.length, 15);
      assert.ok(JSON.stringify(listed).length < 14_000, `${JSON.stringify(listed).length} characters`);
      for (const tool of listed.tools) assert.deepEqual(arraysWithoutItems(tool.inputSchema), [], tool.name);
    });
  });

  test("enable_category mounts slugs and disable_category removes only those tools", { timeout: 180_000 }, async () => {
    const expected = requireCategory("Language").operations.map((operation) => toolNameFor(operation.name));
    await withSession(async ({ client, call }) => {
      const before = await toolNames(client);
      assert.deepEqual((await call("enable_category", { category: "language" })).mounted, expected);
      assert.deepEqual((await toolNames(client)).sort(), [...before, ...expected].sort());
      assert.deepEqual((await call("disable_category", { category: "Language" })).removed, expected);
      assert.deepEqual(await toolNames(client), before);
    });
  });

  test("a tool mounted twice stays until both requests are undone", async () => {
    await withSession(async ({ client, call }) => {
      const tool = toolNameFor("Remove Diacritics");
      await call("enable_category", { category: "Language" });
      await call("enable_operations", { names: ["Remove Diacritics"] });
      assert.equal((await call("disable_category", { category: "Language" })).removed.includes(tool), false);
      assert.ok((await toolNames(client)).includes(tool));
      assert.deepEqual((await call("disable_operations", { names: ["Remove Diacritics"] })).removed, [tool]);
    });
  });

  test("a mounted tool works on its defaults and on changed arguments", { timeout: 180_000 }, async () => {
    await withSession(async ({ call }) => {
      await call("enable_operations", { names: ["To Base64", "From Base64", "Split", "SHA2", "Parse DateTime"] });
      const run = async (name: string, args: Record<string, unknown>) => (await call(name, args)).output;
      assert.equal(await run("cc_to_base64", { input: "hello world" }), "aGVsbG8gd29ybGQ=");
      assert.equal(await run("cc_from_base64", { input: "aGk_", Alphabet: "A-Za-z0-9-_" }), "hi?");
      assert.equal(await run("cc_split", { input: "a,b" }), "a\nb");
      assert.match(await run("cc_sha2", { input: "abc", Size: "256" }), /^ba7816bf/);
      const parsed = await run("cc_parse_datetime", { input: "12/25/2026 10:00:00", "Built in formats": "American-style date and time" });
      assert.match(parsed, /25th December 2026/);
    });
  });

  test("a mounted tool's defaults give the same result as run_operation", { timeout: 180_000 }, async () => {
    const names = loadCatalog().operations
      .filter((operation) => availabilityFor(operation).available && operation.args.some((arg) => arg.type?.startsWith("editableOption")))
      .map((operation) => operation.name);
    assert.ok(names.includes("Enigma") && names.includes("From Base85"), names.join(", "));
    await withSession(async ({ client, call }) => {
      await call("enable_operations", { names });
      for (const name of names) {
        const input = "aGVsbG8gd29ybGQ=";
        const mounted = await client.callTool({ name: toolNameFor(name), arguments: { input } });
        const direct = await client.callTool({ name: "run_operation", arguments: { name, input } });
        assert.deepEqual(mounted.content, direct.content, name);
      }
    });
  });

  test("no mounted tool requires an argument that CyberChef has a default for", () => {
    for (const { name, args } of loadCatalog().operations) {
      const parsed = z.object(operationInputShape(args)).strict().safeParse({ input: "x" });
      assert.ok(parsed.success, `${name}: ${parsed.error?.message}`);
    }
  });
});
