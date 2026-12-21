import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { ChefCancelledError, ChefInputError, ChefTimeoutError, ChefWorkerError } from "../src/errors.ts";
import { shutdownWorkers } from "../src/execute.ts";
import type { EncodedOutput, InputEncoding, RecipeStep } from "../src/protocol.ts";
import { findCrib, ladder, order, runLadder, xorKeysFor, type LadderRunners } from "../src/specialist.ts";

after(shutdownWorkers);

const PROSE = "the meeting is moved to thursday";

function text(output: string, encoding: EncodedOutput["encoding"] = "utf8"): EncodedOutput {
  return { output, encoding, type: "string" };
}

/** What CyberChef's Magic returns: one entry per recipe it tried. */
function report(...entries: { recipe?: RecipeStep[]; data: string; isUTF8?: boolean }[]): EncodedOutput {
  return text(JSON.stringify(entries.map((entry) => ({ recipe: [], isUTF8: true, languageScores: [], ...entry }))));
}

function runners(overrides: Partial<LadderRunners> = {}): LadderRunners {
  return {
    bake: async (_input, recipe) => text(`baked by ${recipe.map((step) => step.op).join(" then ")}`),
    magic: async (input) => report({ data: input }),
    ...overrides,
  };
}

const ops = (recipe: RecipeStep[] | undefined) => recipe?.map((step) => step.op);

