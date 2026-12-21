import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import { shutdownWorkers } from "../src/execute.ts";
import { runAcrossInput, type FolderOutput } from "../src/files.ts";
import { resolvePath } from "../src/settings.ts";
import { withEnv, withSession } from "./session.ts";

after(shutdownWorkers);

function folder(files: Record<string, string | Buffer>): { root: string; inputPath: string; outputPath: string } {
  const root = mkdtempSync(path.join(tmpdir(), "cyberchef-files-"));
  const inputPath = path.join(root, "in");
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(inputPath, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return { root, inputPath, outputPath: path.join(root, "out") };
}

describe("file input and output", { concurrency: 1 }, () => {
  test("a saved result is a path, a size and a preview, not the whole output", { timeout: 180_000 }, async () => {
    const { root, inputPath } = folder({ "in.txt": "x".repeat(100_000) });
    const outputPath = path.join(root, "out.txt");
    await withSession(async ({ client, call }) => {
      const args = { name: "To Base64", inputPath: path.join(inputPath, "in.txt"), outputPath };
      const result = await client.callTool({ name: "run_operation", arguments: args });
      const text = (result.content as { text: string }[])[0]!.text;
      assert.ok(text.length < 600, `${text.length} characters`);
      const saved = JSON.parse(text);
      assert.equal(saved.outputPath, outputPath);
      assert.equal(saved.byteLength, readFileSync(outputPath).length);
      assert.ok(readFileSync(outputPath, "utf8").startsWith(saved.preview));
      assert.equal(readFileSync(outputPath, "utf8"), Buffer.from("x".repeat(100_000)).toString("base64"));

      const gzipped = await call("run_operation", { name: "Gzip", input: "test", outputPath: path.join(root, "out.gz") });
      assert.match(gzipped.previewHex, /^1f8b/);
      assert.deepEqual([...readFileSync(path.join(root, "out.gz")).subarray(0, 2)], [0x1f, 0x8b]);
    });
  });

  test("a byte order mark survives being saved", { timeout: 180_000 }, async () => {
    const bytes = Buffer.from("\uFEFFname,age\n", "utf8");
    const { root, inputPath } = folder({ "bom.gz": gzipSync(bytes) });
    const outputPath = path.join(root, "bom.csv");
    await withSession(async ({ call }) => {
      await call("run_operation", { name: "Gunzip", inputPath: path.join(inputPath, "bom.gz"), outputPath });
    });
    assert.deepEqual(readFileSync(outputPath), bytes);
  });

  test("output that is not saved is cut to the limit and says so", { timeout: 180_000 }, async () => {
    await withEnv({ CYBERCHEF_MAX_OUTPUT_CHARS: "1000" }, () => withSession(async ({ call }) => {
      const long = await call("run_operation", { name: "To Hex", input: "x".repeat(5_000) });
      assert.equal(long.output.length, 1_000);
      assert.equal(long.truncated, true);
      assert.match(long.note, /first 1000 of 14999 characters\. Set outputPath/);

      // Every NUL is six characters in JSON, and base64 has to stay decodable.
      const nulls = await call("run_operation", { name: "From Hex", input: "00".repeat(900) });
      assert.ok(JSON.stringify(nulls.output).length <= 2_000);
      const binary = await call("run_operation", { name: "From Hex", input: "ff".repeat(5_000) });
      assert.equal(binary.output.length % 4, 0);

      const short = await call("run_operation", { name: "To Hex", input: "x" });
      assert.deepEqual(short, { output: "78", encoding: "utf8", type: "string" });
    }));
  });

  test("a folder is baked file by file into an output folder", { timeout: 180_000 }, async () => {
    const { inputPath, outputPath } = folder({ "one.txt": "one", "nested/two.txt": "two" });
    await withSession(async ({ call }) => {
      const baked = await call("bake", { inputPath, outputPath, recipe: ["To Upper case"] });
      assert.deepEqual(baked.files.map((entry: { file: string; preview: string }) => [entry.file, entry.preview]), [
        [path.join("nested", "two.txt"), "TWO"], ["one.txt", "ONE"],
      ]);
      assert.equal(baked.outputPath, outputPath);
      assert.equal(readFileSync(path.join(outputPath, "nested", "two.txt"), "utf8"), "TWO");
      assert.equal(baked.truncated, undefined);
    });
  });

  test("a folder's results share one limit", { timeout: 180_000 }, async () => {
    const files = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`${index}.txt`, "x".repeat(3_000)]));
    const { inputPath, outputPath } = folder(files);
    await withEnv({ CYBERCHEF_MAX_OUTPUT_CHARS: "4000" }, () => withSession(async ({ call }) => {
      const shown = JSON.stringify(await call("run_operation", { name: "To Hex", inputPath }));
      assert.ok(shown.length < 9_000, `${shown.length} characters`);
      const saved = JSON.stringify(await call("run_operation", { name: "To Hex", inputPath, outputPath }));
      assert.ok(saved.length < 5_000, `${saved.length} characters`);
    }));
  });

  test("one failing file is reported and the rest of the folder still runs", { timeout: 180_000 }, async () => {
    const { inputPath, outputPath } = folder({ "a.gz": gzipSync("one"), "b.txt": "not gzip", "c.gz": gzipSync("two") });
    await withSession(async ({ call, callError }) => {
      const baked = await call("run_operation", { name: "Gunzip", inputPath, outputPath });
      assert.deepEqual(baked.files.map((entry: { preview: string }) => entry.preview), ["one", "two"]);
      assert.equal(baked.failures.length, 1);
      assert.equal(baked.failures[0].file, "b.txt");
      assert.match(baked.failures[0].error, /invalid file signature/);
      assert.deepEqual(readdirSync(outputPath).sort(), ["a.gz", "c.gz"]);
      assert.match(await callError("run_operation", { name: "Not A Real Operation", inputPath }), /Unknown operation/);
    });
  });

  test("existing files are kept unless overwrite is set", { timeout: 180_000 }, async () => {
    const { root, inputPath, outputPath } = folder({ "a.txt": "a", "b.txt": "b" });
    const single = path.join(root, "keep.txt");
    writeFileSync(single, "precious");
    mkdirSync(outputPath);
    writeFileSync(path.join(outputPath, "b.txt"), "precious");
    await withSession(async ({ call, callError }) => {
      assert.match(await callError("run_operation", { name: "To Hex", input: "x", outputPath: single }), /already exists.*overwrite/);
      assert.equal(readFileSync(single, "utf8"), "precious");
      assert.match(await callError("run_operation", { name: "To Hex", inputPath, outputPath }), /already exists/);
      assert.deepEqual(readdirSync(outputPath), ["b.txt"], "nothing is written before the check");

      await call("run_operation", { name: "To Hex", input: "x", outputPath: single, overwrite: true });
      assert.equal(readFileSync(single, "utf8"), "78");
      await call("run_operation", { name: "To Hex", inputPath, outputPath, overwrite: true });
      assert.equal(readFileSync(path.join(outputPath, "b.txt"), "utf8"), "62");
    });
  });

  test("an output folder inside the input folder is not read as input", { timeout: 180_000 }, async () => {
    const { inputPath } = folder({ "a.txt": "a" });
    const outputPath = path.join(inputPath, "out");
    await withSession(async ({ call }) => {
      for (const _ of [1, 2]) {
        const baked = await call("run_operation", { name: "To Hex", inputPath, outputPath, overwrite: true });
        assert.deepEqual(baked.files.map((entry: { file: string }) => entry.file), ["a.txt"]);
      }
    });
  });

  test("nothing is written when nothing was decoded", { timeout: 180_000 }, async () => {
    const { root } = folder({ "a.txt": "a" });
    const outputPath = path.join(root, "decoded.txt");
    await withSession(async ({ call }) => {
      assert.equal((await call("magic", { input: "Please send the invoice by Friday.", outputPath })).decoded, false);
      assert.equal(readdirSync(root).includes("decoded.txt"), false);
      assert.equal((await call("magic", { input: "aGVsbG8gd29ybGQ=", outputPath })).decoded, true);
      assert.equal(readFileSync(outputPath, "utf8"), "hello world");
    });
  });

  test("a folder past its budget stops and reports what is left", async () => {
    const { inputPath } = folder({ "one.txt": "one", "two.txt": "two" });
    await withEnv({ CYBERCHEF_FOLDER_TIMEOUT_MS: "1" }, async () => {
      // The 25 ms run guarantees the 1 ms budget is spent after one file on any machine.
      const baked = (await runAcrossInput({ inputPath }, async (input) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { output: input, encoding: "utf8", type: "string" };
      })) as FolderOutput;
      assert.equal(baked.truncated, true);
      assert.ok((baked.remainingFiles ?? 0) >= 1);
      assert.equal(baked.files.length + (baked.remainingFiles ?? 0), 2);
    });
  });

  test("cancelling stops a folder, and progress counts its files", { timeout: 180_000 }, async () => {
    const { inputPath, outputPath } = folder(Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`${index}.txt`, "x"])));
    await withSession(async ({ client, call }) => {
      await call("run_operation", { name: "To Hex", input: "warm up" });
      const seen: { progress: number; total?: number; message?: string }[] = [];
      const controller = new AbortController();
      await assert.rejects(client.callTool(
        { name: "run_operation", arguments: { name: "Sleep", args: [150], inputPath, outputPath } },
        undefined,
        {
          signal: controller.signal,
          onprogress: (update) => {
            seen.push(update);
            if (update.progress === 2) controller.abort();
          },
        },
      ));
      assert.deepEqual(seen.map((update) => [update.progress, update.total, update.message]), [
        [0, 10, "0.txt"], [1, 10, "1.txt"], [2, 10, "2.txt"],
      ]);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert.deepEqual(readdirSync(outputPath).sort(), ["0.txt", "1.txt"]);
    });
  });

  test("input and inputPath are one or the other", async () => {
    await withSession(async ({ callError }) => {
      assert.match(await callError("bake", { input: "a", inputPath: "b", recipe: [] }), /not both/);
      assert.match(await callError("bake", { recipe: [] }), /Provide input or inputPath/);
    });
  });

  test("a path may start with ~", () => {
    assert.equal(resolvePath("~/notes/a.txt"), path.join(homedir(), "notes", "a.txt"));
    assert.equal(resolvePath("~"), homedir());
    assert.equal(resolvePath("a~b"), path.resolve("a~b"));
  });
});
