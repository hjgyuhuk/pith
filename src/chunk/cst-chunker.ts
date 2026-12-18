import type { Node, Tree } from "@xberg-io/tree-sitter-language-pack";
import { DEFAULT_CHUNK_MAX_CHARS } from "../shared/thresholds.ts";
import type { CodeChunk } from "../shared/types.ts";

const DATA_LANGUAGES = new Set([
  "json",
  "jsonc",
  "json5",
  "yaml",
  "toml",
  "xml",
  "ini",
  "hcl",
  "properties",
]);

const PIN_NODE_KINDS = new Set([
  "import_statement",
  "import_declaration",
  "import_from_statement",
  "future_import_statement",
  "import_spec",
  "import_clause",
  "package_clause",
  "package_declaration",
  "package_statement",
  "using_directive",
  "using_declaration",
  "use_declaration",
  "extern_crate_declaration",
  "preproc_include",
  "preproc_def",
  "namespace_use_declaration",
  "require_statement",
  "open_module",
  "pragma_directive",
]);

const CONTAINER_WRAPPER_KINDS = new Set([
  "program",
  "source_file",
  "module",
  "translation_unit",
  "compilation_unit",
  "document",
  "stream",
  "block_node",
  "block_mapping",
  "object",
  "array",
  "class_body",
  "declaration_list",
  "statement_block",
  "suite",
  "block",
  "body",
  "impl_item",
  "mod_item",
]);

interface RawChunk {
  startLine: number;
  endLine: number;
  breadcrumb: string;
  parentBreadcrumb: string;
  symbolNames: string[];
  pinned: boolean;
  text: string;
}

