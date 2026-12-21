import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createChefServer } from "../src/server.ts";

export type Session = {
  client: Client;
  /** The tool's JSON result. Fails the test if the tool returned an error. */
  call: (name: string, args?: Record<string, unknown>) => Promise<any>;
  /** The tool's error text. Fails the test if the tool succeeded. */
  callError: (name: string, args?: Record<string, unknown>) => Promise<string>;
};

export async function withSession<T>(run: (session: Session) => Promise<T>): Promise<T> {
  const server = createChefServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "cyberchef-mcp-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const raw = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: (result.content as { text: string }[])[0]?.text ?? "" };
  };
  try {
    return await run({
      client,
      call: async (name, args) => {
        const { isError, text } = await raw(name, args);
        assert.equal(isError, false, text);
        return JSON.parse(text);
      },
      callError: async (name, args) => {
        const { isError, text } = await raw(name, args);
        assert.equal(isError, true, text);
        return text;
      },
    });
  } finally {
    await client.close();
    await server.close();
  }
}

export async function withEnv(values: Record<string, string>, run: () => Promise<void>): Promise<void> {
  const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  try {
    await run();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
