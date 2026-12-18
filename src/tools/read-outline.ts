import type { Node, StructureItem, StructureKind } from "@xberg-io/tree-sitter-language-pack";
import { splitSourceLines } from "../chunk/cst-chunker.ts";
import {
  detectSourceLanguage,
  extractFileStructure,
  parseSourceTree,
} from "../infrastructure/treesitter-pack.ts";
import { readWorkspaceTextFile, resolveSafeWorkspacePath } from "../infrastructure/workspace-fs.ts";
import type { PithConfig } from "../shared/types.ts";

const DATA_OUTLINE_LANGUAGES = new Set(["json", "jsonc", "json5", "yaml", "toml"]);
const DEFAULT_CODE_OUTLINE_DEPTH = 3;
const DEFAULT_DATA_OUTLINE_DEPTH = 2;
const MAX_OUTLINE_DEPTH = 5;
const MAX_OUTLINE_ITEMS = 400;

export interface ReadOutlineInput {
  readonly path: string;
  readonly max_depth?: number;
}

export interface ReadOutlineOutput {
  readonly text: string;
  readonly totalLines: number;
  readonly symbolCount: number;
}

interface OutlineAccumulator {
  readonly lines: string[];
  symbolCount: number;
  truncated: boolean;
}

function clampOutlineDepth(requested: number | undefined, defaultDepth: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return defaultDepth;
  }
  return Math.max(1, Math.min(MAX_OUTLINE_DEPTH, Math.floor(requested)));
}

function formatStructureKind(kind?: StructureKind): string {
  if (!kind) return "Symbol";
  if (kind.type === "Other") return kind.other;
  return kind.type;
}

function pushOutlineLine(acc: OutlineAccumulator, line: string): boolean {
  if (acc.lines.length >= MAX_OUTLINE_ITEMS) {
    acc.truncated = true;
    return false;
  }
  acc.lines.push(line);
  acc.symbolCount++;
  return true;
}

function renderStructureItems(
  items: readonly StructureItem[],
  depth: number,
  maxDepth: number,
  acc: OutlineAccumulator,
): void {
  const indent = "  ".repeat(depth);

  for (const item of items) {
    const startLine = item.span?.startLine !== undefined ? item.span.startLine + 1 : 1;
    const endLine = item.span?.endLine !== undefined ? item.span.endLine + 1 : startLine;
    const kind = formatStructureKind(item.kind);
    const sig = (item.signature ?? item.name ?? "(anonymous)").replace(/\s+/g, " ").trim();
    if (!pushOutlineLine(acc, `${indent}[L${startLine}-L${endLine}] ${kind}: ${sig}`)) {
      return;
    }

    if (depth + 1 < maxDepth && item.children && item.children.length > 0) {
      renderStructureItems(item.children, depth + 1, maxDepth, acc);
      if (acc.truncated) return;
    }
  }
}

function stripKeyQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function sliceNodeText(buffer: Buffer, node: Node): string {
  return buffer.subarray(node.startByte(), node.endByte()).toString("utf8");
}

function computeNodeEndLine(node: Node): number {
  const startRow = node.startPosition().row;
  const endPos = node.endPosition();
  const rawEnd = endPos.column === 0 && endPos.row > startRow ? endPos.row : endPos.row + 1;
  return Math.max(startRow + 1, rawEnd);
}

