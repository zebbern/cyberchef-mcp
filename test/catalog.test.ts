import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  categoriesFilePath,
  describeOperation,
  listCategories,
  loadCatalog,
  operationNames,
  readCategories,
  searchOperations,
} from "../src/catalog.ts";
import { withEnv, withSession } from "./session.ts";

const best = (query: string) => searchOperations(query).operations[0]?.name;

describe("catalog", { concurrency: 1 }, () => {
  test("category and operation counts match Categories.json", () => {
    const raw = readCategories(categoriesFilePath());
    assert.deepEqual(
      listCategories(),
      raw.map((category) => ({ name: category.name, operationCount: category.operations.length })),
    );
  });

  test("list_categories ignores case, and an unknown name lists the real ones", async () => {
    assert.equal(listCategories("Data Format")[0]?.name, "Data format");
    await withSession(async ({ callError }) => {
      assert.match(await callError("list_categories", { name: "Hashes" }), /Unknown category "Hashes"\. Categories: .*Hashing/);
    });
  });

  test("missing Categories.json fails with the missing path", () => {
    const missing = "C:\\no\\such\\cyberchef\\Categories.json";
    assert.throws(() => readCategories(missing), new RegExp(missing.replace(/\\/g, "\\\\")));
  });

  test("search understands what an operation does, not only its name", () => {
    assert.equal(best("base64 decode"), "From Base64");
    assert.equal(best("decode base64"), "From Base64");
    assert.equal(best("encode base64"), "To Base64");
    assert.equal(best("decrypt aes"), "AES Decrypt");
    assert.equal(best("sha256"), "SHA2");
    assert.equal(best("SHA-256 hash"), "SHA2");
    assert.equal(best("md5 hash"), "MD5");
    assert.equal(best("hex to text"), "From Hex");
    assert.equal(best("text to hex"), "To Hex");
    assert.equal(best("caesar cipher"), "Caesar Box Cipher");
    assert.deepEqual(searchOperations("hex to base64").operations.slice(0, 2).map((hit) => hit.name), ["From Hex", "To Base64"]);
    assert.deepEqual(searchOperations("qwertyzzz"), { total: 0, operations: [] });
  });

  test("hits are short, unique, limited, and name their arguments", () => {
    const { total, operations } = searchOperations("encode", { limit: 5 });
    assert.equal(operations.length, 5);
    assert.ok(total > 5);
    const names = loadCatalog().operations.map((operation) => operation.name);
    assert.equal(new Set(names).size, names.length);
    assert.deepEqual(searchOperations("From Base64").operations[0]?.args, ["Alphabet", "Remove non-alphabet chars", "Strict mode"]);
    assert.ok(searchOperations("aes", { category: "Hashing" }).operations.every((hit) => hit.name !== "AES Decrypt"));
  });

  test("searching without a query returns names only", async () => {
    await withSession(async ({ call }) => {
      const { categories } = await call("search_operations");
      assert.ok(categories["Data format"].includes("From Base64"));
      assert.deepEqual(Object.keys((await call("search_operations", { category: "hashing" })).categories), ["Hashing"]);
    });
    assert.ok(JSON.stringify(operationNames()).length < 12_000);
  });

  test("an operation that cannot run says why", () => {
    for (const name of ["Fork", "Optical Character Recognition"]) {
      const hit = searchOperations(name).operations[0];
      assert.equal(hit?.name, name);
      assert.equal(hit.available, false);
      assert.match(hit.unavailableReason ?? "", /outside the web app/);
    }
  });

  test("describe_operation gives plain text and only what a caller can use", () => {
    const described = describeOperation("AES Decrypt");
    assert.doesNotMatch(described.description, /<\w+>/);
    const args = Object.fromEntries(described.args.map((arg) => [arg.name, arg]));
    assert.deepEqual(args.Key, {
      name: "Key", type: "encoded string", default: { option: "Hex", string: "" }, choices: ["Hex", "UTF8", "Latin1", "Base64"],
    });
    assert.deepEqual(args["GCM Tag"]?.usedWhen, { Mode: ["GCM"] });
    assert.match(describeOperation("AES").name, /^AES/);
  });

  test("an unknown operation suggests real ones", async () => {
    await withSession(async ({ callError }) => {
      assert.match(await callError("run_operation", { name: "Base64 Decode", input: "aGk=" }), /Did you mean: From Base64/);
    });
  });

  test("the network switch blocks only operations that use the network", async () => {
    const isAvailable = (name: string) => searchOperations(name).operations.find((hit) => hit.name === name)?.available !== false;
    for (const value of ["false", "0", "no", "OFF"]) {
      await withEnv({ CYBERCHEF_ALLOW_NETWORK: value }, async () => {
        assert.equal(isAvailable("HTTP request"), false, value);
        assert.equal(isAvailable("DNS over HTTPS"), false, value);
        assert.equal(isAvailable("Parse IPv4 header"), true, value);
        await withSession(async ({ callError }) => {
          const text = await callError("run_operation", { name: "HTTP request", input: "https://example.com" });
          assert.match(text, /CYBERCHEF_ALLOW_NETWORK/);
        });
      });
    }
    await withEnv({ CYBERCHEF_ALLOW_NETWORK: "true" }, async () => assert.equal(isAvailable("HTTP request"), true));
  });
});
