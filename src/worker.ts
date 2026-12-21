import { parentPort } from "node:worker_threads";
import { Buffer } from "node:buffer";
import { inflateRawSync } from "node:zlib";
import type { EncodedOutput, InputEncoding, ResolvedStep, StepFailure, WorkerJob, WorkerResponse } from "./protocol.ts";
import { encodeResult, htmlMarks, sample, stringBytes, type StepResult } from "./result.ts";

if (!parentPort) {
  throw new Error("CyberChef worker must be started as a worker thread.");
}

const port = parentPort;

// stdout carries the MCP protocol, so anything CyberChef or a dependency prints
// goes to stderr. The redirect is in here because reading worker.stdout from the
// main thread keeps the server running after its client disconnects.
process.stdout.write = process.stderr.write.bind(process.stderr);

/** An operation's result: a value, and the number CyberChef has for its type. */
type Dish = { type: number; value: unknown };

type RunOperation = (input: ArrayBuffer, args: unknown[]) => Dish | Promise<Dish>;

type Chef = {
  operation: (name: string) => RunOperation;
  magic: (input: Buffer, args: unknown[]) => Promise<Dish>;
  typeName: (type: number) => string;
  htmlToText: (html: string) => string;
};

type OperationClass = {
  new (): { name: string };
  prototype: { run: (input: ArrayBuffer, args: unknown[]) => unknown };
};

function toArrayBuffer(bytes: Buffer): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

/** CyberChef's inflate loops forever on data that is not deflate, so let zlib check it first. */
function guardRawInflate(rawInflate: OperationClass) {
  const run = rawInflate.prototype.run;
  rawInflate.prototype.run = function guarded(input, args) {
    try {
      inflateRawSync(new Uint8Array(input).subarray(Number(args[0]) || 0));
    } catch (error) {
      throw new Error(`the data is not raw deflate (${(error as Error).message})`);
    }
    return run.call(this, input, args);
  };
}

/** UTF-16, which PowerShell's -EncodedCommand has under its Base64. Magic has no check for it. */
const UTF16_CHECKS = [
  { pattern: "^(?:\\xff\\xfe)?(?:[\\t\\n\\r\\x20-\\x7e]\\x00){4}", flags: "", args: ["UTF-16LE (1200)"] },
  { pattern: "^(?:\\xfe\\xff)?(?:\\x00[\\t\\n\\r\\x20-\\x7e]){4}", flags: "", args: ["UTF-16BE (1201)"] },
];

async function importChef(): Promise<Chef> {
  try {
    const log = await import("loglevel");
    log.default.setLevel("silent");
  } catch {
    // Silence is best-effort.
  }
  const entry = import.meta.resolve("cyberchef");
  const load = (file: string) => import(new URL(file, entry).href);
  const { default: chef } = await import("cyberchef");
  const { _wrap } = await load("./api.mjs");
  const { default: Utils } = await load("../core/Utils.mjs");
  const { default: Magic } = await load("../core/lib/Magic.mjs");
  const { default: config } = await import(new URL("../core/config/OperationConfig.json", entry).href, { with: { type: "json" } });

  // CyberChef's own lookup goes by class name, not by the name it shows. That runs PEM to
  // JWK backwards, and does not find JWK to PEM and five others at all.
  const classes: OperationClass[] = Object.values(await load("../core/operations/index.mjs"));
  const byName = new Map(classes.map((operation) => [new operation().name, operation]));
  const wrapped = new Map<string, RunOperation>();
  const operation = (name: string): RunOperation => {
    let run = wrapped.get(name);
    if (!run) {
      const found = byName.get(name);
      if (!found) throw new Error(`CyberChef has no operation named ${name}`);
      run = _wrap(found) as RunOperation;
      wrapped.set(name, run);
    }
    return run;
  };
  guardRawInflate(byName.get("Raw Inflate")!);

  const loaded: Chef = {
    operation,
    magic: chef.magic,
    typeName: chef.Dish.enumLookup,
    htmlToText: (html) => Utils.unescapeHtml(Utils.stripHtmlTags(html, true)),
  };

  config["Raw Inflate"].checks[0].args = [0, 0, "Adaptive", false, false];
  config["Decode text"].checks = UTF16_CHECKS;
  // Magic then sees the same bytes at each step as a bake of the recipe it suggests.
  Magic.prototype._runRecipe = async function runRecipe(
    this: { inputBuffer: Uint8Array },
    recipe: ResolvedStep[],
    input: Uint8Array | ArrayBuffer = this.inputBuffer,
  ) {
    try {
      let bytes = Buffer.from(new Uint8Array(input));
      for (const step of recipe) bytes = Buffer.from((await runOperation(loaded, bytes, step)).bytes);
      return toArrayBuffer(bytes);
    } catch {
      // Magic takes an empty result as a recipe that does not fit.
      return new ArrayBuffer(0);
    }
  };
  return loaded;
}

let chefPromise: Promise<Chef> | null = null;

function loadChef(): Promise<Chef> {
  chefPromise ??= importChef();
  return chefPromise;
}

