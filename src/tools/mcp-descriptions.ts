export const READ_OUTLINE_CLI_USAGE = "pith outline <path> --root <dir> [--max-depth <n>]";
export const READ_SMART_CLI_USAGE =
  'pith read <path> --root <dir> --intent "<intent>" [--threshold strict|balanced|wide]';
export const SEARCH_SMART_CLI_USAGE =
  'pith search --root <dir> --intent "<intent>" [--scope "<glob>"] [--max-files <n>]';

export const PITH_MCP_INSTRUCTIONS = [
  "pith MCP tools are confined to the configured workspace root.",
  "To inspect files or repositories outside the current workspace, run the pith CLI directly in a shell with --root <dir>:",
  `- ${READ_OUTLINE_CLI_USAGE}`,
  `- ${READ_SMART_CLI_USAGE}`,
  `- ${SEARCH_SMART_CLI_USAGE}`,
].join("\n");

export const READ_OUTLINE_DESCRIPTION = [
  "Extract a local, zero-latency, zero-API-cost structural symbol outline (classes, methods, functions, interfaces, enums, or JSON/YAML/TOML top-level keys) with exact 1-based [Lstart-Lend] line ranges.",
  "ROUTING BOUNDARIES:",
  "- Use read_outline first when you know a large file's path and want a fast table of contents to pick exact line ranges for native read_file(path, start, end).",
  "- Use read_smart when you want semantic relevance filtering over the file body by intent.",
  "- Use native grep / ripgrep when you already know an exact symbol name or error literal.",
  "- Use search_smart when you do not know which file holds the logic.",
  `CLI (outside workspace): ${READ_OUTLINE_CLI_USAGE}`,
].join("\n");

export const READ_SMART_DESCRIPTION = [
  "Read a large source file or large structured data file (JSON/YAML/TOML) through AST chunking and decision-model ingress filtering.",
  "Returns a dehydrated view with exact original line numbers: high-relevance chunks and imports/package headers are kept in FULL, medium-relevance chunks are shown as SKELETON signatures with breadcrumb and line ranges, and low-relevance chunks are folded into omitted ranges listing symbol names.",
  "ROUTING BOUNDARIES:",
  "- Use native read_file instead for small files (< 12KB / < 350 lines) or when you already know exact line numbers to inspect.",
  "- Use read_outline instead when you only need a zero-cost symbol table of contents with line ranges.",
  "- Use native grep / ripgrep instead when searching for exact variable names, identifiers, or literal error strings.",
  "- Use read_smart for semantic reading of large files or large JSON/config files when you have a specific intent.",
  "- Use search_smart for fuzzy cross-file semantic localization when you do not know which file holds the logic.",
  "Note: Short files (< 12KB and < 350 lines) automatically bypass scoring and return full numbered text at zero latency.",
  `CLI (outside workspace): ${READ_SMART_CLI_USAGE}`,
].join("\n");

export const SEARCH_SMART_DESCRIPTION = [
  "Locate and read relevant code across the repository using a two-stage semantic funnel: mtime-cached static file skeletons are screened first, then top candidate files are concurrently dehydrated with exact line numbers.",
  "ROUTING BOUNDARIES:",
  "- Use native grep / ripgrep instead when you know an exact symbol name, identifier, or error literal.",
  "- Use native read_file instead for small files or known exact line ranges.",
  "- Use read_outline or read_smart instead when you already know the target file path.",
  "- Use search_smart ONLY for cross-file fuzzy localization when you know the business logic, mechanism, or symptom but not the file path. Pass `scope` (directory or glob) whenever possible to narrow stage-1 scanning.",
  `CLI (outside workspace): ${SEARCH_SMART_CLI_USAGE}`,
].join("\n");
