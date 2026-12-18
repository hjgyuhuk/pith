---
name: context
description: Static facts of this project — goal, global invariants, and environment boundaries valid for months. Update only when a durable fact changes. Never add tasks, progress, temporary rules, or file/line locations here.
---

# Goal
- Build `pith`, a single-binary TypeScript + Bun MCP (`stdio`) server and CLI that dehydrates large source and structured data files **before** they enter an AI coding agent's context window (Ingress Filtering).
- Expose three complementary tools with explicit routing boundaries: `read_outline` (local, zero-API AST symbol outline), `read_smart` (single-file AST chunking + decision-model scoring + deterministic dehydration), and `search_smart` (two-stage mtime-cached repository funnel).

# Invariants
- **Stateless ingress filtering & zero prefix-cache disruption**: Filtering happens exclusively on tool output before it enters agent context; conversation history is never mutated.
- **100% lossless reversibility**: Original files remain untouched on disk; all dehydrated and outline views preserve exact 1-based original line numbers so host-native `read_file` can recall any `SKELETON` or `omitted` range verbatim. Non-empty gaps between chunks are never silently dropped.
- **Short-file circuit breaker**: Files `< 12KB` and `< 350` lines bypass chunking and API scoring completely (zero latency, zero API cost).
- **Workspace containment & safety**: File access must stay within the configured workspace root after `realpath` resolution (blocking both lexical `..` traversal and escaping symlinks), reject binary files (NUL byte probe), and enforce readable file size caps.
- **Bounded concurrency & explicit errors**: Every batch scoring call must stay strictly within `PITH_CONCURRENCY` (`1..20`) without cross-file multiplication; authentication (`401`/`403`) and malformed responses fail fast and abort in-flight workers; isolated transient failures degrade explicitly to `SKELETON` with header warnings rather than silently dropping code.
- **Clean stdio transport**: In MCP mode, `stdout` is strictly reserved for JSON-RPC frames; all diagnostic logs go to `stderr`.
- **No secrets in repository**: API keys are injected only via environment variables (`PITH_API_KEY` or `TYPESAFE_API_KEY`).

# Environment & Boundaries
- **Runtime & Build**: TypeScript + Bun (`>= 1.2`), compiled to standalone single executables via `Bun.build({ compile })`.
- **Core Dependencies**: `@modelcontextprotocol/server` v2, `zod` v4, `@xberg-io/tree-sitter-language-pack` (N-API Rust core; grammars download on demand on first use and cache locally), `ignore`.
- **Decision Model API**: TypeSafe Jev `POST /v1/systemone` (`noul` binary classification probability in `[0.0, 1.0]`, default model `jev-latest`).
- **Verification Commands**:
  - `bun run typecheck` — TypeScript strict type checking (`tsc --noEmit`)
  - `bun test` — Unit, integration, and in-process MCP protocol tests
  - `bun run build` — Compile host standalone binary to `dist/pith` (or `dist/pith.exe`)
  - `bun run build:all` — Cross-compile `darwin-arm64`, `linux-x64`, and `windows-x64` binaries into `dist/`
- **Supported Native Binary Targets**: Platforms shipped with prebuilt `.node` addons in `@xberg-io/tree-sitter-language-pack` (`darwin-arm64`, `linux-x64`, `linux-arm64`, `windows-x64`, `windows-arm64`; `darwin-x64` is not shipped upstream).
