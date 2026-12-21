import { ChefInputError } from "./errors.ts";

/** One argument as CyberChef's OperationConfig.json describes it. */
export type ChefArg = {
  name?: string;
  type?: string;
  value?: unknown;
  defaultIndex?: number;
  toggleValues?: unknown;
  target?: number | number[];
  hint?: string;
  min?: number;
  max?: number;
};

type Choice = { label: string; value: unknown; off?: number[] };

/** Letters and digits only, in any script: Colossus has both a Latin X and a Greek chi. */
function squash(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** The web app unescapes these before an operation runs. The Node API does not. */
export function unescapeText(value: string): string {
  return value.replace(
    /\\([abfnrtv'"]|[0-3][0-7]{2}|[0-7]{1,2}|x[\da-fA-F]{2}|u[\da-fA-F]{4}|u\{[\da-fA-F]{1,6}\}|\\)/g,
    (whole, code: string) => {
      const simple: Record<string, string> = {
        a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "'": "'", '"': '"', "\\": "\\",
      };
      if (simple[code] !== undefined) return simple[code];
      if (/^[0-7]/.test(code)) return String.fromCharCode(Number.parseInt(code, 8));
      const point = Number.parseInt(code.replace(/[xu{}]/g, ""), 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    },
  );
}

/** Choices without the [subheading] entries the web app shows in its menus. */
export function choicesOf(value: unknown): Choice[] {
  if (!Array.isArray(value)) return [];
  const choices: Choice[] = [];
  for (const item of value) {
    const record = (typeof item === "string" ? { name: item, value: item } : item) as
      { name?: unknown; value?: unknown; off?: number[] } | null;
    const label = record?.name ?? record?.value;
    if (typeof label !== "string" || /^\[[\s\S]*\]$/.test(label)) continue;
    if (choices.some((choice) => choice.label === label)) continue;
    choices.push({ label, value: record?.value ?? label, off: record?.off });
  }
  return choices;
}

function defaultChoice(spec: ChefArg): Choice | undefined {
  const choices = choicesOf(spec.value);
  return choices[spec.defaultIndex ?? 0] ?? choices[0];
}

/** The value CyberChef's web app starts with. */
function defaultFor(spec: ChefArg): unknown {
  switch (spec.type) {
    case "option":
    case "argSelector":
    case "populateOption":
    case "populateMultiOption":
      return defaultChoice(spec)?.label ?? "";
    case "editableOption":
    case "editableOptionShort": {
      const value = Array.isArray(spec.value) ? defaultChoice(spec)?.value : spec.value;
      return unescapeText(String(value ?? ""));
    }
    case "binaryString":
    case "binaryShortString":
      return unescapeText(String(spec.value ?? ""));
    case "toggleString":
      return {
        option: choicesOf(spec.toggleValues)[0]?.label ?? "",
        string: typeof spec.value === "string" ? spec.value : "",
      };
    case "number":
      // Generate Lorem Ipsum stores its default as the string "3".
      return typeof spec.value === "string" ? Number.parseFloat(spec.value) : spec.value;
    case "boolean":
      // Unicode Text Format stores its default as the string "false".
      return spec.value === true || spec.value === "true";
    default:
      return typeof spec.value === "string" || typeof spec.value === "number" ? spec.value : "";
  }
}

/** Argument names, with _2 added to a repeated one such as Rounds in SHA2. */
function argKeys(specs: ChefArg[], reserved: string[] = []): string[] {
  const used = new Set(reserved);
  return specs.map((spec) => {
    const name = spec.name ?? "";
    let key = name;
    for (let suffix = 2; used.has(key); suffix += 1) key = `${name}_${suffix}`;
    used.add(key);
    return key;
  });
}

function listed(labels: string[]): string {
  const shown = labels.slice(0, 40).map((label) => JSON.stringify(label)).join(", ");
  return labels.length > 40 ? `${shown}, and ${labels.length - 40} more in describe_operation` : shown;
}

function pick(labels: string[], given: string): number {
  const exact = labels.indexOf(given);
  if (exact >= 0) return exact;
  const wanted = squash(given);
  const same = labels.findIndex((label) => label.toLowerCase() === given.toLowerCase());
  if (same >= 0 || wanted === "") return same;
  const loose = labels.findIndex((label) => squash(label) === wanted);
  if (loose >= 0) return loose;
  const starts = labels.flatMap((label, index) => (squash(label).startsWith(wanted) ? [index] : []));
  return wanted.length >= 3 && starts.length === 1 ? starts[0]! : -1;
}

/** CyberChef decodes a bad key without complaint, so "secret" marked Hex would give a wrong answer. */
const BAD_ENCODING: Record<string, (text: string) => boolean> = {
  Hex: (text) => /[g-z]/i.test(text.replace(/0x|\\x/gi, "")),
  Decimal: (text) => /[a-z]/i.test(text),
  Binary: (text) => /[a-z2-9]/i.test(text),
  Base64: (text) => /[^A-Za-z0-9+/=_\s-]/.test(text),
};

function coerceToggle(where: string, spec: ChefArg, given: unknown): { option: string; string: string } {
  const options = choicesOf(spec.toggleValues).map((choice) => choice.label);
  const shape = `{ "option": ${options.map((option) => JSON.stringify(option)).join(" | ")}, "string": "..." }`;
  let option = options[0] ?? "";
  let text = given;
  // As JSON text, { "option": "UTF8", "string": "x" } would otherwise be taken as the key itself.
  const parsed = parseJsonText(given);
  const isKey = parsed !== null && typeof parsed === "object" && (typeof given === "object" || ("option" in parsed && "string" in parsed));
  if (isKey) {
    const record = parsed as { option?: unknown; string?: unknown };
    // { "option": "UTF8", "value": "secret" } would otherwise run with an empty key.
    if (Object.keys(record).some((key) => key !== "option" && key !== "string") || record.string === undefined) {
      throw new ChefInputError(`${where} must be ${shape}.`);
    }
    text = record.string;
    if (record.option !== undefined) {
      const index = pick(options, String(record.option));
      if (index < 0) throw new ChefInputError(`${where} must be ${shape}.`);
      option = options[index]!;
    }
  }
  if (typeof text !== "string" && typeof text !== "number") throw new ChefInputError(`${where} must be ${shape}.`);
  const string = String(text);
  if (BAD_ENCODING[option]?.(string)) {
    throw new ChefInputError(`${where} is not valid ${option}. Say how the string is encoded: ${shape}.`);
  }
  return { option, string };
}

function coerce(where: string, spec: ChefArg, given: unknown): unknown {
  switch (spec.type) {
    case "option":
    case "argSelector":
    case "populateOption":
    case "populateMultiOption": {
      const labels = choicesOf(spec.value).map((choice) => choice.label);
      // Models often write a choice the way a key is written, as { "option": "Hex" }.
      const named = given && typeof given === "object" ? (given as { option?: unknown }).option : given;
      const index = pick(labels, String(named));
      if (index < 0) throw new ChefInputError(`${where} must be one of ${listed(labels)}.`);
      return labels[index];
    }
    case "editableOption":
    case "editableOptionShort": {
      const raw = given && typeof given === "object" ? (given as { value?: unknown }).value : given;
      const text = String(raw ?? "");
      const choices = choicesOf(spec.value);
      const named = choices.some((choice) => choice.value === text)
        ? undefined
        : choices.find((choice) => choice.label.toLowerCase() === text.toLowerCase());
      return unescapeText(String(named?.value ?? text));
    }
    case "binaryString":
    case "binaryShortString":
      return unescapeText(String(given));
    case "toggleString":
      return coerceToggle(where, spec, given);
    case "number": {
      const number = typeof given === "string" && given.trim() !== "" ? Number(given) : given;
      if (typeof number !== "number" || Number.isNaN(number)) throw new ChefInputError(`${where} must be a number.`);
      return number;
    }
    case "boolean":
      if (given === true || given === "true") return true;
      if (given === false || given === "false") return false;
      throw new ChefInputError(`${where} must be true or false.`);
    default:
      return typeof given === "object" ? JSON.stringify(given) : String(given);
  }
}

/** Models often send a nested object as JSON text. */
export function parseJsonText(value: unknown): unknown {
  if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** For each argument, the choices of another argument that switch it on. */
function usedWhen(specs: ChefArg[], index: number): Record<string, string[]> | undefined {
  const conditions: Record<string, string[]> = {};
  for (const spec of specs) {
    if (spec.type !== "argSelector") continue;
    const choices = choicesOf(spec.value);
    if (!choices.some((choice) => choice.off?.includes(index))) continue;
    conditions[spec.name ?? ""] = choices.filter((choice) => !choice.off?.includes(index)).map((choice) => choice.label);
  }
  return Object.keys(conditions).length > 0 ? conditions : undefined;
}

/**
 * Turn named or positional arguments into the full positional list an operation
 * runs on. Anything left out gets its default. Anything CyberChef would ignore or
 * misread, such as an unknown name, is an error that says what is accepted.
 */
export function resolveArgs(operation: string, specs: ChefArg[], given: unknown): unknown[] {
  const args = parseJsonText(given);
  const values = specs.map(defaultFor);
  const provided = new Set<number>();
  const keys = argKeys(specs);
  const isArg = (index: number) => specs[index]?.type !== "label";
  const names = keys.filter((_, index) => isArg(index));
  const set = (index: number, value: unknown) => {
    values[index] = coerce(`${operation}: ${keys[index]}`, specs[index]!, value);
    provided.add(index);
  };

  if (Array.isArray(args)) {
    if (args.length > specs.length) {
      throw new ChefInputError(
        `${operation} takes ${specs.length} arguments, not ${args.length}${names.length > 0 ? `: ${names.join(", ")}` : ""}.`,
      );
    }
    for (const [index, value] of args.entries()) {
      if (value !== undefined && value !== null && isArg(index)) set(index, value);
    }
  } else if (args && typeof args === "object") {
    const active = (index: number) => Object.entries(usedWhen(specs, index) ?? {}).every(([selector, choices]) => (
      choices.includes(String(values[keys.indexOf(selector)]))
    ));
    const matches = Object.entries(args).map(([key, value]) => {
      const spellings: ((name: string) => boolean)[] = [
        (name) => name === key,
        (name) => squash(name) !== "" && squash(name) === squash(key),
        (name) => squash(key).length >= 3 && squash(name).startsWith(squash(key)),
      ];
      for (const same of spellings) {
        const found = specs.flatMap((spec, index) => (
          isArg(index) && (same(keys[index]!) || same(spec.name ?? "")) ? [index] : []
        ));
        // Only a repeated name, such as Rounds in SHA2, may match more than once.
        if (new Set(found.map((index) => specs[index]?.name)).size === 1) return { found, value };
      }
      throw new ChefInputError(names.length > 0
        ? `${operation} has no argument "${key}". Its arguments are: ${names.join(", ")}.`
        : `${operation} takes no arguments.`);
    });
    // Single matches first: they include the selector that says which repeat is in use.
    for (const { found, value } of matches.sort((left, right) => left.found.length - right.found.length)) {
      if (value === undefined || value === null) continue;
      const inUse = found.filter((index) => !provided.has(index) && active(index));
      for (const index of found.length === 1 ? found : inUse) set(index, value);
    }
  } else if (args !== undefined && args !== null) {
    throw new ChefInputError(
      `${operation}: args must be an object of named arguments or a positional list.${names.length > 0 ? ` Its arguments are: ${names.join(", ")}.` : ""}`,
    );
  }

  // In the web app, choosing one of these fills in the arguments it points at.
  for (const [index, spec] of specs.entries()) {
    if (spec.target === undefined || !provided.has(index)) continue;
    const chosen = choicesOf(spec.value).find((choice) => choice.label === values[index])?.value;
    const targets = [spec.target].flat();
    const presets = Array.isArray(spec.target) ? chosen as unknown[] : [chosen];
    for (const [position, target] of targets.entries()) {
      if (provided.has(target) || presets[position] === undefined) continue;
      values[target] = coerce(`${operation}: ${keys[target]}`, specs[target]!, presets[position]);
    }
  }
  return values;
}

export type ArgDescription = {
  name: string;
  type: "string" | "number" | "boolean" | "choice" | "preset" | "encoded string";
  default: unknown;
  choices?: string[];
  suggestions?: string[];
  usedWhen?: Record<string, string[]>;
  sets?: string[];
  min?: number;
  max?: number;
  hint?: string;
};

/** The same arguments in the form resolveArgs accepts them, without web-app layout fields. */
export function describeArgs(specs: ChefArg[]): ArgDescription[] {
  const keys = argKeys(specs);
  return specs.flatMap((spec, index): ArgDescription[] => {
    if (spec.type === "label") return [];
    const labels = choicesOf(spec.value).map((choice) => choice.label);
    const base = { name: keys[index]!, default: defaultFor(spec) };
    const condition = usedWhen(specs, index);
    const extra = {
      ...(condition ? { usedWhen: condition } : {}),
      ...(spec.min !== undefined ? { min: spec.min } : {}),
      ...(spec.max !== undefined ? { max: spec.max } : {}),
      ...(spec.hint ? { hint: spec.hint } : {}),
    };
    switch (spec.type) {
      case "option":
      case "argSelector":
        return [{ ...base, type: "choice", choices: labels, ...extra }];
      case "populateOption":
      case "populateMultiOption":
        return [{ ...base, type: "preset", choices: labels, sets: [spec.target ?? []].flat().map((target) => keys[target]!), ...extra }];
      case "editableOption":
      case "editableOptionShort":
        return [{ ...base, type: "string", suggestions: labels, ...extra }];
      case "toggleString":
        return [{ ...base, type: "encoded string", choices: choicesOf(spec.toggleValues).map((choice) => choice.label), ...extra }];
      case "number":
      case "boolean":
        return [{ ...base, type: spec.type, ...extra }];
      default:
        return [{ ...base, type: "string", ...extra }];
    }
  });
}

/** Where an operation such as AES Decrypt takes its input format: hex, or bytes as they are. */
export function inputFormatIndex(specs: ChefArg[]): number {
  return specs.findIndex((spec) => {
    if (spec.type !== "option" || !/^input( type| format)?$/i.test(spec.name ?? "")) return false;
    const labels = choicesOf(spec.value).map((choice) => choice.label);
    return labels.includes("Hex") && (labels.includes("Raw") || labels.includes("Latin1"));
  });
}

export function returnsBytes(specs: ChefArg[], values: unknown[]): boolean {
  return specs.some((spec, index) => (
    /^output( type| format| as| encoding)?$/i.test(spec.name ?? "") && ["Raw", "Latin1", "Raw hash"].includes(String(values[index]))
  ));
}
