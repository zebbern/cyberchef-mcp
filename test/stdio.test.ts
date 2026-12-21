import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const ENTRY = path.resolve(import.meta.dirname, "../src/index.ts");
const NOISE = "noise from a dependency";

/** Start the real server, run one operation, and leave the server connected. */
async function runToHex(nodeArgs: string[] = []) {
  const server = spawn(process.execPath, [...nodeArgs, ENTRY], { stdio: "pipe" });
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
  send({
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cyberchef-mcp-test", version: "1.0.0" } },
  });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "run_operation", arguments: { name: "To Hex", input: "A" } } });
  await Promise.race([
    answered,
    exited.then((code) => { throw new Error(`Server exited with code ${code}: ${output.stderr}`); }),
  ]);
  return { server, output, exited };
}

describe("stdio server", { concurrency: 1 }, () => {
  test("worker output on stdout never reaches the protocol stream", { timeout: 180_000 }, async () => {
    // The preload prints from the worker thread when a job arrives, as a CyberChef dependency would.
    const preload = path.join(mkdtempSync(path.join(tmpdir(), "cyberchef-stdio-")), "noise.cjs");
    writeFileSync(preload, `require("node:worker_threads").parentPort?.on("message", () => console.log(${JSON.stringify(NOISE)}));`);
    const { server, output } = await runToHex(["--require", preload]);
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      server.stdin.end();
      const stillRunning = new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still running"), 10_000); });
      assert.equal(await Promise.race([exited, stillRunning]), 0);
    } finally {
      clearTimeout(timer);
      server.kill();
    }
  });
});
