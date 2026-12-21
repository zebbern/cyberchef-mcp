/** Caller-facing failure: unknown name, excluded operation, or network switch. */
export class ChefInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChefInputError";
  }
}

/** The worker could not load CyberChef, or it died while running a job. */
export class ChefWorkerError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ChefWorkerError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The worker was stopped because the tool timeout elapsed. */
export class ChefTimeoutError extends Error {
  readonly workerTerminated = true;

  constructor(timeoutMs: number) {
    super(`CyberChef worker timed out after ${timeoutMs}ms and was terminated.`);
    this.name = "ChefTimeoutError";
  }
}
