import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { describeOperation, listCategories, loadCatalog, operationNames, searchOperations } from "./catalog.ts";
import { bake, runOperation, shutdownWorkers } from "./execute.ts";
import { runAcrossInput } from "./files.ts";
import { magic } from "./magic.ts";
import { deleteRecipe, listRecipes, loadRecipe, saveRecipe } from "./recipes.ts";
import { createToolRegistry } from "./registry.ts";
import { inputFields, operationArgs, recipeSteps } from "./schema.ts";
import { specialist } from "./specialist.ts";
import { progressFor, respond, type ToolExtra } from "./tool.ts";

/**
 * How long work in progress may continue after the client closes stdin. Long enough for
 * requests piped in by a shell: loading CyberChef alone takes several seconds.
 */
const DISCONNECT_GRACE_MS = 30_000;

const { version: serverVersion } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const INSTRUCTIONS = `CyberChef does exact encoding, decoding, encryption, hashing, compression and parsing. Use it instead of working such data out by hand.
- Data in an unknown format: magic. If it finds nothing, or you know part of the plaintext, specialist.
- One known operation: run_operation. Several steps: one bake call with every step.
- Unsure of a name or argument: search_operations, then describe_operation. Errors also list what is accepted.
- Large or binary data: inputPath and outputPath keep it out of the conversation.
The recipe in a magic or specialist result works in bake and save_recipe as it is.`;

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const SESSION = { ...READ, readOnlyHint: false };
/** These can replace a file, when the caller sets overwrite. */
const FILES = { ...SESSION, destructiveHint: true };

const magicFields = {
  depth: z.number().int().min(0).default(3).describe("How many decode steps Magic may chain."),
  intensive: z.boolean().default(false).describe("Also try every one-byte XOR key, bit rotation and character encoding. Much slower."),
  languageSupport: z.boolean().default(false).describe("Check for every language, not only the common ones."),
  crib: z.string().default("").describe("Part of the plaintext, as text or a regular expression, such as flag{. Case is ignored. Only decodings that contain it count."),
};

const across = (extra: ToolExtra) => ({ signal: extra.signal, onProgress: progressFor(extra) });

