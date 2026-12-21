import { Worker } from "node:worker_threads";
import { inflateRawSync } from "node:zlib";
import { resolveRecipe } from "./catalog.ts";
import {
  ChefCancelledError,
  ChefInputError,
  ChefOperationError,
  ChefWorkerError,
  errorMessage,
} from "./errors.ts";
import { bake, bakeTimeoutMs, magicReport, magicTimeoutMs, type MagicSettings } from "./execute.ts";
import type { Progress } from "./files.ts";
import { cribPattern, innermost, makesSense, onlyUnescapes, present, readReport, type DecodeResult, type Finding } from "./magic.ts";
import type { EncodedOutput, InputEncoding, RecipeStep } from "./protocol.ts";
import { positiveEnv } from "./settings.ts";
import { englishScore, isReadable } from "./text.ts";

const UNDO_OPERATIONS = [
  "From Base64",
  "From Base32",
  "From Base58",
  "From Hex",
  "URL Decode",
  "From Quoted Printable",
  "Gunzip",
  "Zlib Inflate",
  "Raw Inflate",
];

/** CyberChef's Raw Inflate can loop until the timeout on data that is not deflate, so ask zlib first. */
function isRawDeflate(bytes: Buffer): boolean {
  try {
    return inflateRawSync(bytes).length > 0;
  } catch {
    return false;
  }
}

/** Without these, the step can only fail or change nothing. */
const WORTH_TRYING: Record<string, (bytes: Buffer) => boolean> = {
  Gunzip: (bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b,
  "Zlib Inflate": (bytes) => bytes.length > 2 && (bytes[0]! & 0x0f) === 8 && bytes.readUInt16BE(0) % 31 === 0,
  "URL Decode": (bytes) => /%[0-9a-f]{2}/i.test(bytes.toString("latin1")),
  "From Quoted Printable": (bytes) => /=[0-9a-f]{2}/i.test(bytes.toString("latin1")),
  "Raw Inflate": isRawDeflate,
};

/** Each prints one line per key. The line's key becomes a step that bake can run. */
const BRUTE_OPERATIONS: { op: string; line: RegExp; undo: (key: string) => RecipeStep }[] = [
  {
    op: "XOR Brute Force",
    line: /^Key = ([0-9a-f]+): ([\s\S]*)$/i,
    undo: (key) => ({ op: "XOR", args: { Key: { option: "Hex", string: key } } }),
  },
  {
    op: "ROT13 Brute Force",
    line: /^Amount = +(\d+): ([\s\S]*)$/,
    undo: (key) => ({ op: "ROT13", args: { Amount: Number(key) } }),
  },
];

const GUESS_SAMPLE_BYTES = 1_000;
/** CyberChef prints the sample once per key, and takes over 100 ms per key for 100 KB. */
const REGEX_SAMPLE_BYTES = 10_000;
const CRIB_SEARCH_BYTES = 1_000_000;

function isHex(text: string): boolean {
  return /^(?:(?:0x|\\x)?(?:[0-9a-f]{2})+[\s,;:]*)+$/i.test(text.trim());
}

/** Malware and CTF data is often XORed first and written as text after, so the keys are tried under these too. */
const WRAPPERS: Record<string, (text: string) => boolean> = {
  "From Hex": isHex,
  "From Base64": (text) => /^[A-Za-z0-9+/_=\s-]+$/.test(text) && !isHex(text),
};

/** Digits, hex and escapes are an encoding, and a key that turns them into words is a coincidence. */
const ENCODED_DIGITS = /^[\s0-9a-fxu%\\&#;:,.=+_-]*$/i;

/** See englishScore. Among 255 keys, one always makes a short string look like words. */
const ENGLISH_ENOUGH = -3.1;
const ENGLISH_MARGIN = 0.3;
const SHORTEST_GUESS = 12;

/** A decoder forced onto the wrong data can give a few printable bytes by luck. */
const SHORTEST_FORCED = 8;

export type SpecialistResult = DecodeResult & {
  failures?: string[];
  truncated?: true;
  remainingAttempts?: number;
};

export type LadderRequest = Partial<MagicSettings> & {
  input: string;
  inputEncoding: InputEncoding;
  prefix?: RecipeStep[];
  maxAttempts?: number;
  timeoutMs?: number;
  onProgress?: Progress;
  now?: () => number;
};

export type LadderRunners = {
  bake: (input: string, recipe: RecipeStep[], encoding: InputEncoding, timeoutMs: number) => Promise<EncodedOutput>;
  magic: (input: string, encoding: InputEncoding, settings: MagicSettings, timeoutMs: number) => Promise<EncodedOutput>;
};

type Stage = { input: string; encoding: InputEncoding };

type Ranked = Finding & {
  kind: "crib" | "sensible" | "guess" | "rest";
  /** How English it reads. See englishScore. */
  score: number;
};

function bytesOf({ input, encoding }: Stage): Buffer {
  return Buffer.from(encoding === "hex" ? input.replace(/\s+/g, "") : input, encoding);
}

/** The first step after the prefix. Undefined is Magic on its own. */
export function ladder(prefix: RecipeStep[]): (string | undefined)[] {
  const last = prefix.at(-1)?.op;
  return [undefined, ...UNDO_OPERATIONS.filter((op) => op !== last), ...BRUTE_OPERATIONS.map(({ op }) => op)];
}

const REGEX_TIMEOUT_MS = 250;

// The crib arrives as model-supplied text, so the regex runs on a disposable
// thread. Catastrophic backtracking then costs REGEX_TIMEOUT_MS, not the server.
const CRIB_REGEX_SOURCE = `
  const { parentPort } = require("node:worker_threads");
  parentPort.on("message", ({ pattern, texts }) => {
    const regex = new RegExp(pattern, "i");
    parentPort.postMessage(texts.findIndex((text) => regex.test(text)));
  });
`;

/** Index of the first text with the crib in it, or -1. Case is ignored, as Magic ignores it. */
export async function findCrib(texts: string[], crib: string): Promise<number> {
  if (crib.trim() === "") return -1;
  const literal = texts.findIndex((text) => text.toLowerCase().includes(crib.toLowerCase()));
  if (literal >= 0) return literal;
  return new Promise((resolve) => {
    const worker = new Worker(CRIB_REGEX_SOURCE, { eval: true });
    const finish = (index: number) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(index);
    };
    const timer = setTimeout(() => finish(-1), REGEX_TIMEOUT_MS);
    worker.on("message", finish);
    worker.on("error", () => finish(-1));
    worker.postMessage({ pattern: cribPattern(crib), texts });
  });
}

/** CyberChef prints whitespace inside a brute-force line as private-use characters. */
function restoreWhitespace(text: string): string {
  return text.replace(/[\ue009-\ue010]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xe000));
}

