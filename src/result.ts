import { Buffer } from "node:buffer";
import type { EncodedOutput } from "./protocol.ts";
import { isReadable } from "./text.ts";

/** What an operation returned, as the bytes the next step or the caller gets. */
export type StepResult = {
  type: string;
  bytes: Buffer;
  /** For operations that unpack several files, such as Unzip. bytes is then all of them in a row. */
  files?: { name: string; bytes: Buffer }[];
};

/**
 * CyberChef keeps both text and raw bytes in strings, and writes a string whose characters
 * all fit in one byte as Latin-1. That is right for bytes, and turns "café" into invalid UTF-8.
 */
export function stringBytes(text: string, holdsBytes: boolean): Buffer {
  if (/[^\x00-\xff]/.test(text)) return Buffer.from(text, "utf8");
  const isText = !holdsBytes && (!/[\x80-\xff]/.test(text) || isReadable(text));
  return Buffer.from(text, isText ? "utf8" : "latin1");
}

/**
 * Write out what only the tags say, before they are stripped: which text was added,
 * removed or matched, and where the cells of a table end.
 */
export function htmlMarks(html: string): string {
  return html
    .replace(/<ins>([\s\S]*?)<\/ins>/gi, "{+$1+}")
    .replace(/<del>([\s\S]*?)<\/del>/gi, "[-$1-]")
    .replace(/<(span|b) class=["']hl[12]["'][^>]*>([\s\S]*?)<\/\1>/gi, "[[$2]]")
    .replace(/<\/t[dh]>\s*(?=<t[dh]\b)/gi, "\t")
    .replace(/<\/tr>\s*/gi, "\n");
}

function encode(bytes: Buffer): Pick<EncodedOutput, "output" | "encoding"> {
  try {
    // ignoreBOM keeps a leading byte order mark, so a saved file has every byte.
    return { output: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), encoding: "utf8" };
  } catch {
    return { output: bytes.toString("base64"), encoding: "base64" };
  }
}

export function encodeResult({ type, bytes, files }: StepResult): EncodedOutput {
  if (!files) return { ...encode(bytes), type };
  if (files.length === 1) return { ...encode(files[0]!.bytes), type, fileName: files[0]!.name };
  return { output: "", encoding: "utf8", type, files: files.map((file) => ({ name: file.name, ...encode(file.bytes) })) };
}

/** The start of a result, for an error message. */
export function sample({ bytes }: StepResult): string {
  const { output, encoding } = encode(bytes);
  const start = output.length > 80 ? `${output.slice(0, 80)}...` : output;
  return encoding === "utf8" ? JSON.stringify(start) : `binary data, as base64 ${start}`;
}
