import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { ChefCancelledError, ChefInputError, errorMessage } from "./errors.ts";
import type { EncodedOutput, InputEncoding } from "./protocol.ts";
import { maxOutputChars, positiveEnv, resolvePath } from "./settings.ts";
import { clip } from "./text.ts";

const MAX_FOLDER_FILES = 200;
const MAX_LISTED_FAILURES = 20;
const PREVIEW_CHARS = 200;

/** output is missing when a decoder found nothing to return. */
export type RunResult = Partial<EncodedOutput>;

export type Progress = (done: number, total: number, message: string) => void;

export type InputSpec = {
  input?: string;
  inputEncoding?: InputEncoding;
  inputPath?: string;
  outputPath?: string;
  overwrite?: boolean;
  signal?: AbortSignal;
  onProgress?: Progress;
};

type Entry = Record<string, unknown>;

export type FolderOutput = {
  inputPath: string;
  outputPath?: string;
  files: Entry[];
  failures?: { file: string; error: string }[];
  moreFailures?: number;
  truncated?: true;
  remainingFiles?: number;
};

function folderBudgetMs(): number {
  return positiveEnv("CYBERCHEF_FOLDER_TIMEOUT_MS", 600_000);
}

function cut(text: string, encoding: EncodedOutput["encoding"], maxChars: number): string {
  let end = Math.min(text.length, maxChars);
  // A control character takes six characters in the JSON the client receives.
  while (end > 0 && JSON.stringify(text.slice(0, end)).length > maxChars * 2) end = Math.floor(end / 2);
  if (end === text.length) return text;
  if (encoding === "base64") return text.slice(0, end - (end % 4));
  const splitsPair = /[\uD800-\uDBFF]/.test(text[end - 1] ?? "");
  return text.slice(0, splitsPair ? end - 1 : end);
}

function shownInline(result: RunResult, maxChars: number): Entry {
  if (result.output === undefined) return result;
  const full = result.output;
  const output = cut(full, result.encoding ?? "utf8", maxChars);
  if (output.length === full.length) return result;
  return {
    ...result,
    output,
    truncated: true,
    note: `output is the first ${output.length} of ${full.length} characters. Set outputPath to save all of it.`,
  };
}

function shownSaved(result: RunResult, outputPath: string, bytes: Buffer, maxChars: number): Entry {
  const { output = "", encoding, ...rest } = result;
  const preview = encoding === "base64"
    ? { previewHex: bytes.subarray(0, Math.floor(maxChars / 4)).toString("hex") }
    : { preview: cut(output, "utf8", maxChars) };
  return { ...rest, outputPath, byteLength: bytes.length, ...preview };
}

function rawBytes(result: RunResult): Buffer {
  return Buffer.from(result.output ?? "", result.encoding === "base64" ? "base64" : "utf8");
}

async function write(destination: string, bytes: Buffer, overwrite: boolean): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });
  // wx fails if the file appeared since the check, so nothing is lost to a race.
  await writeFile(destination, bytes, { flag: overwrite ? "w" : "wx" });
}

async function exists(file: string): Promise<boolean> {
  return Boolean(await stat(file).catch(() => undefined));
}

async function filesIn(root: string, outputRoot: string | undefined): Promise<{ absolute: string; relative: string }[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files: { absolute: string; relative: string }[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const absolute = path.join(entry.parentPath, entry.name);
    const relative = path.relative(root, absolute);
    if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
    // An output folder inside the input folder holds earlier results, not input.
    if (outputRoot && outputRoot !== root && absolute.startsWith(outputRoot + path.sep)) continue;
    files.push({ absolute, relative });
  }
  files.sort((left, right) => left.relative.localeCompare(right.relative));
  if (files.length === 0) throw new ChefInputError(`Folder has no files: ${root}`);
  if (files.length > MAX_FOLDER_FILES) {
    throw new ChefInputError(`Folder has ${files.length} files. The limit is ${MAX_FOLDER_FILES}.`);
  }
  return files;
}

async function refuseOverwrite(destinations: string[]): Promise<void> {
  const taken: string[] = [];
  for (const destination of destinations) if (await exists(destination)) taken.push(destination);
  if (taken.length === 0) return;
  const what = taken.length === 1 ? taken[0] : `${taken.length} files, including ${taken[0]}`;
  throw new ChefInputError(`outputPath already exists: ${what}. Pick another path, or set overwrite to true to replace it.`);
}

