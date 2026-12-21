import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describeArgs, inputFormatIndex, resolveArgs, returnsBytes, type ArgDescription, type ChefArg } from "./arguments.ts";
import { ChefInputError } from "./errors.ts";
import type { RecipeStep, ResolvedStep } from "./protocol.ts";
import { buildIndex, rank } from "./search.ts";
import { networkAllowed } from "./settings.ts";
import { plainText } from "./text.ts";

const NODE_API_EXCLUSION = "CyberChef cannot run it outside the web app.";
const NETWORK_DISABLED = "It uses the network, which CYBERCHEF_ALLOW_NETWORK turns off.";

/** The only operations that open a connection. The rest of Networking parses text. */
const NETWORK_OPERATIONS = new Set(["HTTP request", "DNS over HTTPS"]);

const FLOW_CONTROL = "It controls the web app's recipe, and here each step runs on its own.";

/** Not on CyberChef's exclusion list, but they cannot run here either. */
const UNAVAILABLE: Record<string, string> = {
  "Optical Character Recognition": NODE_API_EXCLUSION,
  Magic: "Use the magic tool. It returns the decoded data and the recipe.",
  Register: `${FLOW_CONTROL} Put the value into the later step's arguments yourself.`,
  Subsection: `${FLOW_CONTROL} Extract the part first, for example with Regular expression, and run the rest on that.`,
  Return: `${FLOW_CONTROL} Leave out the steps after it.`,
};

/** Class-name list shipped with CyberChef. Used only if that file cannot be read. */
const FALLBACK_EXCLUSIONS = [
  "Fork",
  "Merge",
  "Jump",
  "ConditionalJump",
  "Label",
  "Comment",
  "JavaScriptBeautify",
  "JavaScriptMinify",
  "JavaScriptParser",
  "SyntaxHighlighter",
];

export type Operation = {
  name: string;
  category: string;
  description: string;
  inputType: string;
  outputType: string;
  args: ChefArg[];
};

type Availability = { available: boolean; unavailableReason?: string };

export type OperationHit = {
  name: string;
  category: string;
  description: string;
  args?: string[];
  available?: false;
  unavailableReason?: string;
};

export type CategorySummary = {
  name: string;
  operationCount: number;
};

type Category = {
  name: string;
  operations: Operation[];
};

type Catalog = {
  categories: Category[];
  /** One entry per operation, although CyberChef lists some in several categories. */
  operations: Operation[];
  excluded: Set<string>;
  toolNames: Map<string, string>;
  index: ReturnType<typeof buildIndex>;
};

type OperationConfig = Record<string, {
  description?: string;
  inputType?: string;
  outputType?: string;
  args?: ChefArg[];
}>;

let catalog: Catalog | null = null;

function sanitiseName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function cyberchefEntry(): string {
  try {
    return createRequire(import.meta.url).resolve("cyberchef");
  } catch (error) {
    // pnpm, bun and --ignore-scripts skip the script that downloads it.
    const packageRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
    throw new Error(`CyberChef is not installed, because this package's install script did not run. Run: npm run postinstall --prefix "${packageRoot}"`, { cause: error });
  }
}

function cyberchefRoot(): string {
  const entry = cyberchefEntry();
  let dir = path.dirname(entry);
  while (true) {
    const pkgPath = path.join(dir, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string };
      if (pkg.name === "cyberchef") return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`Could not locate the installed cyberchef package from ${entry}`);
    }
    dir = parent;
  }
}

function configPath(file: string): string {
  return path.join(cyberchefRoot(), "src", "core", "config", file);
}

export function categoriesFilePath(): string {
  return configPath("Categories.json");
}

function readJson(filePath: string): unknown {
  if (!existsSync(filePath)) throw new Error(`CyberChef file not found: ${filePath}`);
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`CyberChef file could not be parsed: ${filePath} (${message})`);
  }
}

function operationName(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return undefined;
  const record = entry as { name?: unknown; op?: unknown };
  if (typeof record.name === "string") return record.name;
  if (typeof record.op === "string") return record.op;
  return undefined;
}

