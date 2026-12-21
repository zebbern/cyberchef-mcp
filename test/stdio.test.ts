import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";

const ENTRY = path.resolve(import.meta.dirname, "../src/index.ts");
const SERVER = path.resolve(import.meta.dirname, "../src/server.ts");
const INITIALIZE = {
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cyberchef-mcp-test", version: "1.0.0" } },
};
const NOISE = "noise from a dependency";

/** Start the real server, run one operation, and leave the server connected. */
async function runToHex({ nodeArgs = [], entry = ENTRY }: { nodeArgs?: string[]; entry?: string } = {}) {
  const server = spawn(process.execPath, [...nodeArgs, entry], { stdio: "pipe" });
  const output = { stdout: "", stderr: "" };
  const exited = new Promise<number | null>((resolve) => server.on("exit", resolve));
  server.stderr.on("data", (chunk) => { output.stderr += chunk; });
  const answered = new Promise<void>((resolve) => {
    server.stdout.on("data", (chunk) => {
      output.stdout += chunk;
      if (output.stdout.includes('"id":2')) resolve();
    });
  });
  const send = (message: object) => server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send(INITIALIZE);
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "run_operation", arguments: { name: "To Hex", input: "A" } } });
  await Promise.race([
    answered,
    exited.then((code) => { throw new Error(`Server exited with code ${code}: ${output.stderr}`); }),
  ]);
  return { server, output, exited, send };
}

/** The exit code, or "still running" once the time is up. */
async function exitWithin(exited: Promise<number | null>, ms: number): Promise<number | string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stillRunning = new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still running"), ms); });
  try {
    return await Promise.race([exited, stillRunning]);
  } finally {
    clearTimeout(timer);
  }
}

describe("stdio server", { concurrency: 1 }, () => {
  test("worker output on stdout never reaches the protocol stream", { timeout: 180_000 }, async () => {
    // The preload prints from the worker thread when a job arrives, as a CyberChef dependency would.
    const preload = path.join(mkdtempSync(path.join(tmpdir(), "cyberchef-stdio-")), "noise.cjs");
    writeFileSync(preload, `require("node:worker_threads").parentPort?.on("message", () => console.log(${JSON.stringify(NOISE)}));`);
    const { server, output } = await runToHex({ nodeArgs: ["--require", preload] });
    try {
      for (const line of output.stdout.split("\n").filter(Boolean)) assert.doesNotThrow(() => JSON.parse(line), line);
      assert.match(output.stdout, /\\"output\\":\\"41\\"/);
      assert.ok(output.stderr.includes(NOISE), `stderr was: ${output.stderr}`);
    } finally {
      server.kill();
    }
  });

  test("the server exits when its client disconnects after an operation", { timeout: 180_000 }, async () => {
    const { server, exited } = await runToHex();
    try {
      server.stdin.end();
      assert.equal(await exitWithin(exited, 10_000), 0);
    } finally {
      server.kill();
    }
  });

  test("requests piped in by a shell are all answered, although stdin ends before CyberChef has loaded", { timeout: 180_000 }, async () => {
    const server = spawn(process.execPath, [ENTRY], { stdio: "pipe" });
    let stdout = "";
    server.stdout.on("data", (chunk) => { stdout += chunk; });
    server.stderr.resume();
    const exited = new Promise<number | null>((resolve) => server.on("close", resolve));
    const call = (id: number, name: string, args: object) => ({ id, method: "tools/call", params: { name, arguments: args } });
    const messages = [
      INITIALIZE,
      { method: "notifications/initialized" },
      call(2, "magic", { input: "aGVsbG8gd29ybGQ=" }),
      call(3, "run_operation", { name: "Sleep", input: "slept", args: [3_000] }),
    ];
    server.stdin.end(messages.map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join(""));
    try {
      assert.equal(await exitWithin(exited, 60_000), 0);
      assert.match(stdout, /\\"output\\":\\"hello world\\"/);
      assert.match(stdout, /\\"output\\":\\"slept\\"/);
    } finally {
      server.kill();
    }
  });

  test("a client that leaves mid-operation does not leave the server running", { timeout: 180_000 }, async () => {
    const entry = path.join(mkdtempSync(path.join(tmpdir(), "cyberchef-stdio-")), "entry.mjs");
    writeFileSync(entry, `import { startStdioServer } from ${JSON.stringify(pathToFileURL(SERVER).href)};\nawait startStdioServer(500);\n`);
    const { server, exited, send } = await runToHex({ entry });
    try {
      send({ id: 3, method: "tools/call", params: { name: "run_operation", arguments: { name: "Sleep", input: "x", args: [25_000] } } });
      server.stdin.end();
      assert.equal(await exitWithin(exited, 10_000), 0);
    } finally {
      server.kill();
    }
  });
});
