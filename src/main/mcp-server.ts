import pkg from "../../package.json";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
import type { FetchLike } from "../infrastructure/jev-client.ts";
import { HARD_MAX_SEARCH_FILES } from "../shared/thresholds.ts";
import type { PithConfig } from "../shared/types.ts";
import {
  READ_OUTLINE_DESCRIPTION,
  READ_SMART_DESCRIPTION,
  SEARCH_SMART_DESCRIPTION,
} from "../tools/mcp-descriptions.ts";
import { extractSingleFileOutline } from "../tools/read-outline.ts";
import { dehydrateSingleFile } from "../tools/read-smart.ts";
import { searchWorkspaceSmart } from "../tools/search-smart.ts";

export const PITH_VERSION: string = pkg.version;

export function createPithMcpServer(
  config: PithConfig,
  fetchImpl: FetchLike = fetch,
): McpServer {
  const server = new McpServer(
    {
      name: "pith",
      version: PITH_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.registerTool(
    "read_outline",
    {
      description: READ_OUTLINE_DESCRIPTION,
      inputSchema: z.object({
        path: z.string().min(1).describe("File path relative to workspace root"),
        max_depth: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe("Maximum nesting depth for symbols (default: 3, range: 1..5)"),
      }),
    },
    async ({ path, max_depth }) => {
      try {
        const result = await extractSingleFileOutline({ path, max_depth }, config);
        return {
          content: [{ type: "text", text: result.text }],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: "text", text: `read_outline failed: ${message}` }],
        };
      }
    },
  );

  server.registerTool(
    "read_smart",
    {
      description: READ_SMART_DESCRIPTION,
      inputSchema: z.object({
        path: z.string().min(1).describe("File path relative to workspace root"),
        intent: z
          .string()
          .min(1)
          .describe("Specific intent, question, or change target for relevance filtering"),
        threshold: z
          .enum(["strict", "balanced", "wide"])
          .optional()
          .describe("Relevance threshold preset (default: balanced; use wide to avoid missing context)"),
      }),
    },
    async ({ path, intent, threshold }) => {
      try {
        const result = await dehydrateSingleFile(
          { path, intent, threshold },
          config,
          fetchImpl,
        );
        return {
          content: [{ type: "text", text: result.text }],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: "text", text: `read_smart failed: ${message}` }],
        };
      }
    },
  );

  server.registerTool(
    "search_smart",
    {
      description: SEARCH_SMART_DESCRIPTION,
      inputSchema: z.object({
        intent: z
          .string()
          .min(1)
          .describe("Business logic, mechanism, or symptom to locate across files"),
        scope: z
          .string()
          .optional()
          .describe("Optional subdirectory or glob (e.g. 'src/auth/**') to narrow stage-1 scan"),
        max_files: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `Maximum number of dehydrated files to return (default: 5, internal hard cap: ${HARD_MAX_SEARCH_FILES})`,
          ),
      }),
    },
    async ({ intent, scope, max_files }) => {
      try {
        const result = await searchWorkspaceSmart(
          { intent, scope, max_files },
          config,
          fetchImpl,
        );
        return {
          content: [{ type: "text", text: result.text }],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: "text", text: `search_smart failed: ${message}` }],
        };
      }
    },
  );

  return server;
}

export function startPithMcpStdio(config: PithConfig): void {
  serveStdio(() => createPithMcpServer(config), {
    onerror(error) {
      console.error(`[pith:mcp] ${error.message}`);
    },
  });
}