export function readCategories(filePath: string): { name: string; operations: string[] }[] {
  const raw = readJson(filePath);
  const parsed: { name: string; operations: string[] }[] = [];
  const push = (name: string, ops: unknown) => {
    const operations = Array.isArray(ops)
      ? ops.map(operationName).filter((name): name is string => Boolean(name))
      : [];
    parsed.push({ name, operations });
  };

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const category = item as { name?: unknown; ops?: unknown };
      if (typeof category.name === "string") push(category.name, category.ops);
    }
  } else if (raw && typeof raw === "object") {
    for (const [name, ops] of Object.entries(raw as Record<string, unknown>)) push(name, ops);
  }

  if (parsed.length === 0) {
    throw new Error(`CyberChef categories file did not contain any categories: ${filePath}`);
  }
  return parsed;
}

function loadExclusions(): Set<string> {
  const filePath = path.join(cyberchefRoot(), "src", "node", "config", "excludedOperations.mjs");
  let names = FALLBACK_EXCLUSIONS;
  if (existsSync(filePath)) {
    const source = readFileSync(filePath, "utf8");
    const found = [...source.matchAll(/"([^"]+)"/g)].map((match) => match[1]).filter((name): name is string => Boolean(name));
    if (found.length > 0) names = found;
  }
  return new Set(names.map(sanitiseName));
}

function slug(name: string): string {
  const cleaned = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `cc_${cleaned || "operation"}`;
}

export function loadCatalog(): Catalog {
  if (catalog) return catalog;
  const config = readJson(configPath("OperationConfig.json")) as OperationConfig;
  const byName = new Map<string, Operation>();
  const categories = readCategories(categoriesFilePath()).map((category) => ({
    name: category.name,
    operations: category.operations.map((name) => {
      const known = byName.get(name);
      if (known) return known;
      const record = config[name];
      const operation: Operation = {
        name,
        category: category.name,
        description: record?.description ?? "",
        inputType: record?.inputType ?? "",
        outputType: record?.outputType ?? "",
        args: record?.args ?? [],
      };
      byName.set(name, operation);
      return operation;
    }),
  }));
  const operations = [...byName.values()];
  const toolNames = new Map<string, string>();
  const used = new Set<string>();
  for (const operation of operations) {
    const base = slug(operation.name);
    let toolName = base;
    for (let suffix = 2; used.has(toolName); suffix += 1) toolName = `${base}_${suffix}`;
    used.add(toolName);
    toolNames.set(operation.name, toolName);
  }
  catalog = { categories, operations, excluded: loadExclusions(), toolNames, index: buildIndex(operations) };
  return catalog;
}

export function toolNameFor(name: string): string {
  return loadCatalog().toolNames.get(requireOperation(name).name)!;
}

export function availabilityFor(operation: Operation): Availability {
  const unavailableReason = UNAVAILABLE[operation.name];
  if (unavailableReason) return { available: false, unavailableReason };
  if (loadCatalog().excluded.has(sanitiseName(operation.name))) {
    return { available: false, unavailableReason: NODE_API_EXCLUSION };
  }
  if (NETWORK_OPERATIONS.has(operation.name) && !networkAllowed()) {
    return { available: false, unavailableReason: NETWORK_DISABLED };
  }
  return { available: true };
}

export function usesNetwork(operation: Operation): boolean {
  return NETWORK_OPERATIONS.has(operation.name);
}

export function listCategories(name?: string): CategorySummary[] {
  const { categories } = loadCatalog();
  const chosen = name?.trim() ? [requireCategory(name)] : categories;
  return chosen.map((category) => ({ name: category.name, operationCount: category.operations.length }));
}

export function requireCategory(name: string): Category {
  const { categories } = loadCatalog();
  const category = categories.find((candidate) => candidate.name.toLowerCase() === name.trim().toLowerCase())
    ?? categories.find((candidate) => sanitiseName(candidate.name) === sanitiseName(name));
  if (!category) {
    throw new ChefInputError(`Unknown category "${name}". Categories: ${categories.map((entry) => entry.name).join(", ")}.`);
  }
  return category;
}