type Key = { step: RecipeStep; text: string };

function readKeys(op: string, report: string): Key[] {
  const { line, undo } = BRUTE_OPERATIONS.find((entry) => entry.op === op)!;
  return report.split("\n").flatMap((text) => {
    const match = line.exec(text);
    return match ? [{ step: undo(match[1]!), text: restoreWhitespace(match[2]!) }] : [];
  });
}

function mostEnglish(keys: Key[], kind: Ranked["kind"]): Ranked | undefined {
  return keys
    .map(({ step, text }): Ranked => ({ recipe: [step], start: text.slice(0, 100), isText: true, kind, score: englishScore(text) }))
    .sort((left, right) => right.score - left.score)[0];
}

function guessKey(keys: Key[], stage: Stage): Ranked | undefined {
  const text = stage.encoding === "utf8" ? stage.input.slice(0, GUESS_SAMPLE_BYTES) : undefined;
  if (text !== undefined && ENCODED_DIGITS.test(text)) return undefined;
  const before = text === undefined ? Number.NEGATIVE_INFINITY : englishScore(text);
  const best = mostEnglish(keys.filter((key) => key.text.length >= SHORTEST_GUESS && isReadable(key.text)), "guess");
  return best && best.score > ENGLISH_ENOUGH && best.score > before + ENGLISH_MARGIN ? best : undefined;
}

type Crib = { text: string; pattern: string };

/** XOR keys of one byte that put the crib somewhere in the data, ignoring case. */
export function xorKeysFor(crib: string, data: Buffer): number[] {
  const fold = (byte: number) => (byte >= 0x41 && byte <= 0x5a ? byte + 32 : byte);
  const wanted = [...Buffer.from(crib)].map(fold);
  const keys: number[] = [];
  for (let key = 1; key < 256; key += 1) {
    // Folding once per key and byte value keeps the inner loop to one lookup.
    const plain = Uint8Array.from({ length: 256 }, (_, byte) => fold(byte ^ key));
    for (let start = 0; start + wanted.length <= data.length; start += 1) {
      let at = 0;
      while (at < wanted.length && plain[data[start + at]!] === wanted[at]) at += 1;
      if (at < wanted.length) continue;
      keys.push(key);
      break;
    }
  }
  return keys;
}

function xorKeys(crib: string, stage: Stage): Key[] {
  const data = bytesOf(stage).subarray(0, CRIB_SEARCH_BYTES);
  const { undo } = BRUTE_OPERATIONS.find((entry) => entry.op === "XOR Brute Force")!;
  return xorKeysFor(crib, data).map((key) => ({
    step: undo(key.toString(16).padStart(2, "0")),
    text: Buffer.from(data.subarray(0, GUESS_SAMPLE_BYTES).map((byte) => byte ^ key)).toString("utf8"),
  }));
}

