import { choicesOf, type ChefArg } from "./arguments.ts";
import { plainText } from "./text.ts";

export type SearchEntry = {
  name: string;
  description: string;
  args: ChefArg[];
};

type Indexed = {
  name: string;
  nameWords: string[];
  otherWords: Set<string>;
};

/** Words people use that CyberChef names differently. */
const SYNONYMS: Record<string, string[]> = {
  decode: ["from", "parse", "unescape", "decompress"],
  parse: ["decode"],
  escape: ["encode"],
  unescape: ["decode"],
  decoder: ["decode", "from"],
  encode: ["to", "escape"],
  encoder: ["encode", "to"],
  encrypt: ["encode"],
  decrypt: ["decode"],
  unzip: ["gunzip", "decompress"],
  ungzip: ["gunzip"],
  compress: ["gzip", "zip"],
  decompress: ["gunzip", "unzip", "inflate"],
  inflate: ["decompress"],
  deflate: ["compress"],
  percent: ["url"],
  uri: ["url"],
  url: ["uri"],
  b64: ["base64"],
  "3des": ["triple"],
  tripledes: ["triple"],
  regex: ["regular"],
  regexp: ["regular"],
  identify: ["analyse", "detect"],
  detect: ["analyse", "identify"],
  analyze: ["analyse"],
  analysis: ["analyse", "distribution"],
  substitute: ["replace"],
  extract: ["regular"],
  epoch: ["unix"],
  beautify: ["pretty", "format"],
  prettify: ["beautify"],
  pretty: ["beautify"],
  format: ["beautify"],
  checksum: ["crc", "hash"],
  uppercase: ["upper"],
  lowercase: ["lower"],
  caesar: ["rot13"],
  sha224: ["sha2"],
  sha256: ["sha2"],
  sha384: ["sha2"],
  sha512: ["sha2"],
};

const FILLER = new Set(["a", "an", "the", "of", "in", "into", "using", "with", "for", "and", "or", "as", "convert", "string", "data", "my", "how", "operation"]);
const PLAIN = new Set(["text", "string", "ascii", "plain", "plaintext", "bytes", "raw", "utf8"]);

/** SHA-256 is searched as sha256, sha and 256. */
function words(text: string): string[] {
  const lower = text.toLowerCase();
  const split = lower.match(/[\p{L}\p{N}]+/gu) ?? [];
  const joined = (lower.match(/[\p{L}\p{N}]+(?:[-/][\p{L}\p{N}]+)+/gu) ?? []).map((word) => word.replace(/[-/]/g, ""));
  return [...split, ...joined];
}

export function buildIndex(entries: SearchEntry[]): Indexed[] {
  return entries.map(({ name, description, args }) => ({
    name,
    nameWords: words(name),
    otherWords: new Set(words([
      plainText(description, 4_000),
      ...args.flatMap((arg) => [arg.name ?? "", ...choicesOf(arg.value).map((choice) => choice.label)]),
    ].join(" "))),
  }));
}

function wordScore(entry: Indexed, word: string): number {
  if (entry.nameWords.includes(word)) return 10;
  if (word.length >= 3 && entry.nameWords.some((candidate) => candidate.startsWith(word))) return 6;
  if (word.length >= 3 && entry.nameWords.some((candidate) => candidate.includes(word))) return 4;
  // aes256 is AES with a key size.
  if (entry.nameWords.some((candidate) => candidate.length >= 3 && word.startsWith(candidate))) return 3;
  if (entry.otherWords.has(word)) return 2;
  if (word.length >= 4 && [...entry.otherWords].some((candidate) => candidate.startsWith(word))) return 1;
  return 0;
}

function termScore(entry: Indexed, term: string): number {
  const synonyms = (SYNONYMS[term] ?? []).map((word) => (entry.nameWords.includes(word) ? 8 : 0));
  return Math.max(wordScore(entry, term), ...synonyms);
}

/** Matching one more word of the query counts for more than matching a word better. */
const PER_WORD = 6;

/** Names of matching operations, best first. */
export function rank(index: Indexed[], query: string, allowed?: Set<string>): string[] {
  const asked = words(query);
  if (asked.length === 0) return [];
  const phrase = asked.join(" ");

  // "hex to text" means From Hex, and "hex to base64" means From Hex then To Base64.
  const conversion = /^\s*(.+?)\s+(?:to|into|2)\s+(.+?)\s*$/i.exec(query);
  const source = conversion ? words(conversion[1]!).filter((word) => !PLAIN.has(word)).join(" ") : "";
  const target = conversion ? words(conversion[2]!).filter((word) => !PLAIN.has(word)).join(" ") : "";
  const wanted = new Set([source && `from ${source}`, target && `to ${target}`].filter(Boolean));

  // "epoch to date" means From UNIX Timestamp.
  const started = (SYNONYMS[source] ?? []).map((word) => `from ${word} `);

  let terms = asked.filter((word) => !FILLER.has(word));
  if (conversion) terms = terms.filter((word) => word !== "to" && word !== "from" && !PLAIN.has(word));
  if (terms.length === 0) terms = asked;

  const scored = index.flatMap((entry) => {
    if (allowed && !allowed.has(entry.name)) return [];
    const found = terms.map((term) => {
      const score = termScore(entry, term);
      // "encode text as base64" and "replace text" are not about text.
      return score === 0 || PLAIN.has(term) ? score / 4 : score + PER_WORD;
    });
    if (found.every((score) => score === 0)) return [];
    const name = entry.nameWords.join(" ");
    const bonus = (name === phrase ? 100 : 0)
      + (wanted.has(name) ? 50 : 0)
      + (started.some((start) => name.startsWith(start)) ? 10 : 0)
      + (name.includes(phrase) ? 5 : 0);
    return [{ name: entry.name, score: found.reduce((sum, score) => sum + score, bonus) }];
  });
  const best = Math.max(0, ...scored.map((entry) => entry.score));
  return scored
    // An exact name does not make the other good matches worse.
    .filter((entry) => entry.score >= 50 || entry.score > Math.min(best, 16 * terms.length) / 2)
    .sort((left, right) => right.score - left.score
      || left.name.length - right.name.length
      || left.name.localeCompare(right.name))
    .map((entry) => entry.name);
}
