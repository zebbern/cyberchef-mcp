import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  ChefCancelledError,
  ChefInputError,
  ChefOperationError,
  ChefTimeoutError,
  errorMessage,
} from "./errors.ts";
import type { Progress } from "./files.ts";

export type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

const EXPECTED = [ChefInputError, ChefOperationError, ChefTimeoutError, ChefCancelledError];

export async function respond(run: () => unknown): Promise<CallToolResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await run()) }] };
  } catch (error) {
    if (!EXPECTED.some((kind) => error instanceof kind)) console.error(error);
    return { isError: true, content: [{ type: "text", text: errorMessage(error) }] };
  }
}

/** Progress also keeps clients that give up after a quiet minute from doing so. */
export function progressFor(extra: ToolExtra): Progress | undefined {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) return undefined;
  return (progress, total, message) => {
    extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken, progress, total, message },
    }).catch(() => {
      // The client went away. Its abort signal stops the work.
    });
  };
}