function findOperation(name: string): Operation | undefined {
  const { operations } = loadCatalog();
  const needle = name.trim().toLowerCase();
  const sanitised = sanitiseName(name);
  return operations.find((operation) => operation.name.toLowerCase() === needle)
    ?? operations.find((operation) => sanitised !== "" && sanitiseName(operation.name) === sanitised);
}

export function requireOperation(name: string): Operation {
  const operation = findOperation(name);
  if (operation) return operation;
  const similar = rank(loadCatalog().index, name).slice(0, 5);
  throw new ChefInputError(similar.length > 0
    ? `Unknown operation "${name}". Did you mean: ${similar.join(", ")}?`
    : `Unknown operation "${name}". Use search_operations to find a name.`);
}

function requireRunnable(name: string): Operation {
  const operation = requireOperation(name);
  const { available, unavailableReason } = availabilityFor(operation);
  if (!available) throw new ChefInputError(`${operation.name} is not available. ${unavailableReason}`);
  return operation;
}

/** Check every step up front, so a typo in step 5 does not cost the first four. */
export function resolveRecipe(recipe: RecipeStep[]): ResolvedStep[] {
  return recipe.map((step) => {
    const operation = requireRunnable(step.op);
    const args = resolveArgs(operation.name, operation.args, step.args);
    const inputFormatAt = inputFormatIndex(operation.args);
    return {
      op: operation.name,
      args,
      ...(inputFormatAt >= 0 ? { inputFormatAt } : {}),
      ...(returnsBytes(operation.args, args) ? { returnsBytes: true } : {}),
      ...(operation.name === "Render Markdown" || args.includes("HTML") ? { returnsHtml: true } : {}),
    };
  });
}

/** Search hits, best first. Hits name their arguments, so a call often needs no describe_operation. */
export function searchOperations(query: string, options: { category?: string; limit?: number } = {}): {
  total: number;
  operations: OperationHit[];
} {
  const allowed = options.category?.trim()
    ? new Set(requireCategory(options.category).operations.map((operation) => operation.name))
    : undefined;
  const found = rank(loadCatalog().index, query, allowed).map((name) => requireOperation(name));
  return {
    total: found.length,
    operations: found.slice(0, options.limit ?? 10).map((operation) => {
      const args = describeArgs(operation.args).map((arg) => arg.name);
      const { available, unavailableReason } = availabilityFor(operation);
      return {
        name: operation.name,
        category: operation.category,
        description: plainText(operation.description, 160),
        ...(args.length > 0 ? { args: args.slice(0, 12) } : {}),
        ...(available ? {} : { available, unavailableReason }),
      };
    }),
  };
}

/** Every operation name, grouped by category, for browsing without a query. */
export function operationNames(category?: string): Record<string, string[]> {
  const { categories } = loadCatalog();
  const chosen = category?.trim() ? [requireCategory(category)] : categories;
  return Object.fromEntries(chosen
    .filter((entry) => entry.operations.length > 0)
    .map((entry) => [entry.name, entry.operations.map((operation) => operation.name)]));
}

export type OperationDescription = {
  name: string;
  category: string;
  description: string;
  inputType: string;
  outputType: string;
  args: ArgDescription[];
  available?: false;
  unavailableReason?: string;
};

export function describeOperation(name: string): OperationDescription {
  // "AES" is not an operation, but AES Decrypt is a better answer than an error.
  const partial = () => rank(loadCatalog().index, name)
    .find((candidate) => candidate.toLowerCase().includes(name.trim().toLowerCase()));
  const operation = findOperation(name) ?? requireOperation(partial() ?? name);
  const { available, unavailableReason } = availabilityFor(operation);
  return {
    name: operation.name,
    category: operation.category,
    description: plainText(operation.description, 1_500),
    inputType: operation.inputType,
    outputType: operation.outputType,
    args: describeArgs(operation.args),
    ...(available ? {} : { available, unavailableReason }),
  };
}