export function createChefServer(): McpServer {
  loadCatalog();
  const server = new McpServer({ name: "cyberchef", version: serverVersion }, { instructions: INSTRUCTIONS });
  const registry = createToolRegistry(server);

  server.registerTool(
    "search_operations",
    {
      title: "Search operations",
      description: "Find CyberChef operations by what they do, best match first: \"base64 decode\", \"hex to text\", \"sha256\". Each hit lists its argument names. Without a query, returns every operation name by category.",
      inputSchema: z.object({
        query: z.string().optional().describe("What the operation should do, or part of its name."),
        category: z.string().optional().describe("Only this category."),
        limit: z.number().int().min(1).max(50).default(10).describe("How many hits to return."),
      }).strict(),
      annotations: READ,
    },
    ({ query, category, limit }) => respond(() => (
      query?.trim() ? searchOperations(query, { category, limit }) : { categories: operationNames(category) }
    )),
  );

  server.registerTool(
    "describe_operation",
    {
      title: "Describe operation",
      description: "What an operation does and its arguments, with defaults and accepted values. An argument of type \"encoded string\", such as a key, is { option, string }, where option says how string is written.",
      inputSchema: z.object({ name: z.string().describe("Operation name, such as AES Decrypt.") }).strict(),
      annotations: READ,
    },
    ({ name }) => respond(() => describeOperation(name)),
  );

  server.registerTool(
    "run_operation",
    {
      title: "Run operation",
      description: "Run one CyberChef operation. Returns { output, encoding, type }; encoding is base64 when the result is binary. An archive with several files gives files instead of output.",
      inputSchema: z.object({
        name: z.string().describe("Operation name, such as From Base64."),
        args: operationArgs,
        ...inputFields,
      }).strict(),
      annotations: { ...FILES, openWorldHint: true },
    },
    ({ name, args, ...spec }, extra) => respond(() => runAcrossInput(
      { ...spec, ...across(extra) },
      (data, encoding) => runOperation(name, data, encoding, args, { signal: extra.signal }),
    )),
  );

  server.registerTool(
    "bake",
    {
      title: "Bake recipe",
      description: "Run several CyberChef operations in order, each on the result of the one before. Takes recipes saved as JSON by the CyberChef web app. An error names the step that failed and what it was given.",
      inputSchema: z.object({
        recipe: z.union([recipeSteps, z.string()]).describe(
          'Steps in order, such as [{"op": "From Base64"}, {"op": "Gunzip"}], or the name of a saved recipe.',
        ),
        ...inputFields,
      }).strict(),
      annotations: { ...FILES, openWorldHint: true },
    },
    ({ recipe, ...spec }, extra) => respond(() => {
      const steps = typeof recipe === "string" ? loadRecipe(recipe).recipe : recipe;
      return runAcrossInput(
        { ...spec, ...across(extra) },
        (data, encoding) => bake(data, steps, encoding, { signal: extra.signal }),
      );
    }),
  );

  server.registerTool(
    "magic",
    {
      title: "Magic",
      description: "Detect how data is encoded and decode it, through several layers if needed. Returns decoded, the recipe that worked, the full output, and other candidates with a preview. Start here with unknown data.",
      inputSchema: z.object({ ...inputFields, ...magicFields }).strict(),
      annotations: FILES,
    },
    ({ depth, intensive, languageSupport, crib, ...spec }, extra) => respond(() => runAcrossInput(
      { ...spec, ...across(extra) },
      (data, inputEncoding) => magic(data, { inputEncoding, depth, intensive, languageSupport, crib, signal: extra.signal }),
    )),
  );

  server.registerTool(
    "specialist",
    {
      title: "Specialist",
      description: "Decode data that magic could not. Runs Magic, then forces each common decoder followed by Magic, then tries every one-byte XOR key and every ROT13 amount, also under hex and Base64. Returns the same fields as magic, plus failures. Slower than magic, and much more reliable with a crib.",
      inputSchema: z.object({
        ...inputFields,
        prefix: recipeSteps.optional().describe("Steps you already know come first. They run before every attempt."),
        ...magicFields,
        maxAttempts: z.number().int().min(1).optional().describe("Stop after this many attempts. The full ladder has 12."),
      }).strict(),
      annotations: FILES,
    },
    ({ prefix, depth, intensive, languageSupport, crib, maxAttempts, ...spec }, extra) => respond(() => runAcrossInput(
      { ...spec, ...across(extra) },
      (data, inputEncoding, onProgress) => specialist(data, {
        inputEncoding, prefix, depth, intensive, languageSupport, crib, maxAttempts, onProgress, signal: extra.signal,
      }),
    )),
  );

  server.registerTool(
    "list_categories",
    {
      title: "List categories",
      description: "CyberChef's categories and how many operations each has.",
      inputSchema: z.object({ name: z.string().optional().describe("Only this category.") }).strict(),
      annotations: READ,
    },
    ({ name }) => respond(() => ({ categories: listCategories(name) })),
  );

  server.registerTool(
    "save_recipe",
    {
      title: "Save recipe",
      description: "Store a recipe on disk under a name, for bake to run in any later session. Saving a name again replaces it.",
      inputSchema: z.object({
        name: z.string().describe("Name for the recipe. Case is ignored."),
        recipe: recipeSteps.describe("Steps in order, as bake takes them."),
      }).strict(),
      annotations: FILES,
    },
    ({ name, recipe }) => respond(() => saveRecipe(name, recipe)),
  );

  server.registerTool(
    "load_recipe",
    {
      title: "Load recipe",
      description: "Return the steps of a saved recipe, to read or change them. To only run it, give bake its name.",
      inputSchema: z.object({ name: z.string().describe("Saved recipe name.") }).strict(),
      annotations: READ,
    },
    ({ name }) => respond(() => loadRecipe(name)),
  );

  server.registerTool(
    "list_recipes",
    {
      title: "List recipes",
      description: "Saved recipe names and how many steps each has.",
      inputSchema: z.object({}).strict(),
      annotations: READ,
    },
    () => respond(() => ({ recipes: listRecipes() })),
  );

  server.registerTool(
    "delete_recipe",
    {
      title: "Delete recipe",
      description: "Remove a saved recipe from disk.",
      inputSchema: z.object({ name: z.string().describe("Saved recipe name.") }).strict(),
      annotations: FILES,
    },
    ({ name }) => respond(() => deleteRecipe(name)),
  );

  server.registerTool(
    "enable_operations",
    {
      title: "Enable operations",
      description: "Add named operations as tools of their own, called cc_<name>, for this session. run_operation already runs every operation, so this only helps with one you call many times.",
      inputSchema: z.object({ names: z.array(z.string()).min(1).describe("Operation names.") }).strict(),
      annotations: SESSION,
    },
    ({ names }) => respond(() => ({ mounted: registry.enableOperations(names) })),
  );

  server.registerTool(
    "disable_operations",
    {
      title: "Disable operations",
      description: "Remove tools that enable_operations added.",
      inputSchema: z.object({ names: z.array(z.string()).min(1).describe("Operation names.") }).strict(),
      annotations: SESSION,
    },
    ({ names }) => respond(() => ({ removed: registry.disableOperations(names) })),
  );

  server.registerTool(
    "enable_category",
    {
      title: "Enable category",
      description: "Add every operation in a category as a cc_ tool. Some categories have over 50, which fills the tool list. Prefer enable_operations.",
      inputSchema: z.object({ category: z.string().describe("Category name, such as Hashing.") }).strict(),
      annotations: SESSION,
    },
    ({ category }) => respond(() => ({ mounted: registry.enableCategory(category) })),
  );

  server.registerTool(
    "disable_category",
    {
      title: "Disable category",
      description: "Remove tools that enable_category added.",
      inputSchema: z.object({ category: z.string().describe("Category name.") }).strict(),
      annotations: SESSION,
    },
    ({ category }) => respond(() => ({ removed: registry.disableCategory(category) })),
  );

  return server;
}

export async function startStdioServer(graceMs = DISCONNECT_GRACE_MS): Promise<void> {
  const server = createChefServer();
  // The client is gone once stdin ends. The timer does not hold the process open, so
  // it only fires, and cancels what is running, when work outlasts the grace period.
  process.stdin.once("end", () => {
    setTimeout(() => {
      void server.close().then(shutdownWorkers);
    }, graceMs).unref();
  });
  await server.connect(new StdioServerTransport());
}