export function splitSourceLines(content: string): string[] {
  if (content.length === 0) return [];
  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function sliceNodeUtf8(buffer: Buffer, node: Node): string {
  return buffer.subarray(node.startByte(), node.endByte()).toString("utf8");
}

function computeOneBasedEndLine(node: Node, totalLines: number): number {
  const startRow = node.startPosition().row;
  const endPos = node.endPosition();
  const rawEnd = endPos.column === 0 && endPos.row > startRow ? endPos.row : endPos.row + 1;
  return Math.max(startRow + 1, Math.min(totalLines, rawEnd));
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith("`") && trimmed.endsWith("`"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function extractNodeSymbolName(node: Node, buffer: Buffer): string | null {
  const fieldCandidates = ["name", "key", "declarator", "type", "left", "alias", "tag"];
  for (const field of fieldCandidates) {
    const child = node.childByFieldName(field);
    if (child) {
      const text = stripQuotes(sliceNodeUtf8(buffer, child)).split(/\r?\n/)[0]?.trim() ?? "";
      if (text.length > 0 && text.length <= 80) {
        return text;
      }
    }
  }

  const kind = node.kind();
  if (kind === "export_statement" || kind === "decorated_definition" || kind === "attributed_item") {
    const count = node.namedChildCount();
    for (let i = 0; i < count; i++) {
      const child = node.namedChild(i);
      if (!child) continue;
      const nested = extractNodeSymbolName(child, buffer);
      if (nested) return nested;
    }
  }

  if (kind === "lexical_declaration" || kind === "variable_declaration") {
    const first = node.namedChild(0);
    if (first) {
      const nested = extractNodeSymbolName(first, buffer);
      if (nested) return nested;
    }
  }

  if (kind === "pair" || kind === "block_mapping_pair") {
    const first = node.namedChild(0);
    if (first) {
      const text = stripQuotes(sliceNodeUtf8(buffer, first)).split(/\r?\n/)[0]?.trim() ?? "";
      if (text.length > 0 && text.length <= 80) return text;
    }
  }

  return null;
}

function isPinnedImportNode(node: Node, depth: number): boolean {
  if (depth > 2) return false;
  const kind = node.kind();
  if (PIN_NODE_KINDS.has(kind)) return true;
  return kind.startsWith("import_") || kind.endsWith("_import");
}

function formatBreadcrumb(segments: readonly string[], isDataLang: boolean, fileName: string): string {
  if (segments.length === 0) {
    return isDataLang ? "$" : fileName;
  }
  if (isDataLang) {
    return `$.${segments.join(".")}`;
  }
  return segments.join(" > ");
}

function splitRangeByLines(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  maxChars: number,
  breadcrumb: string,
  parentBreadcrumb: string,
  symbolNames: readonly string[],
  pinned: boolean,
): RawChunk[] {
  const chunks: RawChunk[] = [];
  let segStart = startLine;
  let segLines: string[] = [];
  let segChars = 0;

  for (let lineNo = startLine; lineNo <= endLine; lineNo++) {
    const lineText = lines[lineNo - 1] ?? "";
    const addLen = lineText.length + (segLines.length > 0 ? 1 : 0);

    if (segLines.length > 0 && segChars + addLen > maxChars) {
      chunks.push({
        startLine: segStart,
        endLine: lineNo - 1,
        breadcrumb,
        parentBreadcrumb,
        symbolNames: [...symbolNames],
        pinned,
        text: segLines.join("\n"),
      });
      segStart = lineNo;
      segLines = [lineText];
      segChars = lineText.length;
    } else {
      segLines.push(lineText);
      segChars += addLen;
    }
  }

  if (segLines.length > 0) {
    chunks.push({
      startLine: segStart,
      endLine,
      breadcrumb,
      parentBreadcrumb,
      symbolNames: [...symbolNames],
      pinned,
      text: segLines.join("\n"),
    });
  }

  return chunks;
}

export function chunkPlainTextByLines(
  content: string,
  fileName: string,
  maxChars: number = DEFAULT_CHUNK_MAX_CHARS,
): CodeChunk[] {
  const lines = splitSourceLines(content);
  if (lines.length === 0) return [];
  const raw = splitRangeByLines(lines, 1, lines.length, maxChars, fileName, fileName, [], false);
  return raw.map((chunk, idx) => ({
    id: `chunk-${idx}`,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    breadcrumb: chunk.breadcrumb,
    symbolNames: chunk.symbolNames,
    pinned: chunk.pinned,
    text: chunk.text,
  }));
}

function greedyMergeSiblingChunks(
  rawChunks: readonly RawChunk[],
  lines: readonly string[],
  maxChars: number,
): RawChunk[] {
  if (rawChunks.length <= 1) return [...rawChunks];
  const merged: RawChunk[] = [];

  for (const current of rawChunks) {
    const previous = merged[merged.length - 1];
    if (!previous) {
      merged.push({ ...current, symbolNames: [...current.symbolNames] });
      continue;
    }

    const sameParent = previous.parentBreadcrumb === current.parentBreadcrumb;
    const bothUnpinned = !previous.pinned && !current.pinned;
    const gapLines = current.startLine - previous.endLine - 1;
    const smallGap = gapLines >= 0 && gapLines <= 2;

    if (sameParent && bothUnpinned && smallGap) {
      const combinedText = lines.slice(previous.startLine - 1, current.endLine).join("\n");
      if (combinedText.length <= maxChars) {
        const nameSet = new Set([...previous.symbolNames, ...current.symbolNames]);
        previous.endLine = current.endLine;
        previous.text = combinedText;
        previous.symbolNames = [...nameSet];
        if (previous.breadcrumb !== current.breadcrumb) {
          previous.breadcrumb = previous.parentBreadcrumb;
        }
        continue;
      }
    }

    merged.push({ ...current, symbolNames: [...current.symbolNames] });
  }

  return merged;
}

function normalizeNonOverlappingChunks(
  rawChunks: readonly RawChunk[],
  lines: readonly string[],
): RawChunk[] {
  const normalized: RawChunk[] = [];
  let cursorEndLine = 0;

  for (const chunk of rawChunks) {
    const startLine = Math.max(chunk.startLine, cursorEndLine + 1);
    const endLine = Math.min(lines.length, chunk.endLine);

    if (startLine > endLine) {
      // Preserve symbol names from same-line statements absorbed into the previous chunk
      const previous = normalized[normalized.length - 1];
      if (previous && chunk.symbolNames.length > 0) {
        const mergedNames = new Set([...previous.symbolNames, ...chunk.symbolNames]);
        previous.symbolNames = [...mergedNames];
      }
      continue;
    }

    const text = lines.slice(startLine - 1, endLine).join("\n");
    if (text.trim().length === 0 && !chunk.pinned) continue;

    normalized.push({
      ...chunk,
      startLine,
      endLine,
      symbolNames: [...chunk.symbolNames],
      text,
    });
    cursorEndLine = endLine;
  }

  return normalized;
}

export function chunkSyntaxTree(
  tree: Tree,
  content: string,
  language: string,
  fileName: string,
  maxChars: number = DEFAULT_CHUNK_MAX_CHARS,
): CodeChunk[] {
  const lines = splitSourceLines(content);
  if (lines.length === 0) return [];

  const buffer = Buffer.from(content, "utf8");
  const isDataLang = DATA_LANGUAGES.has(language.toLowerCase());
  const rawChunks: RawChunk[] = [];

  function visitNode(node: Node, ancestors: readonly string[], depth: number): void {
    const startLine = Math.max(1, node.startPosition().row + 1);
    const endLine = computeOneBasedEndLine(node, lines.length);
    const nodeText = sliceNodeUtf8(buffer, node);
    const symbolName = extractNodeSymbolName(node, buffer);
    const parentBreadcrumb = formatBreadcrumb(ancestors, isDataLang, fileName);
    const nextAncestors =
      symbolName && !CONTAINER_WRAPPER_KINDS.has(node.kind())
        ? [...ancestors, symbolName]
        : ancestors;
    const currentBreadcrumb = formatBreadcrumb(nextAncestors, isDataLang, fileName);
    const pinned = isPinnedImportNode(node, depth);

    const isRoot = depth === 0;
    const namedCount = node.namedChildCount();

    if (!isRoot && (pinned || nodeText.length <= maxChars)) {
      if (nodeText.trim().length === 0) return;
      const lineText = lines.slice(startLine - 1, endLine).join("\n");
      if (lineText.length > maxChars && !pinned) {
        const pieces = splitRangeByLines(
          lines,
          startLine,
          endLine,
          maxChars,
          currentBreadcrumb,
          parentBreadcrumb,
          symbolName ? [symbolName] : [],
          false,
        );
        rawChunks.push(...pieces);
        return;
      }
      rawChunks.push({
        startLine,
        endLine,
        breadcrumb: currentBreadcrumb,
        parentBreadcrumb,
        symbolNames: symbolName ? [symbolName] : [],
        pinned,
        text: lineText,
      });
      return;
    }

    if (namedCount === 0) {
      const pieces = splitRangeByLines(
        lines,
        startLine,
        endLine,
        maxChars,
        currentBreadcrumb,
        parentBreadcrumb,
        symbolName ? [symbolName] : [],
        pinned,
      );
      rawChunks.push(...pieces);
      return;
    }

    const firstChild = node.namedChild(0);
    if (!isRoot && firstChild) {
      const firstChildStart = firstChild.startPosition().row + 1;
      if (firstChildStart > startLine) {
        const headerText = lines.slice(startLine - 1, firstChildStart - 1).join("\n");
        if (headerText.trim().length > 0) {
          rawChunks.push({
            startLine,
            endLine: firstChildStart - 1,
            breadcrumb: currentBreadcrumb,
            parentBreadcrumb: currentBreadcrumb,
            symbolNames: symbolName ? [symbolName] : [],
            pinned: false,
            text: headerText,
          });
        }
      }
    }

    for (let i = 0; i < namedCount; i++) {
      const child = node.namedChild(i);
      if (!child) continue;
      visitNode(child, nextAncestors, depth + 1);
    }
  }

  visitNode(tree.rootNode(), [], 0);

  if (rawChunks.length === 0) {
    return chunkPlainTextByLines(content, fileName, maxChars);
  }

  const normalized = normalizeNonOverlappingChunks(rawChunks, lines);
  const merged = greedyMergeSiblingChunks(normalized, lines, maxChars);

  return merged.map((chunk, idx) => ({
    id: `chunk-${idx}`,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    breadcrumb: chunk.breadcrumb,
    symbolNames: chunk.symbolNames,
    pinned: chunk.pinned,
    text: chunk.text,
  }));
}
