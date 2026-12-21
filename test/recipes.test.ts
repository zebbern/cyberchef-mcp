import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { ChefInputError } from "../src/errors.ts";
import { shutdownWorkers } from "../src/execute.ts";
import { deleteRecipe, listRecipes, loadRecipe, saveRecipe } from "../src/recipes.ts";
import { withSession } from "./session.ts";

const recipe = [
  { op: "From Hex", args: ["Auto"] },
  { op: "From Base64", args: ["A-Za-z0-9+/=", true, false] },
];

before(() => {
  const dir = mkdtempSync(path.join(tmpdir(), "cyberchef-recipes-"));
  process.env.CYBERCHEF_RECIPE_PATH = path.join(dir, "recipes.json");
});

beforeEach(() => {
  rmSync(process.env.CYBERCHEF_RECIPE_PATH ?? "", { force: true });
});

after(shutdownWorkers);

describe("recipe store", { concurrency: 1 }, () => {
  test("save then load returns the same steps", () => {
    const saved = saveRecipe("hex then base64", recipe);
    assert.equal(saved.name, "hex then base64");
    assert.equal(saved.steps, 2);
    const loaded = loadRecipe("HEX THEN BASE64");
    assert.equal(loaded.name, "hex then base64");
    assert.deepEqual(loaded.recipe, recipe);
  });

  test("saving the same name replaces the stored steps", () => {
    saveRecipe("hex then base64", recipe);
    saveRecipe("hex then base64", [{ op: "To Hex" }]);
    assert.deepEqual(loadRecipe("hex then base64").recipe, [{ op: "To Hex" }]);
  });

  test("list and delete round-trip", () => {
    saveRecipe("hex then base64", recipe);
    assert.deepEqual(listRecipes(), [{ name: "hex then base64", steps: 2 }]);
    assert.deepEqual(deleteRecipe("hex then base64"), { name: "hex then base64" });
    assert.deepEqual(listRecipes(), []);
    assert.throws(() => loadRecipe("hex then base64"), ChefInputError);
  });

  test("a recipe step needs an operation name", () => {
    assert.throws(() => saveRecipe("empty", []), ChefInputError);
    assert.throws(() => saveRecipe("bad", [{ op: "  " }]), ChefInputError);
  });
});

describe("recipe tools", { concurrency: 1 }, () => {
  test("a saved recipe loads, and bakes by name", { timeout: 180_000 }, async () => {
    await withSession(async ({ call, callError }) => {
      assert.equal((await call("save_recipe", { name: "sample", recipe })).name, "sample");
      assert.deepEqual((await call("load_recipe", { name: "Sample" })).recipe, recipe);
      assert.equal((await call("bake", { input: "64 47 56 7a 64 41 3d 3d", recipe: "sample" })).output, "test");
      assert.match(await callError("load_recipe", { name: "other" }), /Saved recipes: sample/);
    });
  });

  test("a recipe with a mistake is refused when it is saved", async () => {
    await withSession(async ({ call, callError }) => {
      assert.match(await callError("save_recipe", { name: "x", recipe: [{ op: "Frm Base64" }] }), /Unknown operation/);
      assert.match(await callError("save_recipe", { name: "x", recipe: [{ op: "To Base64", args: { Alphabt: "x" } }] }), /no argument "Alphabt"/);
      assert.deepEqual((await call("list_recipes")).recipes, []);
    });
  });
});
