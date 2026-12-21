import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { bake, shutdownWorkers } from "../src/execute.ts";
import { cribPattern, magic, readReport } from "../src/magic.ts";
import type { RecipeStep } from "../src/protocol.ts";
import { specialist } from "../src/specialist.ts";
import { englishScore, isReadable } from "../src/text.ts";
import cases from "./decode-cases.json" with { type: "json" };

after(shutdownWorkers);

type Case = {
  label: string;
  text: keyof typeof cases.plaintexts;
  encode: (string | RecipeStep)[];
  prefix?: string[];
  crib?: string;
  /** Only specialist is expected to decode it. */
  tool?: string;
};

const steps = (list: (string | RecipeStep)[]) => list.map((step) => (typeof step === "string" ? { op: step } : step));

describe("decoding unknown data", { concurrency: 1 }, () => {
  for (const { label, text, encode, prefix, crib, tool } of cases.encoded as Case[]) {
    test(`${label} comes back in full, with a recipe that bakes`, { timeout: 60_000 }, async () => {
      const plain = cases.plaintexts[text];
      const input = (await bake(plain, steps(encode))).output;
      const decoders = {
        specialist: () => specialist(input, { crib, prefix: prefix && steps(prefix) }),
        ...(tool ? {} : { magic: () => magic(input, { crib }) }),
      };
      for (const [name, decode] of Object.entries(decoders)) {
        const result = await decode();
        assert.equal(result.decoded, true, `${name}: ${JSON.stringify(result)}`);
        assert.equal(result.output, plain, name);
        assert.equal((await bake(input, result.recipe!)).output, plain, name);
        assert.ok(JSON.stringify(result).length < 1_500 + plain.length, name);
      }
    });
  }

  for (const input of cases.notEncoded) {
    test(`${input} is not decoded into something else`, { timeout: 60_000 }, async () => {
      for (const result of [await magic(input), await specialist(input)]) {
        assert.equal(result.decoded, false, JSON.stringify(result));
        assert.equal(result.output, undefined);
        assert.ok(result.note);
      }
    });
  }

  test("magic returns all of a long text, not CyberChef's 100-character sample", { timeout: 60_000 }, async () => {
    const plain = "All of this has to come back. ".repeat(200);
    assert.equal((await magic(Buffer.from(plain).toString("base64"))).output, plain);
  });

  test("candidates are other readable results, not repeats of the answer", { timeout: 60_000 }, async () => {
    const result = await magic("NjggNjUgNmMgNmMgNmYgMjAgNzcgNmYgNzIgNmMgNjQ=");
    assert.equal(result.output, "hello world");
    assert.deepEqual(result.candidates?.map((candidate) => candidate.preview), ["68 65 6c 6c 6f 20 77 6f 72 6c 64"]);
  });

  test("binary data is named by its file type", { timeout: 60_000 }, async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const result = await magic(png);
    assert.equal(result.decoded, true);
    assert.match(result.fileType ?? "", /image\/png/);
    assert.deepEqual(result.recipe?.map((step) => step.op), ["From Base64"]);
    assert.equal(result.output, png);
    assert.match((await magic(png, { inputEncoding: "base64" })).inputFileType ?? "", /image\/png/);
  });

  test("a crib works whatever its case, and with characters JSON or a regular expression escapes", { timeout: 60_000 }, async () => {
    const samples = [
      ["the FLAG is here today", "flag"],
      ['{"user":"admin"}', '"user":"admin"'],
      ["one line\ntwo lines of text", "line\ntwo"],
      ["call f(x) for the answer", "f(x"],
    ];
    for (const [plain, crib] of samples) {
      for (const decode of [magic, specialist]) {
        const result = await decode(Buffer.from(plain!).toString("base64"), { crib });
        assert.equal(result.matchedCrib, true, `${decode.name} ${crib}`);
        assert.equal(result.output, plain);
      }
    }
  });

  test("a crib that is nowhere gives no answer, only candidates", { timeout: 60_000 }, async () => {
    const result = await specialist(Buffer.from("hello world").toString("base64"), { crib: "flag{" });
    assert.equal(result.decoded, false);
    assert.equal(result.matchedCrib, false);
    assert.equal(result.output, undefined);
  });

  test("a report keeps one entry per recipe and drops steps that only draw", () => {
    const entry = (recipe: RecipeStep[]) => ({ recipe, data: "x", isUTF8: true, languageScores: [{ lang: "en", probability: 0 }] });
    const findings = readReport(JSON.stringify([
      entry([{ op: "From Base64", args: [] }, { op: "Render Image", args: ["Raw"] }]),
      entry([{ op: "From Base64", args: [] }]),
      entry([{ op: "Defang IP Addresses", args: [] }]),
    ]));
    assert.deepEqual(findings, [{ recipe: [{ op: "From Base64" }], start: "x", isText: true }]);
    assert.deepEqual(readReport("not json"), []);
  });

  test("a crib that is not a valid regular expression is taken literally", () => {
    assert.equal(cribPattern("flag\\{.*\\}"), "flag\\{.*\\}");
    assert.equal(cribPattern("flag(1)+("), "flag\\(1\\)\\+\\(");
    assert.equal(cribPattern("  "), "");
  });

  test("text checks tell prose from noise", () => {
    assert.ok(isReadable("Grüße, 世界!\n"));
    assert.ok(!isReadable("a\u0000b\u0001c\u0002"));
    assert.ok(!isReadable(""));
    assert.ok(englishScore("The meeting is moved to Thursday.") > englishScore("Gur zrrgvat vf zbirq gb Guhefqnl.") + 0.3);
  });
});
