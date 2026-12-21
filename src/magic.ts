import { bake, magicReport, type JobOptions, type MagicSettings } from "./execute.ts";
import { ChefInputError, ChefOperationError } from "./errors.ts";
import type { EncodedOutput, InputEncoding, RecipeStep } from "./protocol.ts";
import { isReadable } from "./text.ts";

const MAX_CANDIDATES = 5;

/** One way to read the data, with the recipe that gets there. */
export type Finding = {
  recipe: RecipeStep[];
  /** The first 100 characters, or one character per byte when the data is not UTF-8. */
  start: string;
  isText: boolean;
  fileType?: string;
  language?: string;
};

export type Candidate = {
  recipe: RecipeStep[];
  preview?: string;
  previewHex?: string;
  fileType?: string;
  language?: string;
};

export type DecodeResult = Partial<EncodedOutput> & {
  decoded: boolean;
  matchedCrib?: boolean;
  recipe?: RecipeStep[];
  fileType?: string;
  inputFileType?: string;
  language?: string;
  note?: string;
  candidates?: Candidate[];
};

/** A crib that is not a valid regular expression, such as flag(, is meant literally. */
export function cribPattern(crib: string): string {
  if (crib.trim() === "") return "";
  try {
    new RegExp(crib, "i");
    return crib;
  } catch {
    return crib.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
}

type ReportEntry = {
  recipe?: RecipeStep[];
  data?: string;
  isUTF8?: boolean;
  fileType?: { name?: string; mime?: string } | null;
  languageScores?: { lang?: string; probability?: number }[];
};

/** Keep what a reader can use from CyberChef's report: its raw form is 6 KB per result. */
export function readReport(report: string): Finding[] {
  let entries: unknown;
  try {
    entries = JSON.parse(report);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const seen = new Set<string>();
  return (entries as ReportEntry[]).flatMap((entry) => {
    const steps = (entry.recipe ?? []).map(({ op, args }) => (Array.isArray(args) && args.length > 0 ? { op, args } : { op }));
    // Magic also suggests defanging an IP address, which decodes nothing.
    if (steps.some((step) => step.op.startsWith("Defang "))) return [];
    // Render Image and Render PDF only change how the web app shows the same bytes.
    while (steps.at(-1)?.op.startsWith("Render ")) steps.pop();
    const key = JSON.stringify(steps);
    if (seen.has(key)) return [];
    seen.add(key);
    const top = entry.languageScores?.[0];
    const { name, mime } = entry.fileType ?? {};
    return [{
      recipe: steps,
      start: entry.data ?? "",
      isText: Boolean(entry.isUTF8),
      ...(name ? { fileType: mime ? `${name} (${mime})` : name } : {}),
      ...(top?.lang && (top.probability ?? 0) > 0 ? { language: top.lang } : {}),
    }];
  });
}

/** Whether the data is something a reader would recognise, not only something that decoded. */
export function makesSense(finding: Finding): boolean {
  return Boolean(finding.fileType) || (finding.isText && isReadable(finding.start));
}

/** Decoders of data that is encoded as a whole, so what they give replaces it. */
const WHOLE_DATA = new Set([
  "From Base64", "From Base32", "From Base58", "From Base85", "From Hex", "From Hexdump", "From Modhex", "From Binary",
  "From Octal", "From Decimal", "From Morse Code", "Decode text", "Gunzip", "Zlib Inflate", "Raw Inflate",
  "Bzip2 Decompress", "Unzip", "Untar",
]);

/** These undo escapes inside the data. JSON, HTML and URLs need theirs to mean the same thing. */
const ESCAPES = new Set(["URL Decode", "From HTML Entity", "From Quoted Printable", "Unescape Unicode Characters"]);
const HAS_SYNTAX = /^\s*(?:[[{<]|[a-z][a-z\d+.-]*:\/\/)/i;

/** These describe or shorten data that is already decoded. */
const REPORTS = /^(?:Strip|Parse|PEM to|JWK to|Public Key from|From UNIX Timestamp)\b/;

/** True when the steps only undid escapes, so the data is mostly what it was. */
export function onlyUnescapes(recipe: RecipeStep[]): boolean {
  return recipe.every((step) => ESCAPES.has(step.op));
}

function extendsRecipe(longer: Finding, shorter: Finding): boolean {
  const steps = shorter.recipe.length;
  return longer.recipe.length > steps && JSON.stringify(longer.recipe.slice(0, steps)) === JSON.stringify(shorter.recipe);
}

function takesOffLayer(from: Finding, to: Finding): boolean {
  if (!extendsRecipe(to, from) || !makesSense(to)) return false;
  // A few readable bytes also come out of a wrong decoder.
  if (!to.fileType && to.start.length < 8 && !/^[\p{L}\p{N}]+$/u.test(to.start)) return false;
  const last = to.recipe.at(-1)!.op;
  return WHOLE_DATA.has(last) || (ESCAPES.has(last) && !HAS_SYNTAX.test(from.start));
}

/**
 * The data itself. Magic's own favourite can be one step short of it, such as the gzip file
 * or the Base64 text inside Base64, or one step past it, such as JSON without its escapes.
 */
export function innermost(findings: Finding[], from: Finding): Finding {
  const last = from.recipe.at(-1)?.op ?? "";
  const before = findings.find((finding) => (
    finding.recipe.length > 0 && finding.recipe.length === from.recipe.length - 1 && extendsRecipe(from, finding) && makesSense(finding)
  ));
  if (before && (REPORTS.test(last) || (ESCAPES.has(last) && HAS_SYNTAX.test(before.start)))) return innermost(findings, before);
  const inner = findings.find((finding) => takesOffLayer(from, finding));
  return inner ? innermost(findings, inner) : from;
}

function toCandidate({ recipe, start, isText, fileType, language }: Finding): Candidate {
  return {
    recipe,
    ...(isText ? { preview: start } : { previewHex: Buffer.from(start.slice(0, 32), "latin1").toString("hex") }),
    ...(fileType ? { fileType } : {}),
    ...(language ? { language } : {}),
  };
}

/** One per distinct result: Magic reports the same text once for every alphabet that gives it. */
function toCandidates(findings: Finding[], starts = new Set<string>()): { candidates?: Candidate[] } {
  const distinct = findings.filter(({ start }) => !starts.has(start) && starts.add(start));
  return distinct.length > 0 ? { candidates: distinct.slice(0, MAX_CANDIDATES).map(toCandidate) } : {};
}

/** Bake the best finding in full, because a report only holds the first 100 characters. */
export async function present(
  ordered: Finding[],
  best: Finding[],
  bakeRecipe: (recipe: RecipeStep[]) => Promise<EncodedOutput>,
): Promise<Omit<DecodeResult, "note">> {
  for (const finding of best) {
    let result: EncodedOutput;
    try {
      result = await bakeRecipe(finding.recipe);
    } catch (error) {
      // Magic can suggest a step that this server does not run.
      if (error instanceof ChefOperationError || error instanceof ChefInputError) continue;
      throw error;
    }
    return {
      decoded: true,
      recipe: finding.recipe,
      ...result,
      ...(finding.fileType ? { fileType: finding.fileType } : {}),
      ...(finding.language ? { language: finding.language } : {}),
      ...toCandidates(ordered.filter(makesSense), new Set([finding.start])),
    };
  }
  return { decoded: false, ...toCandidates(ordered) };
}

export async function magic(
  input: string,
  options: Partial<MagicSettings> & JobOptions & { inputEncoding?: InputEncoding } = {},
): Promise<DecodeResult> {
  const { inputEncoding = "utf8", timeoutMs, signal } = options;
  const crib = cribPattern(options.crib ?? "");
  const report = await magicReport(input, inputEncoding, {
    depth: options.depth ?? 3,
    intensive: options.intensive ?? false,
    languageSupport: options.languageSupport ?? false,
    crib,
  }, { timeoutMs, signal });
  const findings = readReport(report.output);
  const unchanged = findings.find((finding) => finding.recipe.length === 0);
  const decodings = findings.filter((finding) => finding.recipe.length > 0);
  // Magic has already dropped every result the crib is not in.
  const best = crib ? decodings : decodings.filter(makesSense);
  if (best[0] && !crib) best.unshift(innermost(decodings, best[0]));
  const result = await present(decodings, best, (recipe) => bake(input, recipe, inputEncoding, { signal }));
  if (result.decoded) return crib ? { ...result, matchedCrib: true } : result;

  let note = "Magic recognised no encoding. specialist also forces each decoder and tries XOR and ROT13 keys.";
  if (crib) note = unchanged ? "The crib is already in the input." : "No decoding contains the crib. Try specialist, or leave crib out.";
  else if (decodings.length > 0) note = "Nothing readable came out. candidates fit the input's format but give binary data.";
  return {
    ...result,
    ...(unchanged?.fileType ? { inputFileType: unchanged.fileType } : {}),
    note,
  };
}
