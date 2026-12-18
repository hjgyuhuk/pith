---
name: state
description: Current work state — focus, verified progress, blockers/unverified hypotheses, temporary guardrails for the active task, and next steps. Written as a handoff for the next session. Keep under ~100 lines: promote durable lessons to DECISIONS.md, delete superseded progress and expired guardrails.
---

# Now
- Focus: Initial v0.1.0 release preparation complete; repository initialized on `main` (`235bdd7`) and ready for GitHub publication or follow-up enhancements.
- Primary entrypoints: `src/main/cli.ts`, `src/main/mcp-server.ts`, `src/main/build.ts`, `src/tools/read-outline.ts`, `src/tools/read-smart.ts`, `src/tools/search-smart.ts`.

# Progress
- [Done] Core pipeline implemented: Tree-sitter CST chunker (`src/chunk/cst-chunker.ts`), deterministic view assembler + score-ordered output budget (`src/dehydrate/view-assembler.ts`), `mtime`-cached repo skeleton index (`src/skeleton/repo-skeleton-index.ts`), Jev `/v1/systemone` client (`src/infrastructure/jev-client.ts`), and MCP/CLI entrypoints — verified by `bun run typecheck` (0 errors) and `bun test` (26/26 pass across 5 test files).
- [Done] Standalone & cross-platform single binaries compiled and format-verified via `bun run build:all`: `dist/pith-darwin-arm64` (Mach-O arm64, 91 MB), `dist/pith-linux-x64` (ELF x86-64, 113 MB), `dist/pith-windows-x64.exe` (PE32+ x86-64, 118 MB).
- [Done] Live end-to-end verification against Jev `jev-latest` completed on both synthetic fixtures and a real ~388-file enterprise codebase (up to 9,649 lines / 503KB): 100% ground-truth recall across tested single-file and 115-file scoped search cases, real MCP `stdio` client loop verified on standalone binary.
- [Done] Public documentation & agent skill created and committed: `README.md` (EN), `README_ZH.md` (ZH), `SKILL.md`, `LICENSE` (MIT).

# Active Guardrails
- `test/` is gitignored and reserved for local/private benchmark fixtures; never commit files under `test/` or `dist/`.

# Next
- Optional: Simplify MCP config examples in `README.md` / `README_ZH.md` to omit `--root` by default (noting `--root` is only needed for global desktop hosts that do not pass project `cwd`).
- Optional: Publish repository and attach `dist/pith-*` binaries to a GitHub Release when ready.
