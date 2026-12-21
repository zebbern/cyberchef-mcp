import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createCipheriv, generateKeyPairSync } from "node:crypto";
import { after, describe, test } from "node:test";
import { availabilityFor, loadCatalog, usesNetwork } from "../src/catalog.ts";
import { ChefCancelledError, ChefOperationError, ChefTimeoutError } from "../src/errors.ts";
import { bake, lastWorkerExit, runOperation, shutdownWorkers, workerThreadId } from "../src/execute.ts";
import { withSession } from "./session.ts";

after(shutdownWorkers);

const INPUT = "64 47 56 7a 64 41 3d 3d";

describe("execute", { concurrency: 1 }, () => {
  test("From Hex (Auto) then From Base64 yields test", { timeout: 180_000 }, async () => {
    const baked = await bake(INPUT, [
      { op: "From Hex", args: ["Auto"] },
      { op: "From Base64", args: ["A-Za-z0-9+/=", true, false] },
    ]);
    assert.deepEqual(baked, { output: "test", encoding: "utf8", type: "byteArray" });
  });

  test("gzip output is base64 and does not throw", { timeout: 180_000 }, async () => {
    const result = await runOperation("Gzip", "test");
    assert.equal(result.encoding, "base64");
    assert.deepEqual([...Buffer.from(result.output, "base64").subarray(0, 2)], [0x1f, 0x8b]);
  });

  test("accented text comes back as text, and binary still as base64", { timeout: 180_000 }, async () => {
    assert.deepEqual(await runOperation("To Upper case", "café"), { output: "CAFÉ", encoding: "utf8", type: "string" });
    assert.equal((await runOperation("JSON Beautify", '{"city":"Málaga"}')).output, '{\n    "city": "Málaga"\n}');
    const bytes = await runOperation("From Hex", "ff 00 e9 80", "utf8");
    assert.deepEqual(bytes, { output: "/wDpgA==", encoding: "base64", type: "byteArray" });
  });

  test("a cipher gets the exact bytes, however they arrive", { timeout: 180_000 }, async () => {
    const plain = "Meet at pier 39. Bring €5, a café map and 🎉";
    const cipher = createCipheriv("aes-128-cbc", "sixteen byte key", "initial vector 1");
    const bytes = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const Key = { option: "UTF8", string: "sixteen byte key" };
    const IV = { option: "UTF8", string: "initial vector 1" };
    const decrypt = { op: "AES Decrypt", args: { Key, IV } };

    assert.equal((await runOperation("AES Encrypt", plain, "utf8", { Key, IV })).output, bytes.toString("hex"), "same as OpenSSL");
    const raw = await runOperation("AES Encrypt", plain, "utf8", { Key, IV, Output: "Raw" });
    assert.deepEqual([raw.output, raw.encoding], [bytes.toString("base64"), "base64"]);

    assert.equal((await bake(bytes.toString("hex"), [decrypt])).output, plain);
    assert.equal((await bake(bytes.toString("hex"), [decrypt], "hex")).output, plain);
    assert.equal((await bake(bytes.toString("base64"), [decrypt], "base64")).output, plain);
    assert.equal((await bake(bytes.toString("base64"), [{ op: "From Base64" }, decrypt])).output, plain);
    await assert.rejects(() => bake(bytes.toString("base64"), [decrypt]), /input format is Hex, but the data is not hex.*Raw.*From Base64/);
  });

  test("bytes from a stream cipher are never shown as text", { timeout: 180_000 }, async () => {
    const args = { Key: { option: "Hex", string: "11".repeat(32) }, Nonce: { option: "Hex", string: "22".repeat(24) } };
    // Every byte of this result happens to be a printable Latin-1 character.
    const sealed = await runOperation("XSalsa20", "sixteen byte txt", "utf8", { ...args, Input: "Raw" });
    assert.equal(sealed.encoding, "base64");
    assert.equal((await runOperation("XSalsa20", sealed.output, "base64", args)).output, "sixteen byte txt");
  });

  test("baking steps together gives what running them one by one gives", { timeout: 180_000 }, async () => {
    const upper = await runOperation("To Upper case", "café");
    for (const op of ["To Base64", "To Hex", "MD5", "Reverse"]) {
      const together = await bake("café", [{ op: "To Upper case" }, { op }]);
      assert.equal(together.output, (await runOperation(op, upper.output)).output, op);
    }
    assert.equal((await bake("café", [{ op: "To Upper case" }, { op: "To Base64" }])).output, Buffer.from("CAFÉ").toString("base64"));
  });

  test("every available operation runs its own code", { timeout: 180_000 }, async () => {
    const missing: string[] = [];
    for (const operation of loadCatalog().operations) {
      if (!availabilityFor(operation).available || usesNetwork(operation) || operation.name === "Sleep") continue;
      await runOperation(operation.name, "", "utf8", undefined, { timeoutMs: 20_000 }).catch((error: Error) => {
        if (/no operation named|Couldn't find|is not defined|Cannot access|is not a function|digital envelope/i.test(error.message)) {
          missing.push(`${operation.name}: ${error.message}`);
        }
      });
    }
    assert.deepEqual(missing, []);
  });

  test("operations whose name and class name differ run the right one", { timeout: 180_000 }, async () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = publicKey.export({ type: "spki", format: "pem" }) as string;
    const { x, y, crv } = publicKey.export({ format: "jwk" });
    const jwk = JSON.parse((await runOperation("PEM to JWK", pem)).output);
    assert.deepEqual([jwk.x, jwk.y, jwk.crv], [x, y, crv]);
    const back = await runOperation("JWK to PEM", JSON.stringify(jwk));
    assert.equal(back.output.replace(/\s/g, ""), pem.replace(/\s/g, ""));
  });

  test("LM Hash, Generate all hashes and Fuzzy Match run", { timeout: 180_000 }, async () => {
    assert.equal((await runOperation("LM Hash", "password")).output, "E52CAC67419A9A224A3B108F3FA6CB6D");
    assert.match((await runOperation("Generate all hashes", "password")).output, /E52CAC67419A9A224A3B108F3FA6CB6D/i);
    assert.match((await runOperation("Fuzzy Match", "the quick brown fox", "utf8", { Search: "quick" })).output, /\[\[quick\]\]/);
  });

  test("what an HTML result says in its tags is kept as text", { timeout: 180_000 }, async () => {
    const diff = await runOperation("Diff", "port=80 <b>\n\nport=90 <b>", "utf8", { "Diff by": "Word" });
    assert.match(diff.output, /\[-.*80.*-\]\{\+.*90.*\+\} <b>/);
    assert.match((await runOperation("Parse IPv4 header", "4500003c1c4640004006b1e6c0a80068c0a80001")).output, /Version\t4\n/);
    const table = (Format: string) => runOperation("To Table", "a,b\n1,2", "utf8", { "Row delimiters": "\\n", Format });
    assert.match((await table("HTML")).output, /^<table[\s\S]*<td>a<\/td>/);
    assert.match((await table("ASCII")).output, /\| a \| b \|/);
    assert.equal((await runOperation("Regular expression", "ab12", "utf8", { Regex: "\\d+" })).output, "ab[[12]]");
  });

  test("text that looks like Latin-1 bytes stays the text it is", { timeout: 180_000 }, async () => {
    assert.equal((await runOperation("To Upper case", "Â£5")).output, "Â£5");
    assert.equal((await runOperation("Decode text", "c3a9", "hex", { Encoding: "ISO-8859-1 Latin 1 Western European (28591)" })).output, "Ã©");
  });

  test("Argon2 loads and matches the CyberChef test vector", { timeout: 180_000 }, async () => {
    const encoded = "$argon2i$v=19$m=4096,t=3,p=1$c29tZXNhbHQ$s43my9eBljQADuF/LWCG8vGqwAJzOorKQ0Yog8jFvbw";
    const hashed = await runOperation("Argon2", "argon2password", "utf8", { Salt: { option: "UTF8", string: "somesalt" } });
    assert.equal(hashed.output, encoded);
    const compared = await runOperation("Argon2 compare", "argon2password", "utf8", [encoded]);
    assert.equal(compared.output, "Match: argon2password");
  });

  test("a failing step is named, with what it was given", { timeout: 180_000 }, async () => {
    await assert.rejects(
      () => bake("hello", [{ op: "To Hex" }, { op: "Gunzip" }, { op: "To Hex" }]),
      (error) => error instanceof ChefOperationError
        && /^Step 2 of 3 \(Gunzip\) failed: invalid file signature.* Step 1 gave it: "68 65 6c 6c 6f"$/.test(error.message),
    );
    await assert.rejects(() => runOperation("Gunzip", "hello"), /^ChefOperationError: Gunzip failed: invalid file signature/);
  });

  test("input that is not the encoding it claims is an error", { timeout: 180_000 }, async () => {
    await assert.rejects(() => bake("not base64!", [], "base64"), /not valid base64/);
    await assert.rejects(() => bake("abcde", [], "base64"), /not valid base64/);
    await assert.rejects(() => bake("abc", [], "hex"), /not valid hex/);
    assert.equal((await bake("aGk", [], "base64")).output, "hi");
    assert.equal((await bake("aGk_\naGk-", [], "base64")).encoding, "utf8");
  });

  test("bake takes step names, web-app marks, and the name of a saved recipe", { timeout: 180_000 }, async () => {
    await withSession(async ({ call, callError }) => {
      assert.equal((await call("bake", { input: "hi", recipe: ["To Hex", "To Base64"] })).output, "NjggNjk=");
      assert.equal((await call("bake", { input: "hi", recipe: '[{"op":"To Hex"}]' })).output, "68 69");
      const recipe = [{ op: "To Hex", args: ["Space", 0], breakpoint: true }, { op: "To Base64", disabled: true }];
      assert.equal((await call("bake", { input: "hi", recipe })).output, "68 69");
      assert.match(await callError("bake", { input: "hi", recipe: "no such recipe" }), /No saved recipe named "no such recipe"/);
      assert.match(await callError("bake", { input: "hi", recipe: [{ op: "To Hex", arguments: {} }] }), /arguments/);
      assert.match(await callError("run_operation", { name: "To Hex", input: "hi", arguments: {} }), /arguments/);
    });
  });

  test("a timeout terminates the worker", { timeout: 180_000 }, async () => {
    await runOperation("To Hex", "A");
    const threadId = workerThreadId();
    assert.equal(typeof threadId, "number");
    const started = Date.now();
    await assert.rejects(
      () => runOperation("Sleep", "hi", "utf8", [30_000], { timeoutMs: 400 }),
      (error) => error instanceof ChefTimeoutError && /terminated/.test(error.message),
    );
    assert.ok(Date.now() - started < 15_000);
    assert.equal(lastWorkerExit()?.threadId, threadId);
    assert.equal(workerThreadId(), null);
    assert.equal((await runOperation("To Hex", "A")).output, "41");
  });

  test("cancelling stops the running job and drops a queued one", { timeout: 180_000 }, async () => {
    await runOperation("To Hex", "A");
    const started = Date.now();
    const running = new AbortController();
    const queued = new AbortController();
    const first = runOperation("Sleep", "hi", "utf8", [30_000], { signal: running.signal });
    const second = runOperation("To Hex", "B", "utf8", undefined, { signal: queued.signal });
    const third = runOperation("To Hex", "C");
    queued.abort();
    await assert.rejects(second, ChefCancelledError);
    running.abort();
    await assert.rejects(first, ChefCancelledError);
    assert.equal((await third).output, "43");
    assert.ok(Date.now() - started < 20_000);
    await assert.rejects(runOperation("To Hex", "D", "utf8", undefined, { signal: running.signal }), ChefCancelledError);
  });
});
