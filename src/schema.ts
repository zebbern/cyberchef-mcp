import { z, type ZodRawShape, type ZodTypeAny } from "zod";
import { describeArgs, parseJsonText, type ArgDescription, type ChefArg } from "./arguments.ts";

export const inputFields = {
  input: z.string().optional().describe("Data as text. Give this or inputPath."),
  inputEncoding: z.enum(["utf8", "base64", "hex"]).default("utf8").describe("How input is written. base64 and hex pass binary data."),
  inputPath: z.string().optional().describe("A file, or a folder to process every file in it."),
  outputPath: z.string().optional().describe("Save the raw bytes here and return only a preview. A folder when inputPath is one, or when the result is several files."),
  overwrite: z.boolean().default(false).describe("Let outputPath replace existing files."),
};

// z.unknown rather than z.any: OpenAI rejects an array schema without items, and any leaves it out.
export const operationArgs = z.preprocess(parseJsonText, z.union([z.record(z.unknown()), z.array(z.unknown())])).optional().describe(
  'By name, such as {"Alphabet": "A-Za-z0-9-_"}, or a positional list. Defaults fill the rest.',
);

/** Accepts "To Hex" for { op: "To Hex" }, and drops the marks the web app leaves on a step. */
function toStep(value: unknown): unknown {
  if (typeof value === "string") return { op: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { disabled: _, breakpoint: __, ...rest } = value as Record<string, unknown>;
  return rest;
}

/** The web app keeps switched-off steps in a recipe, and skips them when it runs. */
function enabledSteps(value: unknown): unknown {
  const steps = parseJsonText(value);
  if (!Array.isArray(steps)) return steps;
  return steps.filter((item) => (item as { disabled?: unknown } | null)?.disabled !== true);
}

const step = z.preprocess(toStep, z.object({ op: z.string(), args: operationArgs }).strict());

export const recipeSteps = z.preprocess(enabledSteps, z.array(step));

function notes(arg: ArgDescription): string {
  const parts = [arg.hint?.trim() || arg.name];
  for (const [selector, choices] of Object.entries(arg.usedWhen ?? {})) {
    parts.push(`Used when ${selector} is ${choices.join(" or ")}`);
  }
  if (arg.sets && arg.sets.length > 0) parts.push(`Fills in ${arg.sets.join(", ")}`);
  if (arg.suggestions && arg.suggestions.length > 0) {
    parts.push(`Any text, or one of these: ${arg.suggestions.map((label) => JSON.stringify(label)).join(", ")}`);
  }
  return parts.join(". ");
}

function choiceField(choices: string[]): ZodTypeAny {
  return choices.length > 0 ? z.enum(choices as [string, ...string[]]) : z.string();
}

function fieldFor(arg: ArgDescription): ZodTypeAny {
  const describe = (field: ZodTypeAny) => field.default(arg.default).describe(notes(arg));
  switch (arg.type) {
    case "choice":
    case "preset":
      return describe(choiceField(arg.choices ?? []));
    case "encoded string":
      return describe(z.object({
        option: choiceField(arg.choices ?? []).describe("How string is written"),
        string: z.string(),
      }));
    case "number":
      return typeof arg.default === "number" && Number.isFinite(arg.default)
        ? describe(z.number())
        : z.number().optional().describe(notes(arg));
    case "boolean":
      return describe(z.boolean());
    default:
      return typeof arg.default === "number" ? describe(z.union([z.string(), z.number()])) : describe(z.string());
  }
}

/** Input fields for a mounted cc_ tool: the shared ones, then one per CyberChef argument. */
export function operationInputShape(specs: ChefArg[]): ZodRawShape {
  const shape: ZodRawShape = { ...inputFields };
  for (const arg of describeArgs(specs)) shape[arg.name] = fieldFor(arg);
  return shape;
}
