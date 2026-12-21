import { z, type ZodRawShape, type ZodTypeAny } from "zod";

export type ChefArg = {
  name?: string;
  type?: string;
  value?: unknown;
  defaultIndex?: number;
  toggleValues?: unknown;
  hint?: string;
};

function defaultText(value: unknown): string {
  if (value === undefined) return "undefined";
  try {
    const text = JSON.stringify(value);
    return text ?? "undefined";
  } catch {
    return String(value);
  }
}

function choiceList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const choices: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      if (/^\[.*\]$/.test(item)) continue;
      choices.push(item);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const record = item as { name?: unknown; value?: unknown };
    if (typeof record.name === "string") choices.push(record.name);
    else if (typeof record.value === "string") choices.push(record.value);
  }
  return [...new Set(choices)];
}

type EditableChoice = { label: string; value: string };

/**
 * An editable option runs on its value. The name is only the label the web app
 * shows, so passing it breaks the operation. The web app also unescapes \n and
 * \r before the operation runs, and the Node API does not.
 */
function editableChoices(value: unknown): EditableChoice[] {
  if (!Array.isArray(value)) return [];
  const choices: EditableChoice[] = [];
  for (const item of value) {
    const record = typeof item === "string" ? { name: item, value: item } : item as { name?: unknown; value?: unknown } | null;
    if (typeof record?.value !== "string") continue;
    const actual = record.value.replace(/\\r/g, "\r").replace(/\\n/g, "\n");
    choices.push({ label: typeof record.name === "string" ? record.name : record.value, value: actual });
  }
  return choices;
}

function defaultChoice(arg: ChefArg): string | undefined {
  const choices = choiceList(arg.value);
  if (choices.length === 0) return undefined;
  const index = typeof arg.defaultIndex === "number" ? arg.defaultIndex : 0;
  return choices[index] ?? choices[0];
}

function hint(arg: ChefArg): string {
  return arg.hint?.trim() || arg.name || "Argument";
}

function unknownField(arg: ChefArg): ZodTypeAny {
  const scalar = typeof arg.value === "string" || typeof arg.value === "number" || typeof arg.value === "boolean"
    ? arg.value
    : defaultChoice(arg);
  const shown = scalar !== undefined ? JSON.stringify(scalar) : defaultText(arg.value);
  const description = `CyberChef type: ${arg.type ?? "unknown"}. Default: ${shown}`;
  if (typeof scalar === "string") return z.string().default(scalar).describe(description);
  return z.string().describe(description);
}

/** Map one CyberChef argument onto a JSON-schema field. Unknown types stay as strings. */
export function chefArgToZod(arg: ChefArg): ZodTypeAny {
  const type = arg.type ?? "unknown";
  try {
    switch (type) {
      case "string":
      case "binaryString": {
        const value = typeof arg.value === "string" ? arg.value : "";
        return z.string().default(value).describe(hint(arg));
      }
      case "number": {
        const schema = z.number().describe(hint(arg));
        // Generate Lorem Ipsum stores its default as the string "3".
        const preset = typeof arg.value === "string" ? Number.parseFloat(arg.value) : arg.value;
        return typeof preset === "number" && Number.isFinite(preset) ? schema.default(preset) : schema;
      }
      case "boolean":
        return z.boolean().default(Boolean(arg.value)).describe(hint(arg));
      case "option": {
        const choices = choiceList(arg.value);
        if (choices.length === 0) return unknownField({ ...arg, type: "option" });
        const selected = defaultChoice(arg);
        const schema = z.enum(choices as [string, ...string[]]).describe(hint(arg));
        return selected !== undefined ? schema.default(selected) : schema;
      }
      case "editableOption":
      case "editableOptionShort": {
        const suggestions = editableChoices(arg.value);
        const preset = suggestions[arg.defaultIndex ?? 0] ?? suggestions[0];
        const selected = preset?.value ?? (typeof arg.value === "string" ? arg.value : "");
        const shown = suggestions.map(({ label, value }) => (
          label === value ? JSON.stringify(value) : `${JSON.stringify(value)} (${label})`
        ));
        const listed = shown.length > 0 ? ` Suggestions: ${shown.join(", ")}.` : "";
        return z.string().default(selected).describe(`${hint(arg)}.${listed} Default: ${JSON.stringify(selected)}`);
      }
      case "toggleString": {
        const toggles = choiceList(arg.toggleValues);
        const stringDefault = typeof arg.value === "string" ? arg.value : "";
        const optionDefault = toggles[0] ?? "";
        const optionSchema = toggles.length > 0
          ? z.enum(toggles as [string, ...string[]]).default(optionDefault)
          : z.string().default(optionDefault);
        return z.object({
          option: optionSchema.describe("Selected toggle"),
          string: z.string().default(stringDefault),
        }).default({ option: optionDefault, string: stringDefault }).describe(hint(arg));
      }
      default:
        return unknownField(arg);
    }
  } catch {
    return unknownField(arg);
  }
}

export function operationInputShape(args: unknown): ZodRawShape {
  const shape: ZodRawShape = {
    input: z.string().optional().describe("Data for this operation. Omit when inputPath is set."),
    inputEncoding: z.enum(["utf8", "base64", "hex"]).default("utf8").describe(
      "How to decode input. utf8 is the default. Ignored when inputPath is set.",
    ),
    inputPath: z.string().optional().describe("File or folder to open as input. A folder runs this operation on each file, including nested files."),
    outputPath: z.string().optional().describe("File or folder where the raw output is written."),
  };
  const used = new Set(Object.keys(shape));
  if (!Array.isArray(args)) return shape;
  for (const entry of args) {
    if (!entry || typeof entry !== "object") continue;
    const arg = entry as ChefArg;
    if (typeof arg.name !== "string" || arg.name.length === 0) continue;
    // A label is a heading in the web app's form, not an argument.
    if (arg.type === "label") continue;
    let key = arg.name;
    let suffix = 2;
    while (used.has(key)) {
      key = `${arg.name}_${suffix}`;
      suffix += 1;
    }
    used.add(key);
    shape[key] = chefArgToZod(arg);
  }
  return shape;
}
