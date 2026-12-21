import { parentPort } from "node:worker_threads";
import { Buffer } from "node:buffer";
import type { EncodedOutput, InputEncoding, RecipeStep, StepFailure, WorkerJob, WorkerResponse } from "./protocol.ts";
import { isReadable } from "./text.ts";

if (!parentPort) {
  throw new Error("CyberChef worker must be started as a worker thread.");
}

const port = parentPort;

// stdout carries the MCP protocol, so anything CyberChef or a dependency prints
// goes to stderr. The redirect is in here because reading worker.stdout from the
// main thread keeps the server running after its client disconnects.
process.stdout.write = process.stderr.write.bind(process.stderr);

type Dish = {
  type: number;
  get: (type: string) => unknown;
};

type Chef = {
  bake: (input: Buffer | Dish, recipe: unknown) => Promise<Dish>;
  magic: (input: Buffer, args: unknown) => Promise<Dish>;
  Dish: { enumLookup: (type: number) => string };
};

let chefPromise: Promise<Chef> | null = null;

function loadChef(): Promise<Chef> {
  if (!chefPromise) {
    chefPromise = (async () => {
      try {
        const log = await import("loglevel");
        log.default.setLevel("silent");
      } catch {
        // Silence is best-effort.
      }
      const imported = await import("cyberchef");
      return imported.default as Chef;
    })();
  }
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

const TEXT_TYPES = new Set(["string", "html", "JSON"]);

function present(dish: Dish, chef: Chef): EncodedOutput {
  let type = "unknown";
  try {
    type = chef.Dish.enumLookup(dish.type);
  } catch {
    // The type is only a label.
  }
  const bytes = Buffer.from(dish.get("ArrayBuffer") as ArrayBuffer);
  try {
    // ignoreBOM keeps a leading byte order mark, so a saved file has every byte.
    const output = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { output, encoding: "utf8", type };
  } catch {
    // CyberChef writes a string whose characters all fit in one byte as Latin-1, so
    // "café" is not valid UTF-8. It also keeps binary data in strings, which does not
    // read as text.
    const text = TEXT_TYPES.has(type) ? String(dish.get("string")) : "";
    if (type === "JSON" || isReadable(text)) return { output: text, encoding: "utf8", type };
    return { output: bytes.toString("base64"), encoding: "base64", type };
  }
}

function sample(dish: Dish, chef: Chef): string | undefined {
  try {
    const { output, encoding } = present(dish, chef);
    const start = output.length > 80 ? `${output.slice(0, 80)}...` : output;
    return encoding === "utf8" ? JSON.stringify(start) : `binary data, as base64 ${start}`;
  } catch {
    return undefined;
  }
}

/** Runs one step at a time so a failure can name its step. */
async function runSteps(chef: Chef, input: Buffer, recipe: RecipeStep[]): Promise<Dish> {
  let dish = await chef.bake(input, []);
  for (const [index, step] of recipe.entries()) {
    try {
      dish = await chef.bake(dish, [step]);
    } catch (error) {
      const failure: StepFailure = { step: index + 1, of: recipe.length, op: step.op };
      if (index > 0) failure.received = sample(dish, chef);
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { failure });
    }
  }
  return dish;
}

async function run(job: WorkerJob): Promise<EncodedOutput> {
  const chef = await loadChef();
  const bytes = decodeInput(job.input, job.inputEncoding);
  const dish = job.kind === "magic"
    ? await chef.magic(bytes, [job.depth, job.intensive, job.languageSupport, job.crib])
    : await runSteps(chef, bytes, job.recipe);
  return present(dish, chef);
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
