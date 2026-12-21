import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { resolveArgs, unescapeText } from "../src/arguments.ts";
import { loadCatalog, requireOperation } from "../src/catalog.ts";
import { ChefInputError } from "../src/errors.ts";
import { shutdownWorkers } from "../src/execute.ts";
import { withSession } from "./session.ts";

after(shutdownWorkers);

const resolve = (name: string, args?: unknown) => resolveArgs(name, requireOperation(name).args, args);

describe("arguments", { concurrency: 1 }, () => {
  test("every operation resolves its defaults", () => {
    for (const { name, args } of loadCatalog().operations) {
      const values = resolve(name);
      assert.equal(values.length, args.length, name);
      assert.ok(values.every((value) => value !== undefined || name === "PEM to JWK"), `${name}: ${JSON.stringify(values)}`);
    }
  });

  test("named, positional, partial and JSON-text arguments give the same list", () => {
    const expected = ["A-Za-z0-9-_", true, false];
    assert.deepEqual(resolve("From Base64", { Alphabet: "A-Za-z0-9-_" }), expected);
    assert.deepEqual(resolve("From Base64", { alphabet: "A-Za-z0-9-_", removeNonAlphabetChars: "true" }), expected);
    assert.deepEqual(resolve("From Base64", ["A-Za-z0-9-_"]), expected);
    assert.deepEqual(resolve("From Base64", '{"Alphabet":"A-Za-z0-9-_"}'), expected);
    assert.equal(resolve("AES Decrypt", { Input: { option: "Raw", string: "" } })[4], "Raw");
  });

  test("a suggestion's label works like its value", () => {
    assert.deepEqual(resolve("From Base64", { Alphabet: "URL safe (RFC 4648 §5): A-Za-z0-9-_" })[0], "A-Za-z0-9-_");
    assert.deepEqual(resolve("Split", { "Split delimiter": "Semi-colon", "Join delimiter": "\\n" }), [";", "\n"]);
  });

  test("an unknown name or value is an error that lists what is accepted", () => {
    const fails = (name: string, args: unknown, message: RegExp) => assert.throws(
      () => resolve(name, args),
      (error) => error instanceof ChefInputError && message.test(error.message),
    );
    fails("To Base64", { alphabet_name: "x" }, /no argument "alphabet_name"\. Its arguments are: Alphabet\./);
    fails("AES Decrypt", { Mode: "XYZ" }, /Mode must be one of "CBC", "CFB"/);
    fails("ROT13", { Amount: "many" }, /Amount must be a number/);
    fails("ROT13", [true, true, false, 5, 1], /takes 4 arguments, not 5/);
    fails("Reverse", "backwards", /args must be an object/);
    fails("MD5", { Rounds: 1 }, /MD5 takes no arguments/);
  });

  test("a key that does not fit its encoding is an error, not a wrong answer", () => {
    assert.throws(() => resolve("AES Decrypt", { Key: "my secret" }), /Key is not valid Hex.*"UTF8"/);
    assert.throws(() => resolve("AES Decrypt", { Key: { option: "Base64", string: "a b!" } }), /Key is not valid Base64/);
    assert.deepEqual(resolve("AES Decrypt", { Key: { option: "utf8", string: "my secret" } })[0], { option: "UTF8", string: "my secret" });
    assert.deepEqual(resolve("AES Decrypt", { Key: "00:11 0x22" })[0], { option: "Hex", string: "00:11 0x22" });
    const Passphrase = { option: "Latin1", string: "my secret" };
    assert.deepEqual(resolve("Derive PBKDF2 key", { Passphrase: JSON.stringify(Passphrase) })[0], Passphrase);
    assert.deepEqual(resolve("Derive PBKDF2 key", { Passphrase: '{"pin":1}' })[0], { option: "UTF8", string: '{"pin":1}' });
    // A misspelt field would leave the key empty.
    for (const Key of [{ option: "UTF8", value: "secret" }, { option: "UTF8" }, { option: "UTF8", string: "a", encoding: "x" }]) {
      assert.throws(() => resolve("AES Decrypt", { Key }), /Key must be \{ "option": "Hex" \| .*"string": "\.\.\." \}/);
    }
  });

  test("a repeated name goes to the argument that is in use", () => {
    assert.deepEqual(resolve("SHA2", { Size: "256", Rounds: 32 }), ["256", 32, 160]);
    assert.deepEqual(resolve("SHA2", { Rounds: 80, Size: 512 }), ["512", 64, 80]);
    assert.deepEqual(resolve("SHA2", { Rounds_2: 80 }), ["512", 64, 80]);
  });

  test("a preset fills in its targets, unless they are given", () => {
    const [, format] = resolve("Parse DateTime", { "Built in formats": "American-style date and time" });
    assert.equal(format, "MM/DD/YYYY HH:mm:ss");
    const [, own] = resolve("Parse DateTime", { "Built in formats": "American-style date and time", "Input format string": "YYYY" });
    assert.equal(own, "YYYY");
  });

  test("escapes read the way the web app reads them", () => {
    assert.equal(unescapeText("a\\tb\\x41\\u00e9\\\\n\\d\\-"), "a\tbAé\\n\\d\\-");
  });

  test("defaults the Node API gets wrong now match the web app", { timeout: 180_000 }, async () => {
    await withSession(async ({ call }) => {
      const run = async (name: string, input: string, args?: unknown) => (await call("run_operation", { name, input, args })).output;
      assert.equal(await run("Split", "a,b"), "a\nb");
      assert.match(await run("Argon2", "argon2password"), /^\$argon2i\$.*c29tZXNhbHQ\$/);
      assert.equal(await run("Unicode Text Format", "plain"), "plain");
      assert.match(await run("To Table", "a,b\n1,2"), /\| a \| b \|\n\| 1 \| 2 \|/);
      assert.equal(await run("SHA2", "abc", { Size: 256 }), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    });
  });
});