async function bruteForce(
  op: string,
  stage: Stage,
  crib: Crib | undefined,
  run: (recipe: RecipeStep[]) => Promise<EncodedOutput>,
): Promise<Ranked[]> {
  const keysOf = async (args: Record<string, unknown>) => readKeys(op, (await run([{ op, args }])).output);
  if (!crib) {
    const guess = guessKey(await keysOf({ "Sample length": GUESS_SAMPLE_BYTES }), stage);
    return guess ? [guess] : [];
  }
  // CyberChef prints only the amounts that give the crib, so this one can cover all of the data.
  const matching = mostEnglish(op === "XOR Brute Force" ? xorKeys(crib.text, stage) : await keysOf({
    "Sample length": CRIB_SEARCH_BYTES,
    "Crib (known plaintext string)": crib.text.replaceAll("\\", "\\\\"),
  }), "crib");
  if (matching) return [matching];
  if (!/[\\^$.*+?()[\]{}|]/.test(crib.text)) return [];
  const keys = await keysOf({ "Sample length": REGEX_SAMPLE_BYTES });
  const index = await findCrib(keys.map((key) => key.text), crib.pattern);
  if (index >= 0) return [mostEnglish([keys[index]!], "crib")!];
  const guess = guessKey(keys, stage);
  if (!guess || await findCrib([(await run(guess.recipe)).output], crib.pattern) < 0) return [];
  return [{ ...guess, kind: "crib" }];
}

function magicFinding(report: string, crib: string, changed: boolean): Ranked[] {
  const findings = readReport(report).filter((finding) => changed || finding.recipe.length > 0 || crib !== "");
  if (findings.length === 0) return [];
  // Magic has already dropped every result the crib is not in.
  if (crib) return [{ ...findings[0]!, kind: "crib", score: 0 }];
  const sensible = findings.filter(makesSense);
  const best = sensible.find((finding) => finding.recipe.length > 0) ?? sensible[0];
  const chosen = best ? innermost(findings, best) : findings[0]!;
  return [{ ...chosen, kind: best ? "sensible" : "rest", score: englishScore(chosen.start) }];
}

function startsWith(recipe: RecipeStep[], first: RecipeStep[]): boolean {
  return first.every((step, index) => recipe[index]?.op === step.op);
}

/** Best first. Within a kind, the attempts already run from likely to unlikely. */
export function order(items: Ranked[]): Ranked[] {
  const of = (kind: Ranked["kind"]) => items.filter((item) => item.kind === kind);
  const sensible = of("sensible");
  const guesses = of("guess").toSorted((left, right) => right.score - left.score);
  const [guess, decoding] = [guesses[0], sensible[0]];
  // Data under an XOR key can be readable without making sense. English under a guessed key
  // does, but a key for the raw input is no reason to drop what a real decoder gave.
  const guessWins = guess !== undefined && (decoding === undefined || (
    guess.score > decoding.score + ENGLISH_MARGIN
    && (startsWith(guess.recipe, decoding.recipe) || onlyUnescapes(decoding.recipe))
  ));
  const starts = new Set<string>();
  return [...of("crib"), ...(guessWins ? [...guesses, ...sensible] : [...sensible, ...guesses]), ...of("rest")]
    .filter((item) => !starts.has(item.start) && starts.add(item.start));
}

