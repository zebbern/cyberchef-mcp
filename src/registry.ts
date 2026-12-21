import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { describeArgs } from "./arguments.ts";
import {
  availabilityFor,
  requireCategory,
  requireOperation,
  toolNameFor,
  usesNetwork,
  type Operation,
} from "./catalog.ts";
import { runOperation } from "./execute.ts";
import { runAcrossInput, type InputSpec } from "./files.ts";
import { operationInputShape } from "./schema.ts";
import { plainText } from "./text.ts";
import { progressFor, respond } from "./tool.ts";

type MountedTool = {
  toolName: string;
  registration: RegisteredTool;
  /** The category or operation requests that mounted it. It stays until all are undone. */
  reasons: Set<string>;
};

export function createToolRegistry(server: McpServer) {
  const mounted = new Map<string, MountedTool>();

  function register(operation: Operation, toolName: string): RegisteredTool {
    const { available, unavailableReason } = availabilityFor(operation);
    const defaults = new Map(describeArgs(operation.args).map((arg) => [arg.name, JSON.stringify(arg.default)]));
    return server.registerTool(
      toolName,
      {
        title: operation.name,
        description: `${operation.name} (${operation.category}). ${plainText(operation.description, 180)}${available ? "" : ` Unavailable: ${unavailableReason}`}`,
        inputSchema: z.object(operationInputShape(operation.args)).strict(),
        annotations: {
          title: operation.name,
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: usesNetwork(operation),
        },
      },
      (fields, extra) => respond(() => {
        const { input, inputEncoding, inputPath, outputPath, overwrite, ...rest } = fields as InputSpec & Record<string, unknown>;
        // The schema fills in every default. Only what the caller changed may switch a preset off.
        const args = Object.fromEntries(Object.entries(rest).filter(([name, value]) => JSON.stringify(value) !== defaults.get(name)));
        return runAcrossInput(
          { input, inputEncoding, inputPath, outputPath, overwrite, signal: extra.signal, onProgress: progressFor(extra) },
          (data, encoding) => runOperation(operation.name, data, encoding, args, { signal: extra.signal }),
        );
      }),
    );
  }

  function mount(operation: Operation, reason: string): string {
    const existing = mounted.get(operation.name);
    if (existing) {
      existing.reasons.add(reason);
      return existing.toolName;
    }
    const toolName = toolNameFor(operation.name);
    mounted.set(operation.name, { toolName, registration: register(operation, toolName), reasons: new Set([reason]) });
    return toolName;
  }

  function unmount(operation: Operation, reason: string): string[] {
    const existing = mounted.get(operation.name);
    if (!existing) return [];
    existing.reasons.delete(reason);
    if (existing.reasons.size > 0) return [];
    existing.registration.remove();
    mounted.delete(operation.name);
    return [existing.toolName];
  }

  return {
    enableCategory(name: string): string[] {
      const category = requireCategory(name);
      return category.operations.map((operation) => mount(operation, `category:${category.name}`));
    },
    disableCategory(name: string): string[] {
      const category = requireCategory(name);
      return category.operations.flatMap((operation) => unmount(operation, `category:${category.name}`));
    },
    enableOperations(names: string[]): string[] {
      return names.map(requireOperation).map((operation) => mount(operation, "operation"));
    },
    disableOperations(names: string[]): string[] {
      return names.map(requireOperation).flatMap((operation) => unmount(operation, "operation"));
    },
  };
}
