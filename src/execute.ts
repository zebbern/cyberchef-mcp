import { Worker } from "node:worker_threads";
import { resolveRecipe } from "./catalog.ts";
import { ChefCancelledError, ChefOperationError, ChefTimeoutError, ChefWorkerError, errorMessage } from "./errors.ts";
import type {
  EncodedOutput,
  InputEncoding,
  JobRequest,
  RecipeStep,
  WorkerControl,
  WorkerJob,
  WorkerResponse,
} from "./protocol.ts";
import { positiveEnv } from "./settings.ts";

const LOAD_TIMEOUT_MS = 180_000;

export type JobOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
};

type Job = {
  request: JobRequest;
  timeoutMs: number;
  /** Why the worker is being stopped, so its exit can be reported as that. */
  stopReason?: Error;
  settle: (outcome: EncodedOutput | Error) => void;
};

let worker: Worker | null = null;
let ready = false;
let running: { id: number; job: Job } | null = null;
let queue: Job[] = [];
let seq = 0;
let loadTimer: ReturnType<typeof setTimeout> | null = null;
let lastExit: { threadId: number; code: number } | null = null;

export function bakeTimeoutMs(): number {
  return positiveEnv("CYBERCHEF_TIMEOUT_MS", 30_000);
}

export function magicTimeoutMs(): number {
  return positiveEnv("CYBERCHEF_MAGIC_TIMEOUT_MS", 60_000);
}

export function workerThreadId(): number | null {
  return worker?.threadId ?? null;
}

export function lastWorkerExit(): { threadId: number; code: number } | null {
  return lastExit;
}

function takeRunning(): Job | undefined {
  const job = running?.job;
  running = null;
  return job;
}

function failAll(error: Error) {
  const jobs = queue;
  queue = [];
  const current = takeRunning();
  for (const job of current ? [current, ...jobs] : jobs) job.settle(error);
}

function clearLoadTimer() {
  if (loadTimer) clearTimeout(loadTimer);
  loadTimer = null;
}

function onMessage(message: WorkerResponse | WorkerControl) {
  if ("type" in message) {
    clearLoadTimer();
    if ("error" in message) {
      failAll(new ChefWorkerError(`CyberChef did not load: ${message.error}`));
      void worker?.terminate();
      return;
    }
    ready = true;
    kick();
    return;
  }
  if (message.id !== running?.id) return;
  const job = takeRunning();
  job?.settle(message.ok ? message.result : new ChefOperationError(message.message, message.failure));
  kick();
}

function onExit(exited: Worker, threadId: number, code: number) {
  lastExit = { threadId, code };
  // A replacement may already be running, and this exit is not about its job.
  if (worker !== null && worker !== exited) return;
  worker = null;
  ready = false;
  clearLoadTimer();
  const job = takeRunning();
  job?.settle(job.stopReason
    ?? new ChefWorkerError(`CyberChef worker exited with code ${code} before the operation finished.`));
  kick();
}

function spawn() {
  const workerFile = import.meta.url.endsWith(".js") ? "./worker.js" : "./worker.ts";
  const created = new Worker(new URL(workerFile, import.meta.url));
  const threadId = created.threadId;
  worker = created;
  ready = false;
  created.on("message", onMessage);
  created.on("error", (error) => {
    ready = false;
    failAll(new ChefWorkerError(`CyberChef worker failed: ${errorMessage(error)}`, { cause: error }));
    void created.terminate();
  });
  created.on("exit", (code) => onExit(created, threadId, code));
  // Adding a message listener refs the worker again, so unref comes last. Without
  // it an idle worker keeps the server running after its client disconnects.
  created.unref();
  loadTimer = setTimeout(() => {
    failAll(new ChefWorkerError("CyberChef worker did not finish loading."));
    void created.terminate();
  }, LOAD_TIMEOUT_MS);
}

function stopRunning(job: Job, reason: Error) {
  // The exit handler settles the job, after the thread is really gone. A job that
  // finishes in the meantime must not hand this worker the next one.
  job.stopReason ??= reason;
  ready = false;
  void worker?.terminate();
}

function kick() {
  if (running || queue.length === 0) return;
  if (!worker) spawn();
  if (!ready || !worker) return;
  const job = queue.shift()!;
  running = { id: ++seq, job };
  const timer = setTimeout(() => stopRunning(job, new ChefTimeoutError(job.timeoutMs)), job.timeoutMs);
  const settle = job.settle;
  job.settle = (outcome) => {
    clearTimeout(timer);
    settle(outcome);
  };
  worker.postMessage({ ...job.request, id: running.id } satisfies WorkerJob);
}

function enqueue(request: JobRequest, timeoutMs: number, signal?: AbortSignal): Promise<EncodedOutput> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ChefCancelledError());
      return;
    }
    const cancel = () => {
      if (running?.job === job) {
        stopRunning(job, new ChefCancelledError());
        return;
      }
      queue = queue.filter((queued) => queued !== job);
      job.settle(new ChefCancelledError());
    };
    const job: Job = {
      request,
      timeoutMs,
      settle: (outcome) => {
        signal?.removeEventListener("abort", cancel);
        if (outcome instanceof Error) reject(outcome);
        else resolve(outcome);
      },
    };
    signal?.addEventListener("abort", cancel, { once: true });
    queue.push(job);
    kick();
  });
}

export async function bake(
  input: string,
  recipe: RecipeStep[],
  inputEncoding: InputEncoding = "utf8",
  options: JobOptions = {},
): Promise<EncodedOutput> {
  return enqueue(
    { kind: "bake", input, inputEncoding, recipe: resolveRecipe(recipe) },
    options.timeoutMs ?? bakeTimeoutMs(),
    options.signal,
  );
}

export async function runOperation(
  name: string,
  input: string,
  inputEncoding: InputEncoding = "utf8",
  args?: unknown,
  options: JobOptions = {},
): Promise<EncodedOutput> {
  return bake(input, [{ op: name, args }], inputEncoding, options);
}

export type MagicSettings = {
  depth: number;
  intensive: boolean;
  languageSupport: boolean;
  crib: string;
};

/** CyberChef's own Magic report, as JSON text. */
export async function magicReport(
  input: string,
  inputEncoding: InputEncoding,
  settings: MagicSettings,
  options: JobOptions = {},
): Promise<EncodedOutput> {
  return enqueue(
    { kind: "magic", input, inputEncoding, ...settings },
    options.timeoutMs ?? magicTimeoutMs(),
    options.signal,
  );
}

export async function shutdownWorkers(): Promise<void> {
  const current = worker;
  worker = null;
  ready = false;
  clearLoadTimer();
  failAll(new ChefWorkerError("CyberChef worker was shut down."));
  if (current) await current.terminate();
}
