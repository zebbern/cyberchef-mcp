export type InputEncoding = "utf8" | "base64" | "hex";

export type EncodedOutput = {
  output: string;
  encoding: "utf8" | "base64";
  type: string;
  /** The name of the one file that an operation such as Unzip found. */
  fileName?: string;
  /** Set instead of output when it found none or several. */
  files?: { name: string; output: string; encoding: "utf8" | "base64" }[];
};

export type RecipeStep = {
  op: string;
  args?: unknown;
};

/** A step with every argument in place, and what the worker needs to know about its bytes. */
export type ResolvedStep = {
  op: string;
  args: unknown[];
  /** The argument that says whether the operation reads its input as hex or as raw bytes. */
  inputFormatAt?: number;
  /** The operation returns raw bytes in a string, one character per byte. */
  returnsBytes?: true;
  /** HTML is what the caller asked for, so its tags stay. */
  returnsHtml?: true;
};

export type JobRequest =
  | { kind: "bake"; input: string; inputEncoding: InputEncoding; recipe: ResolvedStep[] }
  | {
    kind: "magic";
    input: string;
    inputEncoding: InputEncoding;
    depth: number;
    intensive: boolean;
    languageSupport: boolean;
    crib: string;
  };

export type WorkerJob = JobRequest & { id: number };

/** Which recipe step failed, counted from 1, and the start of what it was given. */
export type StepFailure = {
  step: number;
  of: number;
  op: string;
  received?: string;
};

export type WorkerResponse =
  | { id: number; ok: true; result: EncodedOutput }
  | { id: number; ok: false; message: string; failure?: StepFailure };

export type WorkerControl =
  | { type: "ready" }
  | { type: "ready"; error: string };