type Run = (input: string, encoding: InputEncoding, onProgress?: Progress) => Promise<RunResult>;

async function runFolder(root: string, outputRoot: string | undefined, spec: InputSpec, run: Run): Promise<FolderOutput> {
  if (outputRoot && (await stat(outputRoot).catch(() => undefined))?.isFile()) {
    throw new ChefInputError("outputPath is a file. Pass a folder when the input is a folder.");
  }
  const all = await filesIn(root, outputRoot);
  const destinationFor = (relative: string) => (outputRoot ? path.join(outputRoot, relative) : undefined);
  if (outputRoot && !spec.overwrite) await refuseOverwrite(all.map((file) => destinationFor(file.relative)!));

  const share = Math.max(40, Math.floor(maxOutputChars() / all.length));
  const deadline = Date.now() + folderBudgetMs();
  const files: Entry[] = [];
  const failures: { file: string; error: string }[] = [];
  let processed = 0;
  while (processed < all.length && Date.now() < deadline) {
    if (spec.signal?.aborted) throw new ChefCancelledError();
    const { absolute, relative } = all[processed]!;
    spec.onProgress?.(processed, all.length, relative);
    try {
      const result = await run((await readFile(absolute)).toString("base64"), "base64");
      const destination = destinationFor(relative);
      if (destination && result.output !== undefined) {
        const bytes = rawBytes(result);
        await write(destination, bytes, spec.overwrite ?? false);
        const { outputPath: _, ...entry } = shownSaved(result, destination, bytes, Math.min(80, Math.floor(share / 2)));
        files.push({ file: relative, ...entry });
      } else {
        files.push({ file: relative, ...shownInline(result, share) });
      }
    } catch (error) {
      // A bad request, such as an unknown operation, would fail on every file.
      if (error instanceof ChefInputError || error instanceof ChefCancelledError) throw error;
      failures.push({ file: relative, error: clip(errorMessage(error), 200) });
    }
    processed += 1;
  }
  const remainingFiles = all.length - processed;
  const moreFailures = failures.length - MAX_LISTED_FAILURES;
  return {
    inputPath: root,
    ...(outputRoot ? { outputPath: outputRoot } : {}),
    files,
    ...(failures.length > 0 ? { failures: failures.slice(0, MAX_LISTED_FAILURES) } : {}),
    ...(moreFailures > 0 ? { moreFailures } : {}),
    ...(remainingFiles > 0 ? { truncated: true, remainingFiles } : {}),
  };
}

/** Run something on text, a file, or each file of a folder, and return a result sized for a model to read. */
export async function runAcrossInput(spec: InputSpec, run: Run): Promise<Entry | FolderOutput> {
  const inputPath = spec.inputPath?.trim() ? resolvePath(spec.inputPath) : undefined;
  const outputPath = spec.outputPath?.trim() ? resolvePath(spec.outputPath) : undefined;
  if ((spec.input !== undefined) === Boolean(inputPath)) {
    throw new ChefInputError(inputPath ? "Provide input or inputPath, not both." : "Provide input or inputPath.");
  }

  let input = spec.input ?? "";
  let encoding = spec.inputEncoding ?? "utf8";
  if (inputPath) {
    const info = await stat(inputPath).catch(() => {
      throw new ChefInputError(`Cannot open input path: ${inputPath}`);
    });
    if (info.isDirectory()) return runFolder(inputPath, outputPath, spec, run);
    if (!info.isFile()) throw new ChefInputError(`Input path is not a file or folder: ${inputPath}`);
  }
  if (outputPath) {
    if ((await stat(outputPath).catch(() => undefined))?.isDirectory()) {
      throw new ChefInputError("outputPath is a folder. Pass a file path when the input is not a folder.");
    }
    if (!spec.overwrite) await refuseOverwrite([outputPath]);
  }
  if (inputPath) {
    input = (await readFile(inputPath)).toString("base64");
    encoding = "base64";
  }

  const result = await run(input, encoding, spec.onProgress);
  if (!outputPath || result.output === undefined) return shownInline(result, maxOutputChars());
  const bytes = rawBytes(result);
  await write(outputPath, bytes, spec.overwrite ?? false);
  return shownSaved(result, outputPath, bytes, PREVIEW_CHARS);
}
