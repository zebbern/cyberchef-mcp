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
type ResultFile = NonNullable<EncodedOutput["files"]>[number];

export type FolderOutput = {
  inputPath: string;
  outputPath?: string;
  files: Entry[];
  /** Saved, but left out of files because the reply was full. */
  unlistedFiles?: number;
  failures?: { file: string; error: string }[];
  moreFailures?: number;
  truncated?: true;
  remainingFiles?: number;
  note?: string;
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

/** Entries as long as they fit in maxChars of JSON. The rest are only counted. */
function listing(maxChars: number) {
  const entries: Entry[] = [];
  let left = maxChars;
  return {
    entries,
    add(entry: Entry): boolean {
      const length = JSON.stringify(entry).length + 1;
      // The first one always goes in, so a reply is never empty.
      if (length > left && entries.length > 0) return false;
      left -= length;
      entries.push(entry);
      return true;
    },
  };
}

function shownInline(result: RunResult, maxChars: number): Entry {
  if (result.files) return shownUnpacked(result, result.files, maxChars);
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

function shownUnpacked(result: RunResult, files: ResultFile[], maxChars: number): Entry {
  const { output: _, encoding: _encoding, files: _files, ...rest } = result;
  const share = Math.max(40, Math.floor(maxChars / Math.max(1, files.length)) - 80);
  const list = listing(maxChars);
  let whole = true;
  for (const { name, output, encoding } of files) {
    const shown = cut(output, encoding, share);
    const isCut = shown.length < output.length;
    const added = list.add({ name, output: shown, encoding, ...(isCut ? { truncated: true, length: output.length } : {}) });
    whole &&= added && !isCut;
    if (!added) break;
  }
  const unlistedFiles = files.length - list.entries.length;
  return {
    ...rest,
    files: list.entries,
    ...(unlistedFiles > 0 ? { unlistedFiles } : {}),
    ...(whole ? {} : { note: "This is only part of what was unpacked. Set outputPath to a folder to save all of it." }),
  };
}

function shownSaved(result: RunResult, outputPath: string, bytes: Buffer, maxChars: number): Entry {
  const { output = "", encoding, ...rest } = result;
  const preview = encoding === "base64"
    ? { previewHex: bytes.subarray(0, Math.floor(maxChars / 4)).toString("hex") }
    : { preview: cut(output, "utf8", maxChars) };
  return { ...rest, outputPath, byteLength: bytes.length, ...preview };
}

function rawBytes(result: { output?: string; encoding?: EncodedOutput["encoding"] }): Buffer {
  return Buffer.from(result.output ?? "", result.encoding === "base64" ? "base64" : "utf8");
}

/** True for a path below folder. path.relative ignores letter case where the system does. */
function isInside(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** An archive can name a file ../../x or C:\x, so only plain names below the output folder are used. */
export function safeName(name: string): string {
  const parts = name.split(/[\\/]+/).filter((part) => part !== "" && part !== ".");
  const safe = parts.map((part) => {
    const cleaned = part.replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "_");
    return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(cleaned) ? `_${cleaned}` : cleaned;
  });
  return safe.join("/") || "unnamed";
}

/** Write what an archive held into a folder, and return what was saved. */
async function saveUnpacked(files: ResultFile[], folder: string, overwrite: boolean): Promise<{ name: string; byteLength: number; savedAs?: string }[]> {
  const taken = new Set<string>();
  const planned = files.flatMap((file) => {
    // Archives list folders as empty files.
    if (/[\\/]$/.test(file.name) && file.output === "") return [];
    const wanted = safeName(file.name);
    const { dir, name, ext } = path.posix.parse(wanted);
    let saved = wanted;
    for (let copy = 2; taken.has(saved.toLowerCase()); copy += 1) saved = path.posix.join(dir, `${name} (${copy})${ext}`);
    taken.add(saved.toLowerCase());
    return [{ file, saved, destination: path.join(folder, saved) }];
  });
  if (!overwrite) await refuseOverwrite(planned.map(({ destination }) => destination));
  await mkdir(folder, { recursive: true });
  const written = [];
  for (const { file, saved, destination } of planned) {
    const bytes = rawBytes(file);
    await write(destination, bytes, overwrite);
    written.push({ name: file.name, byteLength: bytes.length, ...(saved === file.name ? {} : { savedAs: saved }) });
  }
  return written;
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
    if (outputRoot && isInside(root, outputRoot) && isInside(outputRoot, absolute)) continue;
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

  const share = Math.floor(maxOutputChars() / all.length);
  const list = listing(maxOutputChars());
  const deadline = Date.now() + folderBudgetMs();
  const failures: { file: string; error: string }[] = [];
  let processed = 0;
  let unlistedFiles = 0;
  let full = false;
  while (processed < all.length && Date.now() < deadline) {
    if (spec.signal?.aborted) throw new ChefCancelledError();
    const { absolute, relative } = all[processed]!;
    spec.onProgress?.(processed, all.length, relative);
    try {
      const result = await run((await readFile(absolute)).toString("base64"), "base64");
      const destination = destinationFor(relative);
      const entry = destination && (result.output !== undefined || result.files)
        ? await savedEntry(result, relative, destination, share, spec.overwrite ?? false)
        : inlineEntry(result, relative, share);
      if (!list.add(entry)) {
        full = true;
        if (!outputRoot) break;
        unlistedFiles += 1;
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
    files: list.entries,
    ...(unlistedFiles > 0 ? { unlistedFiles } : {}),
    ...(failures.length > 0 ? { failures: failures.slice(0, MAX_LISTED_FAILURES) } : {}),
    ...(moreFailures > 0 ? { moreFailures } : {}),
    ...(remainingFiles > 0 ? { truncated: true, remainingFiles } : {}),
    ...(full && !outputRoot ? { note: "The reply is full. Set outputPath to a folder to get every result." } : {}),
  };
}

/** One of many results, so without the notes and candidates that a single result carries. */
function brief(result: RunResult & Entry, relative: string): Entry & RunResult {
  const { note: _, candidates: _candidates, ...rest } = result;
  return { file: relative, ...rest };
}

function inlineEntry(result: RunResult, relative: string, share: number): Entry {
  const entry = brief(result, relative);
  if (entry.files) {
    const { note: _, ...shown } = shownUnpacked(entry, entry.files, Math.max(200, share));
    return shown;
  }
  if (entry.output === undefined) return entry;
  const around = JSON.stringify({ ...entry, output: "" }).length;
  const output = cut(entry.output, entry.encoding ?? "utf8", Math.max(40, share - around - 40));
  return output.length === entry.output.length ? entry : { ...entry, output, truncated: true, length: entry.output.length };
}

async function savedEntry(result: RunResult, relative: string, destination: string, share: number, overwrite: boolean): Promise<Entry> {
  const entry = brief(result, relative);
  if (entry.files) {
    const saved = await saveUnpacked(entry.files, destination, overwrite);
    const { files: _, output: _output, encoding: _encoding, ...rest } = entry;
    return { ...rest, savedFiles: saved.length, byteLength: saved.reduce((sum, file) => sum + file.byteLength, 0) };
  }
  const bytes = rawBytes(entry);
  await write(destination, bytes, overwrite);
  const { outputPath: _, ...shown } = shownSaved(entry, destination, bytes, Math.min(80, Math.floor(share / 2)));
  return shown;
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
  const existing = outputPath ? await stat(outputPath).catch(() => undefined) : undefined;
  if (existing?.isDirectory() && !inputPath) {
    throw new ChefInputError("outputPath is a folder. Pass a file path when the input is text.");
  }
  if (outputPath && existing && !existing.isDirectory() && !spec.overwrite) await refuseOverwrite([outputPath]);
  if (inputPath) {
    input = (await readFile(inputPath)).toString("base64");
    encoding = "base64";
  }

  const result = await run(input, encoding, spec.onProgress);
  if (!outputPath || (result.output === undefined && !result.files)) return shownInline(result, maxOutputChars());
  if (result.files) {
    if (existing && !existing.isDirectory()) {
      throw new ChefInputError(`outputPath is a file, and the result is ${result.files.length} files. Pass a folder.`);
    }
    const saved = await saveUnpacked(result.files, outputPath, spec.overwrite ?? false);
    const { files: _, output: _output, encoding: _encoding, ...rest } = result;
    const list = listing(maxOutputChars());
    const unlistedFiles = saved.filter((file) => !list.add(file)).length;
    return { ...rest, outputPath, files: list.entries, ...(unlistedFiles > 0 ? { unlistedFiles } : {}) };
  }
  // Like cp, a file saved to a folder keeps its name.
  const name = result.fileName === undefined ? path.basename(inputPath ?? "") : safeName(result.fileName);
  const destination = existing?.isDirectory() ? path.join(outputPath, name) : outputPath;
  if (destination !== outputPath && !spec.overwrite) await refuseOverwrite([destination]);
  const bytes = rawBytes(result);
  await write(destination, bytes, spec.overwrite ?? false);
  return shownSaved(result, destination, bytes, PREVIEW_CHARS);
}
