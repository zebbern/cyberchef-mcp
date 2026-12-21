import type { StepFailure } from "./protocol.ts";

/** The request itself is wrong, so running it again on another file would fail too. */
export class ChefInputError extends Error {
  override name = "ChefInputError";
}

/** A CyberChef operation rejected its input. */
export class ChefOperationError extends Error {
  override name = "ChefOperationError";
  readonly detail: string;

  constructor(detail: string, failure?: StepFailure) {
    super(failure ? describeFailure(detail, failure) : detail);
    this.detail = detail;
  }
}

function describeFailure(detail: string, { step, of, op, received }: StepFailure): string {
  const where = of > 1 ? `Step ${step} of ${of} (${op})` : op;
  const reason = `${where} failed: ${detail.trim().replace(/\.$/, "")}.`;
  return received === undefined ? reason : `${reason} Step ${step - 1} gave it: ${received}`;
}

/** The worker could not load CyberChef, or it died while running a job. */
export class ChefWorkerError extends Error {
  override name = "ChefWorkerError";
}

/** The worker was stopped because the tool timeout elapsed. */
export class ChefTimeoutError extends Error {
  override name = "ChefTimeoutError";
  readonly workerTerminated = true;

  constructor(timeoutMs: number) {
    super(`CyberChef worker timed out after ${timeoutMs}ms and was terminated.`);
  }
}

/** The client cancelled the call or disconnected. */
export class ChefCancelledError extends Error {
  override name = "ChefCancelledError";

  constructor() {
    super("The call was cancelled.");
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