describe("specialist ladder", { concurrency: 1 }, () => {
  test("the ladder is Magic, each decoder, then the brute-force operations", () => {
    assert.equal(ladder([]).length, 12);
    assert.equal(ladder([])[0], undefined);
    assert.deepEqual(ladder([]).slice(-2), ["XOR Brute Force", "ROT13 Brute Force"]);
    const after = ladder([{ op: "From Base64" }]);
    assert.equal(after.length, 11);
    assert.equal(after.includes("From Base64"), false);
  });

  test("a crib match stops before later attempts", async () => {
    let calls = 0;
    const result = await runLadder({ input: "blob", inputEncoding: "utf8", crib: "flag{" }, runners({
      bake: async () => text("flag{hi} and the rest of it"),
      magic: async () => {
        calls += 1;
        return report({ recipe: [{ op: "From Hex", args: ["Auto"] }], data: "flag{hi}" });
      },
    }));
    assert.equal(calls, 1);
    assert.equal(result.decoded, true);
    assert.equal(result.matchedCrib, true);
    assert.equal(result.output, "flag{hi} and the rest of it");
    assert.deepEqual(result.recipe, [{ op: "From Hex", args: ["Auto"] }]);
  });

  test("the recipe starts from the caller's input, prefix included", async () => {
    const baked: [string, string[] | undefined, InputEncoding][] = [];
    const result = await runLadder({ input: "blob", inputEncoding: "hex", prefix: [{ op: "From Base64" }], maxAttempts: 1 }, runners({
      bake: async (input, recipe, encoding) => {
        baked.push([input, ops(recipe), encoding]);
        return recipe.length === 1 ? text("AAAA", "base64") : text(PROSE);
      },
      magic: async (input, encoding) => {
        assert.deepEqual([input, encoding], ["AAAA", "base64"]);
        return report({ recipe: [{ op: "Gunzip", args: [] }], data: PROSE });
      },
    }));
    assert.deepEqual(baked, [["blob", ["From Base64"], "hex"], ["blob", ["From Base64", "Gunzip"], "hex"]]);
    assert.deepEqual(ops(result.recipe), ["From Base64", "Gunzip"]);
  });

  test("a step that changes nothing, or repeats an earlier result, is not a candidate", async () => {
    let magics = 0;
    const result = await runLadder({ input: "some plain input text", inputEncoding: "utf8" }, runners({
      bake: async (input, recipe) => (recipe[0]?.op === "From Base32" || recipe[0]?.op === "From Hex" ? text("twice the same") : text(input)),
      magic: async (input) => {
        magics += 1;
        return report({ data: input });
      },
    }));
    assert.equal(magics, 2);
    assert.deepEqual(ops(result.recipe), ["From Base32"]);
  });

  test("binary whose Base64 equals the input still counts as a change", async () => {
    const seen: string[] = [];
    await runLadder({ input: "q80=", inputEncoding: "utf8", maxAttempts: 2 }, runners({
      bake: async () => text("q80=", "base64"),
      magic: async (input, encoding) => {
        seen.push(encoding);
        return report({ data: input });
      },
    }));
    assert.deepEqual(seen, ["utf8", "base64"]);
  });

  test("a failed or timed-out attempt is reported and the next one still runs", async () => {
    const result = await runLadder({ input: "blob", inputEncoding: "utf8", crib: "ok" }, runners({
      bake: async (_input, recipe) => {
        if (recipe[0]?.op === "From Base64") throw new Error("bad decoder");
        return text("ok then");
      },
      magic: async (input) => {
        if (input === "blob") throw new ChefTimeoutError(1);
        return report({ data: input });
      },
    }));
    assert.equal(result.output, "ok then");
    assert.deepEqual(result.failures, [
      "Magic: CyberChef worker timed out after 1ms and was terminated.",
      "From Base64: bad decoder",
    ]);
  });

  test("a failed prefix, a broken worker and a cancelled call all fail the call", async () => {
    const fail = (error: Error) => async () => {
      throw error;
    };
    await assert.rejects(
      runLadder({ input: "blob", inputEncoding: "utf8", prefix: [{ op: "From Base64" }] }, runners({ bake: fail(new Error("bad prefix")) })),
      /bad prefix/,
    );
    const broken = fail(new ChefWorkerError("CyberChef worker did not finish loading."));
    await assert.rejects(runLadder({ input: "blob", inputEncoding: "utf8" }, { bake: broken, magic: broken }), ChefWorkerError);
    let calls = 0;
    await assert.rejects(runLadder({ input: "blob", inputEncoding: "utf8" }, runners({
      magic: async () => {
        calls += 1;
        throw new ChefCancelledError();
      },
    })), ChefCancelledError);
    assert.equal(calls, 1);
  });

  test("an unknown prefix operation fails before any attempt", async () => {
    await assert.rejects(
      runLadder({ input: "blob", inputEncoding: "utf8", prefix: [{ op: "Not A Real Operation" }] }, runners()),
      ChefInputError,
    );
  });

  test("the clock budget keeps what was found and counts what was not tried", async () => {
    let clock = 0;
    const result = await runLadder({ input: "blob", inputEncoding: "utf8", timeoutMs: 10, now: () => clock, maxAttempts: 4 }, runners({
      bake: async () => text(PROSE),
      magic: async () => {
        clock = 100;
        return report({ recipe: [{ op: "From Hex" }], data: PROSE });
      },
    }));
    assert.equal(result.output, PROSE);
    assert.equal(result.truncated, true);
    assert.equal(result.remainingAttempts, 3);
  });

  test("progress names each attempt", async () => {
    const seen: string[] = [];
    await runLadder({
      input: "blob", inputEncoding: "utf8", maxAttempts: 3, onProgress: (done, total, message) => seen.push(`${done}/${total} ${message}`),
    }, runners());
    assert.deepEqual(seen, ["0/3 Magic", "1/3 From Base64", "2/3 From Base32"]);
  });

  test("results are ordered crib, sensible, guess, rest", () => {
    const item = (start: string, kind: "crib" | "sensible" | "guess" | "rest", score: number, ...steps: string[]) => (
      { recipe: steps.map((op) => ({ op })), start, isText: true, kind, score }
    );
    const starts = (...items: ReturnType<typeof item>[]) => order(items).map((entry) => entry.start);
    assert.deepEqual(starts(
      item("d", "rest", 0), item("c", "guess", -3, "XOR"), item("b", "sensible", -3, "From Hex"), item("a", "crib", -9),
    ), ["a", "b", "c", "d"]);
    // A key for the raw input proves nothing against a real decoder. A key for what the decoder gave does.
    const noise = item("noise", "sensible", -4.5, "From Hex");
    assert.deepEqual(starts(noise, item("prose", "guess", -2.7, "XOR")), ["noise", "prose"]);
    assert.deepEqual(starts(noise, item("prose", "guess", -2.7, "From Hex", "XOR")), ["prose", "noise"]);
    assert.deepEqual(starts(item("noise", "sensible", -4.5, "From HTML Entity"), item("prose", "guess", -2.7, "ROT13")), ["prose", "noise"]);
    assert.deepEqual(starts(item("same", "sensible", -3), item("same", "guess", -3)), ["same"]);
  });

  test("a crib matches as text first, then as a regular expression, ignoring case", async () => {
    assert.equal(await findCrib(["nope", "FLAG{HI}"], "flag{hi}"), 1);
    assert.equal(await findCrib(["nope", "FLAG{HI}"], "flag\\{[a-z]+\\}"), 1);
    assert.equal(await findCrib(["nope"], "flag{"), -1);
    assert.equal(await findCrib(["flag{hi}"], "   "), -1);
  });

  test("XOR keys are found from a crib anywhere in the data, ignoring case", () => {
    const data = Buffer.from(`${"filler ".repeat(20_000)}the CAFÉ is shut`).map((byte) => byte ^ 0x5a);
    assert.ok(xorKeysFor("the caf", Buffer.from(data)).includes(0x5a));
    assert.ok(xorKeysFor("CAFÉ", Buffer.from(data)).includes(0x5a));
    assert.deepEqual(xorKeysFor("not in there", Buffer.from(data)), []);
  });

  test("a prefix that unpacks several files is an error", async () => {
    const two = [{ name: "a", output: "1", encoding: "utf8" as const }, { name: "b", output: "2", encoding: "utf8" as const }];
    await assert.rejects(
      () => runLadder({ input: "x", inputEncoding: "utf8", prefix: [{ op: "Unzip" }] }, runners({ bake: async () => ({ ...text(""), files: two }) })),
      (error) => error instanceof ChefInputError && /prefix gives 2 files/.test(error.message),
    );
  });

  test("a backtracking crib regex is capped and misses", async () => {
    const start = Date.now();
    assert.equal(await findCrib(["a".repeat(200)], "(a+)+b"), -1);
    assert.ok(Date.now() - start < 5_000);
  });
});
