---
name: pith
description: Use pith's read_outline, read_smart, and search_smart tools (via MCP or CLI) to navigate large source files, large JSON/YAML/TOML configs, and unfamiliar repositories without flooding the context window. Trigger when inspecting files over ~350 lines / 12KB, browsing a file's symbol structure at zero API cost, or locating business logic across files when exact grep keywords fail.
---

# pith — Code Dehydration & Semantic Navigation

Use `pith` to keep context windows lean while preserving 100% lossless recall via exact 1-based line numbers.

## 1. Tool Routing Decision Tree

Pick the cheapest tool that solves the immediate step:

| Situation | Tool to Use |
| --- | --- |
| Small file (`< 12KB` / `< 350` lines) or known exact line range | Host native `read_file(path, start, end)` |
| Known exact identifier, symbol name, or literal error string | Host native `grep` / `ripgrep` |
| Large file, need a zero-cost table of contents & line ranges first | `read_outline(path, max_depth?)` |
| Large source or JSON/YAML/TOML file, reading for a specific intent | `read_smart(path, intent, threshold?)` |
| Unknown file path AND literal `grep` cannot find the mechanism | `search_smart(intent, scope?, max_files?)` |

**Golden rule:** Once `read_outline`, `read_smart`, or `search_smart` gives you exact `[Lstart-Lend]` line numbers, expand them with host-native `read_file(path, start, end)`—do **not** re-run `read_smart` on a range you already located.

## 2. Recommended Workflow

### Large Known File (2-step zero-waste pattern)
1. **Quick structural check (free, ~50ms):** Call `read_outline(path)` (use `max_depth: 1` for giant DTO/model files, `max_depth: 3–4` for deep configs).
   - If the target method/key name is obvious from the outline, jump straight to native `read_file(path, start, end)`.
2. **Semantic dehydration:** If symbol names are abbreviated, unfamiliar, or scattered across hundreds of methods, call `read_smart(path, intent)`.

### Unknown File Across Repository
1. Call `search_smart(intent, scope?)`—**always pass `scope`** (directory prefix or glob like `"src/auth/**"`) when you know the rough module.
2. If `search_smart` returns a `search_smart guardrail` (> 200 files), pick the most relevant subdirectory from its printed directory buckets and re-run with `scope`.
3. Inspect the returned dehydrated views and use native `read_file` on any `[SKELETON ...]` or `omitted` range you need verbatim.

## 3. Writing High-Signal `intent` Prompts

Relevance scoring is stateless per chunk, so specificity directly controls recall and dehydration ratio:

- **Good:** `"payment idempotency key generation and retry backoff loop"`
- **Good:** `"SQL query and input validation for soil pollution enterprise lookup"`
- **Bad:** `"understand this file"` or `"check bugs"` (too vague; keeps unrelated code or misses subtle logic)

## 4. Threshold & Budget Playbook

- **`threshold: "balanced"`** (default, `0.70 / 0.35`): Best starting point for most files.
- **`threshold: "wide"`** (`0.55 / 0.25`): Switch to `"wide"` if an `// ... Lines X-Y omitted (foo, bar) ...` fold mentions a symbol that looks relevant, or when investigating subtle side effects.
- **`threshold: "strict"`** (`0.80 / 0.50`): Switch to `"strict"` on repetitive multi-version files (e.g. copy-pasted yearly handlers) when `"balanced"` keeps too many similar blocks.
- **Handling `# BUDGET:` or `# WARNING:` headers:**
  - `# BUDGET: demoted N FULL chunk(s) to SKELETON ...` means the file exceeded the output char budget (`32KB` / `48KB`); demoted blocks are marked `score=0.xx, budget`. Read their signatures and call native `read_file` if you need their bodies.
  - `# WARNING: N chunk(s) degraded to SKELETON ...` means an isolated transient API error occurred; inspect the `degraded` skeleton line and expand with `read_file` if relevant.

## 5. CLI Fallback (When MCP Is Unavailable)

```bash
# Zero-API local outline
pith outline <path> [--max-depth 3] [--root <dir>]

# Single-file semantic dehydration (requires PITH_API_KEY)
pith read <path> --intent "<specific intent>" [--threshold balanced|strict|wide] [--root <dir>]

# Two-stage semantic search (requires PITH_API_KEY)
pith search --intent "<specific intent>" [--scope "src/**"] [--max-files 5] [--root <dir>]
```
