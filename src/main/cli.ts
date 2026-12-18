#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { loadPithConfig, type PithConfigOverrides } from "../infrastructure/config.ts";
import { parseThresholdPreset } from "../shared/thresholds.ts";
import { extractSingleFileOutline } from "../tools/read-outline.ts";
import { dehydrateSingleFile } from "../tools/read-smart.ts";
import { searchWorkspaceSmart } from "../tools/search-smart.ts";
import { PITH_VERSION, startPithMcpStdio } from "./mcp-server.ts";

const CLI_OPTIONS = {
  root: { type: "string" },
  path: { type: "string" },
  intent: { type: "string" },
  threshold: { type: "string" },
  scope: { type: "string" },
  "max-files": { type: "string" },
  "max-depth": { type: "string" },
  "api-url": { type: "string" },
  model: { type: "string" },
  "api-key": { type: "string" },
  concurrency: { type: "string" },
  "cache-dir": { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

function printCliUsage(): void {
  const usage = `pith v${PITH_VERSION} — AST chunking + Jev decision-model code dehydration CLI & MCP

Usage:
  pith mcp [options]                                  Start MCP server over stdio
  pith outline <path> [--max-depth <n>] [options]     Print local AST symbol outline (0 API)
  pith read <path> --intent <text> [options]          Dehydrate a single file
  pith search --intent <text> [options]               Two-stage semantic search & dehydrate
  pith                                                Starts MCP stdio when stdin is piped

Options:
  --root <dir>          Workspace root directory (default: cwd or PITH_WORKSPACE)
  --intent <text>       Specific intent for relevance scoring
  --threshold <preset>  strict | balanced | wide (default: balanced, for read)
  --scope <glob>        Subdirectory or glob filter (for search)
  --max-files <n>       Max candidate files to dehydrate (default: 5, max: 12, for search)
  --max-depth <n>       Max symbol nesting depth 1..5 (default: 3, for outline)
  --api-url <url>       Override Jev endpoint (default: PITH_API_URL)
  --model <name>        Override Jev model (default: PITH_MODEL or jev-latest)
  --concurrency <n>     Concurrent Jev requests 1..20 (default: 15)
  --cache-dir <dir>     Skeleton cache directory (default: ~/.cache/pith)
  -v, --version         Print version
  -h, --help            Print this help message

Environment:
  PITH_API_KEY / TYPESAFE_API_KEY   Bearer token for Jev /v1/systemone
  PITH_API_URL                      Jev endpoint URL
  PITH_MODEL                        Model name (default: jev-latest)
  PITH_WORKSPACE                    Default workspace root`;
  process.stdout.write(`${usage}\n`);
}

async function dispatchCli(argv: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: CLI_OPTIONS,
    allowPositionals: true,
    strict: true,
  });

  if (values.version) {
    process.stdout.write(`pith ${PITH_VERSION}\n`);
    return;
  }

  if (values.help) {
    printCliUsage();
    return;
  }

  const overrides: PithConfigOverrides = {
    workspaceRoot: values.root,
    apiUrl: values["api-url"],
    model: values.model,
    apiKey: values["api-key"],
    cacheDir: values["cache-dir"],
    concurrency: values.concurrency !== undefined ? Number(values.concurrency) : undefined,
  };
  const config = loadPithConfig(overrides);
  const command = positionals[0] ?? null;

  if (command === null) {
    if (!process.stdin.isTTY) {
      startPithMcpStdio(config);
      return;
    }
    printCliUsage();
    return;
  }

  if (command === "mcp") {
    startPithMcpStdio(config);
    return;
  }

  if (command === "outline") {
    const filePath = positionals[1] ?? values.path;
    if (!filePath) {
      throw new Error("Usage: pith outline <path> [--max-depth 3] [--root <dir>]");
    }
    const maxDepth = values["max-depth"] !== undefined ? Number(values["max-depth"]) : undefined;
    const result = await extractSingleFileOutline({ path: filePath, max_depth: maxDepth }, config);
    process.stdout.write(`${result.text}\n`);
    return;
  }

  if (command === "read") {
    const filePath = positionals[1] ?? values.path;
    const intent = values.intent;
    if (!filePath || !intent) {
      throw new Error('Usage: pith read <path> --intent "<intent>" [--threshold strict|balanced|wide]');
    }
    const threshold = parseThresholdPreset(values.threshold);
    const result = await dehydrateSingleFile({ path: filePath, intent, threshold }, config);
    process.stdout.write(`${result.text}\n`);
    return;
  }

  if (command === "search") {
    const intent = values.intent;
    if (!intent) {
      throw new Error('Usage: pith search --intent "<intent>" [--scope "<glob>"] [--max-files 5]');
    }
    const maxFiles = values["max-files"] !== undefined ? Number(values["max-files"]) : undefined;
    const result = await searchWorkspaceSmart(
      { intent, scope: values.scope, max_files: maxFiles },
      config,
    );
    process.stdout.write(`${result.text}\n`);
    return;
  }

  throw new Error(`Unknown command "${command}". Run "pith --help" for usage.`);
}

dispatchCli(process.argv.slice(2)).catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
});