/** Buffer.from skips what it cannot decode, which would give a confident wrong answer. */
function decodeInput(input: string, encoding: InputEncoding): Buffer {
  if (encoding === "utf8") return Buffer.from(input, "utf8");
  const compact = input.replace(/\s+/g, "");
  if (encoding === "hex") {
    if (compact.length % 2 !== 0 || /[^0-9a-f]/i.test(compact)) {
      throw new Error('input is not valid hex, so inputEncoding "hex" cannot read it.');
    }
    return Buffer.from(compact, "hex");
  }
  const digits = compact.replace(/={1,2}$/, "");
  if (digits.length % 4 === 1 || /[^A-Za-z0-9+/_-]/.test(digits)) {
    throw new Error('input is not valid base64, so inputEncoding "base64" cannot read it.');
  }
  return Buffer.from(digits, "base64");
}

const BINARY = /[^\t\n\r\x20-\x7e]/;

/**
 * An operation such as AES Decrypt reads a string, as hex or as raw characters. Handing it
 * the bytes in hex works for both, and keeps bytes that CyberChef would misread as text.
 */
function withExactInput(bytes: Buffer, step: ResolvedStep): { bytes: Buffer; args: unknown[] } {
  const at = step.inputFormatAt;
  const format = at === undefined ? undefined : step.args[at];
  if (at === undefined || !["Hex", "Raw", "Latin1", "UTF8"].includes(String(format))) return { bytes, args: step.args };
  if (format === "Hex") {
    const text = bytes.toString("latin1");
    // Bytes that are not text cannot be hex, whatever the argument says.
    if (!BINARY.test(text)) {
      if (!/[g-z]/i.test(text.replace(/0x|\\x/gi, ""))) return { bytes, args: step.args };
      throw new Error("its input format is Hex, but the data is not hex. For plain text, set that argument to Raw. For Base64, decode the data first with inputEncoding or From Base64.");
    }
  }
  return { bytes: Buffer.from(bytes.toString("hex")), args: step.args.with(at, "Hex") };
}

function byteView(value: unknown): Buffer {
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return Buffer.from((value ?? []) as Uint8Array);
}

type ChefFile = { name: string; data: Uint8Array };

function readDish(chef: Chef, { type: typeNumber, value }: Dish, step: ResolvedStep): StepResult {
  const type = chef.typeName(typeNumber);
  const text = (string: string, holdsBytes = false): StepResult => ({ type, bytes: stringBytes(string, holdsBytes) });
  switch (type) {
    case "string":
      return text(String(value ?? ""), step.returnsBytes);
    case "html": {
      const html = String(value ?? "");
      return text(step.returnsHtml ? html : chef.htmlToText(htmlMarks(html)));
    }
    case "JSON":
      return text(value === undefined ? "" : JSON.stringify(value, null, 4));
    case "number":
      return text(String(value));
    case "BigNumber":
      return text((value as { toFixed: () => string }).toFixed());
    case "File":
      return { type, bytes: byteView((value as ChefFile).data) };
    case "List<File>": {
      const files = (value as ChefFile[]).map((file) => ({ name: file.name, bytes: byteView(file.data) }));
      return { type, files, bytes: Buffer.concat(files.map((file) => file.bytes)) };
    }
    default:
      return { type, bytes: byteView(value) };
  }
}

async function runOperation(chef: Chef, input: Buffer, step: ResolvedStep): Promise<StepResult> {
  const { bytes, args } = withExactInput(input, step);
  return readDish(chef, await chef.operation(step.op)(toArrayBuffer(bytes), args), step);
}

function onePiece({ bytes, files }: StepResult): Buffer {
  if (!files || files.length === 1) return bytes;
  const names = files.slice(0, 5).map((file) => file.name).join(", ");
  throw new Error(files.length === 0
    ? "the step before it gave no files."
    : `the step before it gave ${files.length} files (${names}${files.length > 5 ? ", ..." : ""}), and a step works on one. Save them with outputPath first, then run the rest on that folder.`);
}

/** Runs one step at a time so a failure can name its step. */
async function runSteps(chef: Chef, input: Buffer, recipe: ResolvedStep[]): Promise<StepResult> {
  let current: StepResult = { type: "ArrayBuffer", bytes: input };
  for (const [index, step] of recipe.entries()) {
    try {
      current = await runOperation(chef, onePiece(current), step);
    } catch (error) {
      const failure: StepFailure = { step: index + 1, of: recipe.length, op: step.op };
      if (index > 0 && (current.files?.length ?? 1) === 1) failure.received = sample(current);
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { failure });
    }
  }
  return current;
}

async function run(job: WorkerJob): Promise<EncodedOutput> {
  const chef = await loadChef();
  const bytes = decodeInput(job.input, job.inputEncoding);
  if (job.kind === "bake") return encodeResult(await runSteps(chef, bytes, job.recipe));
  const report = await chef.magic(bytes, [job.depth, job.intensive, job.languageSupport, job.crib]);
  return { output: JSON.stringify(report.value), encoding: "utf8", type: "JSON" };
}

loadChef()
  .then(() => port.postMessage({ type: "ready" }))
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    port.postMessage({ type: "ready", error: message });
  });

port.on("message", (job: WorkerJob) => {
  run(job).then(
    (result): WorkerResponse => ({ id: job.id, ok: true, result }),
    (error: unknown): WorkerResponse => ({
      id: job.id,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      failure: (error as { failure?: StepFailure } | null)?.failure,
    }),
  ).then((response) => port.postMessage(response));
});