export async function runLadder(request: LadderRequest, runners: LadderRunners): Promise<SpecialistResult> {
  const prefix = request.prefix ?? [];
  resolveRecipe(prefix);
  const crib = cribPattern(request.crib ?? "");
  const settings: MagicSettings = {
    depth: request.depth ?? 3,
    intensive: request.intensive ?? false,
    languageSupport: request.languageSupport ?? false,
    crib,
  };
  const cribText = crib ? { text: request.crib!, pattern: crib } : undefined;
  const attempts = ladder(prefix).slice(0, request.maxAttempts);
  const now = request.now ?? Date.now;
  const deadline = now() + (request.timeoutMs ?? positiveEnv("CYBERCHEF_SPECIALIST_TIMEOUT_MS", 180_000));
  const left = (cap: number) => Math.min(cap, Math.max(1, Math.floor(deadline - now())));
  const asStage = (result: EncodedOutput): Stage => ({ input: result.output, encoding: result.encoding });

  let stage: Stage = { input: request.input, encoding: request.inputEncoding };
  if (prefix.length > 0) {
    const result = await runners.bake(stage.input, prefix, stage.encoding, left(bakeTimeoutMs()));
    if (result.files) {
      throw new ChefInputError(`prefix gives ${result.files.length} files. Save them with bake and outputPath, then pass one as inputPath.`);
    }
    stage = asStage(result);
  }

  const found: Ranked[] = [];
  const failures: string[] = [];
  // Compared as bytes: binary comes back as Base64 text, which can equal the input's own text.
  const tried = new Set<string>([bytesOf(stage).toString("latin1"), ""]);
  let workerError: ChefWorkerError | undefined;
  let remainingAttempts = 0;

  /** Returns the findings with the recipe from the caller's original input. */
  const attempt = async (op: string | undefined): Promise<Ranked[]> => {
    const steps = [...prefix];
    let source = stage;
    let findings: Ranked[];
    const brute = (name: string, from: Stage) => bruteForce(name, from, cribText, (recipe) => (
      runners.bake(from.input, recipe, from.encoding, left(bakeTimeoutMs()))
    ));
    if (BRUTE_OPERATIONS.some((entry) => entry.op === op)) {
      findings = await brute(op!, stage);
    } else {
      if (op) {
        const before = bytesOf(stage);
        if (WORTH_TRYING[op]?.(before) === false) return [];
        source = asStage(await runners.bake(stage.input, [{ op }], stage.encoding, left(bakeTimeoutMs())));
        const after = bytesOf(source);
        // The From operations skip characters that do not fit, so Base32 makes "7>" out of a sentence.
        if (op.startsWith("From ") && after.length < before.length / 5) return [];
        // The step changed nothing, or gave what an earlier step gave.
        if (tried.has(after.toString("latin1"))) return [];
        tried.add(after.toString("latin1"));
        steps.push({ op });
        // Raw deflate has no signature for Magic to see. SAML requests are Base64 around it.
        if (isRawDeflate(after)) {
          source = asStage(await runners.bake(source.input, [{ op: "Raw Inflate" }], source.encoding, left(bakeTimeoutMs())));
          steps.push({ op: "Raw Inflate" });
        }
      }
      const report = await runners.magic(source.input, source.encoding, settings, left(magicTimeoutMs()));
      findings = magicFinding(report.output, crib, steps.length > 0);
      if (op && findings[0]?.kind === "sensible" && !findings[0].fileType && findings[0].start.length < SHORTEST_FORCED) {
        findings[0].kind = "rest";
      }
      if (op && stage.encoding === "utf8" && WRAPPERS[op]?.(stage.input) && !(crib && findings.length > 0)) {
        for (const entry of BRUTE_OPERATIONS) findings.push(...await brute(entry.op, source));
      }
    }
    return findings.map((finding) => ({ ...finding, recipe: [...steps, ...finding.recipe] }));
  };

  for (const [index, op] of attempts.entries()) {
    if (now() >= deadline) {
      remainingAttempts = attempts.length - index;
      break;
    }
    request.onProgress?.(index, attempts.length, op ?? "Magic");
    try {
      found.push(...await attempt(op));
    } catch (error) {
      if (error instanceof ChefCancelledError) throw error;
      if (error instanceof ChefWorkerError) workerError = error;
      const reason = error instanceof ChefOperationError ? error.detail : errorMessage(error);
      failures.push(`${op ?? "Magic"}: ${reason}`);
    }
    if (found.some((item) => item.kind === "crib")) break;
  }
  // A broken worker must not read as "nothing decoded".
  if (found.length === 0 && workerError) throw workerError;

  const ordered = order(found);
  const best = ordered.filter((item) => (crib ? item.kind === "crib" : item.kind !== "rest"));
  const result = await present(ordered, best, (recipe) => (
    runners.bake(request.input, recipe, request.inputEncoding, bakeTimeoutMs())
  ));
  let note: string | undefined;
  if (!result.decoded) {
    note = crib
      ? "No attempt contains the crib. candidates are decodings without it."
      : "Nothing readable came out. If you know part of the plaintext, pass it as crib.";
  } else if (result.recipe?.length === 0) note = "The crib is already in the input.";
  else if (ordered.find((item) => item.recipe === result.recipe)?.kind === "guess") {
    note = "The key is a guess from letter frequency. Check that the output makes sense.";
  }
  return {
    ...result,
    ...(crib ? { matchedCrib: result.decoded } : {}),
    ...(note ? { note } : {}),
    ...(failures.length > 0 ? { failures } : {}),
    ...(remainingAttempts > 0 ? { truncated: true, remainingAttempts } : {}),
  };
}

export async function specialist(
  input: string,
  options: Omit<LadderRequest, "input" | "inputEncoding" | "now"> & { inputEncoding?: InputEncoding; signal?: AbortSignal } = {},
): Promise<SpecialistResult> {
  const { inputEncoding = "utf8", signal, ...rest } = options;
  return runLadder({ input, inputEncoding, ...rest }, {
    bake: (value, recipe, encoding, timeoutMs) => bake(value, recipe, encoding, { timeoutMs, signal }),
    magic: (value, encoding, settings, timeoutMs) => magicReport(value, encoding, settings, { timeoutMs, signal }),
  });
}