function collectDataKeyOutline(
  node: Node,
  buffer: Buffer,
  depth: number,
  maxDepth: number,
  acc: OutlineAccumulator,
): void {
  if (acc.truncated || depth >= maxDepth) return;
  const kind = node.kind();

  // TOML [section] and [[array_of_tables]] headers
  if (kind === "table" || kind === "table_array_element") {
    const headerNode = node.namedChild(0);
    if (headerNode) {
      const sectionName = stripKeyQuotes(sliceNodeText(buffer, headerNode));
      const label = kind === "table_array_element" ? `[[${sectionName}]]` : `[${sectionName}]`;
      const startLine = node.startPosition().row + 1;
      const endLine = computeNodeEndLine(node);
      const indent = "  ".repeat(depth);
      if (!pushOutlineLine(acc, `${indent}[L${startLine}-L${endLine}] ${label}`)) {
        return;
      }
      if (depth + 1 < maxDepth) {
        const childCount = node.namedChildCount();
        for (let i = 1; i < childCount; i++) {
          const child = node.namedChild(i);
          if (!child) continue;
          collectDataKeyOutline(child, buffer, depth + 1, maxDepth, acc);
          if (acc.truncated) return;
        }
      }
      return;
    }
  }

  // JSON / YAML / TOML key-value pairs
  if (kind === "pair" || kind === "block_mapping_pair" || kind === "flow_pair") {
    const keyNode = node.childByFieldName("key") ?? node.namedChild(0);
    const valNode = node.childByFieldName("value") ?? node.namedChild(1);
    if (keyNode) {
      const keyName = stripKeyQuotes(sliceNodeText(buffer, keyNode));
      const startLine = node.startPosition().row + 1;
      const endLine = computeNodeEndLine(node);
      const indent = "  ".repeat(depth);
      if (!pushOutlineLine(acc, `${indent}[L${startLine}-L${endLine}] ${keyName}`)) {
        return;
      }
      if (valNode && depth + 1 < maxDepth) {
        collectDataKeyOutline(valNode, buffer, depth + 1, maxDepth, acc);
      }
      return;
    }
  }

  const childCount = node.namedChildCount();
  for (let i = 0; i < childCount; i++) {
    const child = node.namedChild(i);
    if (!child) continue;
    collectDataKeyOutline(child, buffer, depth, maxDepth, acc);
    if (acc.truncated) return;
  }
}

export async function extractSingleFileOutline(
  input: ReadOutlineInput,
  config: PithConfig,
): Promise<ReadOutlineOutput> {
  if (!input.path.trim()) {
    throw new Error("read_outline requires a non-empty file path.");
  }

  const { absolutePath, relativePath } = await resolveSafeWorkspacePath(
    config.workspaceRoot,
    input.path,
  );
  const { content } = await readWorkspaceTextFile(absolutePath);
  const sourceLines = splitSourceLines(content);
  const totalLines = sourceLines.length;
  const language = detectSourceLanguage(relativePath, content);
  const isDataLang = Boolean(language && DATA_OUTLINE_LANGUAGES.has(language.toLowerCase()));
  const maxDepth = clampOutlineDepth(
    input.max_depth,
    isDataLang ? DEFAULT_DATA_OUTLINE_DEPTH : DEFAULT_CODE_OUTLINE_DEPTH,
  );

  const acc: OutlineAccumulator = {
    lines: [],
    symbolCount: 0,
    truncated: false,
  };

  if (isDataLang && language) {
    const tree = parseSourceTree(language, content);
    if (tree) {
      collectDataKeyOutline(tree.rootNode(), Buffer.from(content, "utf8"), 0, maxDepth, acc);
    }
  } else if (language) {
    const analysis = extractFileStructure(language, content);
    if (analysis?.structure && analysis.structure.length > 0) {
      renderStructureItems(analysis.structure, 0, maxDepth, acc);
    }
  }

  if (acc.truncated) {
    acc.lines.push(`... (outline truncated at ${MAX_OUTLINE_ITEMS} items)`);
  }

  if (acc.lines.length === 0) {
    acc.lines.push("(No structural symbols extracted; use read_file or read_smart instead)");
  }

  const header = [
    `# ${relativePath} (${language ?? "text"}, ${totalLines} lines | local outline: ${acc.symbolCount} symbols, 0 API calls)`,
    `# Inspect exact ranges with native read_file("${relativePath}", start_line, end_line)`,
  ];

  return {
    text: [...header, ...acc.lines].join("\n"),
    totalLines,
    symbolCount: acc.symbolCount,
  };
}
