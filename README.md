# pith

English | [简体中文](README_ZH.md)

Single-binary TypeScript + Bun MCP server and CLI for **agent code dehydration** via universal Tree-sitter CST chunking and TypeSafe Jev decision-model ingress filtering.

`pith` filters large files **before** they enter your coding agent's context window—preserving prefix cache, keeping exact original line numbers, and guaranteeing 100% lossless recall via native `read_file`.

## How It Works

```text
read_smart(path, intent)
  ├─ [0] Short-file bypass (< 12KB && < 350 lines) ──► raw numbered source (0ms, $0)
  ├─ [1] Tree-sitter CST chunking (400+ langs + JSON/YAML/TOML)
  │      └─ breadcrumb stack (Class > Method / $.a.b.c) + PIN imports + adaptive sizing
  ├─ [2] Jev /v1/systemone concurrent noul scoring (bounded pool, graceful degradation)
  └─ [3] Deterministic view assembly + score-ordered output budget (32KB / 48KB)
         └─ PIN / FULL  |  SKELETON (signature + breadcrumb + lines)  |  DROP (omitted symbols)
```

### Example Dehydrated Output

```text
# src/auth/session.ts (typescript, 386 lines | kept 57/386 lines, 85% dehydrated)
# Recall omitted ranges with native read_file("src/auth/session.ts", start_line, end_line)
  1 | import { createHash, randomUUID } from "node:crypto";
  2 | import type { HttpResponse, Logger } from "./shared.ts";
// ... Lines 4-146 omitted (formatBanner1, formatBanner2, ..., +16 more) ...
148 | export class PaymentRetryOrchestrator {
149 |   buildIdempotencyKey(orderId: string, window: string): string {
150 |     return createHash("sha256").update(orderId + ":" + window).digest("hex");
151 |   }
152 | }
180 | export async function refreshToken(id: string) {  // [SKELETON Auth > refreshToken, L178-L210, score=0.52]
// ... Lines 212-386 omitted (buildAnalyticsTag1, buildAnalyticsTag2, ..., +12 more) ...
```

## MCP Tools & Routing Boundaries

| Tool | Cost | When to Use |
| --- | --- | --- |
| `read_outline` | Local / `$0` | Browse a large file's symbol table of contents (`[Lstart-Lend]`) before targeted `read_file` |
| `read_smart` | Jev API (`$0` if short) | Semantic reading of a large source or JSON/YAML/TOML file by intent |
| `search_smart` | Jev API (2-stage) | Cross-file fuzzy semantic localization when `grep` keywords don't match |

> **Native tool boundaries:** Use host-native `read_file` for small files or known line ranges, and `grep` / `ripgrep` for exact identifiers or error literals.

### Tool Parameters

- **`read_outline`**
  - `path` (`string`, required): File path relative to workspace root
  - `max_depth` (`number`, optional): Nesting depth `1..5` (default: `3` for code, `2` for JSON/YAML/TOML)
- **`read_smart`**
  - `path` (`string`, required): File path relative to workspace root
  - `intent` (`string`, required): Specific question, mechanism, or change target
  - `threshold` (`"strict" | "balanced" | "wide"`, optional): Default `"balanced"` (`0.70 / 0.35`; `strict`: `0.80 / 0.50`; `wide`: `0.55 / 0.25`)
- **`search_smart`**
  - `intent` (`string`, required): Business logic, mechanism, or symptom to locate
  - `scope` (`string`, optional): Subdirectory or glob (e.g. `"src/auth/**"`); recommended for large repos (Stage-1 guardrail triggers at `> 200` files with directory drill-down hints)
  - `max_files` (`number`, optional): Max dehydrated files to return (default: `5`, hard cap: `12`)

## Build & Standalone Binary

Requires [Bun](https://bun.sh/) (`>= 1.2`).

```bash
bun install
bun run typecheck   # Strict TypeScript check
bun test            # Unit & MCP protocol tests
bun run build       # Compile standalone binary to ./dist/pith
```

- `./dist/pith` is a self-contained executable with embedded Bun runtime and native Tree-sitter core—copy it anywhere without `node_modules`.
- Tree-sitter language grammars download on demand on first use and are cached locally by `@xberg-io/tree-sitter-language-pack`.

## Environment Variables

| Variable | Description | Default |
| --- | --- | --- |
| `PITH_API_KEY` | Jev API Bearer token (falls back to `TYPESAFE_API_KEY`) | Required (for non-short files) |
| `PITH_API_URL` | Jev System One endpoint URL | `https://api.typesafe.ai/v1/systemone` |
| `PITH_MODEL` | Decision model name | `jev-latest` |
| `PITH_WORKSPACE` | Default workspace root directory | Current working directory |
| `PITH_CONCURRENCY` | Concurrent Jev requests (`1..20`) | `15` |
| `PITH_MAX_CHUNK_CHARS` | Fixed max chars per chunk (unset = adaptive `2400..6400` by file size) | Adaptive |
| `PITH_MAX_OUTPUT_CHARS` | Output char budget (demotes lowest-scoring `FULL` chunks to `SKELETON` when exceeded) | `read_smart` 32000 / `search_smart` 48000 |
| `PITH_TIMEOUT_MS` | Per-request timeout in milliseconds | `30000` |
| `PITH_CACHE_DIR` | Repository skeleton cache directory | `~/.cache/pith` |

## Usage

### MCP (`stdio`) Configuration

Works with Claude Code, Cursor, Windsurf, or any MCP host:

```json
{
  "mcpServers": {
    "pith": {
      "command": "/path/to/pith",
      "args": ["mcp", "--root", "/path/to/your/workspace"],
      "env": {
        "PITH_API_KEY": "your_jev_api_key"
      }
    }
  }
}
```

### CLI

```bash
# Local zero-API symbol outline
./dist/pith outline src/auth/session.ts --max-depth 3

# Single-file dehydrated read
PITH_API_KEY=your_key ./dist/pith read src/auth/session.ts --intent "refresh token rotation" --threshold balanced

# Two-stage semantic search & dehydrate
PITH_API_KEY=your_key ./dist/pith search --intent "webhook signature verification" --scope "src/**" --max-files 5
```

## License

[MIT](LICENSE)
