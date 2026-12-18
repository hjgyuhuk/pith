import type { StructureItem } from "@xberg-io/tree-sitter-language-pack";
import { splitSourceLines } from "../chunk/cst-chunker.ts";
import { detectSourceLanguage, extractFileStructure } from "../infrastructure/treesitter-pack.ts";
import {
  type DiscoveredFile,
  readSkeletonCache,
  readWorkspaceTextFile,
  resolveSkeletonCacheFile,
  writeSkeletonCache,
} from "../infrastructure/workspace-fs.ts";
import type { FileSkeleton } from "../shared/types.ts";

const MAX_SKELETON_SUMMARY_CHARS = 850;
const FALLBACK_PREVIEW_LINES = 15;
const SKELETON_IO_CONCURRENCY = 8;

function summarizeStructureItems(items: readonly StructureItem[], depth: number): string[] {
  const lines: string[] = [];
  const indent = depth > 0 ? "  ".repeat(depth) : "";

  for (const item of items) {
    const lineNo = item.span?.startLine !== undefined ? `L${item.span.startLine + 1}` : "";
    const sig = (item.signature ?? item.name ?? "").replace(/\s+/g, " ").trim();
    if (sig.length > 0) {
      lines.push(`${indent}${lineNo ? `[${lineNo}] ` : ""}${sig}`);
    }
    if (depth < 1 && item.children && item.children.length > 0) {
      lines.push(...summarizeStructureItems(item.children, depth + 1));
    }
  }
  return lines;
}

export function buildStaticFileSkeletonSummary(
  relativePath: string,
  language: string | null,
  content: string,
): { readonly lineCount: number; readonly summary: string } {
  const sourceLines = splitSourceLines(content);
  const lineCount = sourceLines.length;
  const header = `File: ${relativePath} (${language ?? "text"}, ${lineCount} lines)`;

  let bodyLines: string[] = [];
  if (language) {
    const analysis = extractFileStructure(language, content);
    if (analysis?.structure && analysis.structure.length > 0) {
      bodyLines = summarizeStructureItems(analysis.structure, 0);
    }
  }

  if (bodyLines.length === 0) {
    for (const line of sourceLines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      bodyLines.push(trimmed.slice(0, 120));
      if (bodyLines.length >= FALLBACK_PREVIEW_LINES) break;
    }
  }

  const combined = [header, ...bodyLines].join("\n");
  if (combined.length <= MAX_SKELETON_SUMMARY_CHARS) {
    return { lineCount, summary: combined };
  }
  return {
    lineCount,
    summary: `${combined.slice(0, MAX_SKELETON_SUMMARY_CHARS - 16)}\n... (truncated)`,
  };
}

export interface SkeletonSyncResult {
  readonly skeletons: FileSkeleton[];
  readonly cacheHits: number;
  readonly recomputed: number;
}

export async function syncWorkspaceSkeletons(
  workspaceRoot: string,
  cacheDir: string,
  files: readonly DiscoveredFile[],
  pruneMissing: boolean = true,
): Promise<SkeletonSyncResult> {
  const cachePath = resolveSkeletonCacheFile(cacheDir, workspaceRoot);
  const cache = await readSkeletonCache(cachePath);
  const seenPaths = new Set<string>();
  const resolvedSlots: Array<FileSkeleton | null> = new Array(files.length).fill(null);
  const staleIndices: number[] = [];
  let cacheHits = 0;
  let recomputed = 0;
  let dirty = false;

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    seenPaths.add(file.relativePath);
    const cached = cache.get(file.relativePath);
    if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
      resolvedSlots[i] = cached;
      cacheHits++;
    } else {
      staleIndices.push(i);
    }
  }

  if (staleIndices.length > 0) {
    let cursor = 0;
    const workerCount = Math.min(SKELETON_IO_CONCURRENCY, staleIndices.length);

    async function extractWorker(): Promise<void> {
      while (true) {
        const slotPos = cursor++;
        if (slotPos >= staleIndices.length) return;
        const fileIndex = staleIndices[slotPos]!;
        const file = files[fileIndex]!;
        try {
          const { content } = await readWorkspaceTextFile(file.absolutePath);
          const language = detectSourceLanguage(file.relativePath, content);
          const { lineCount, summary } = buildStaticFileSkeletonSummary(
            file.relativePath,
            language,
            content,
          );
          const entry: FileSkeleton = {
            relativePath: file.relativePath,
            mtimeMs: file.mtimeMs,
            size: file.size,
            language,
            lineCount,
            summary,
          };
          cache.set(file.relativePath, entry);
          resolvedSlots[fileIndex] = entry;
          recomputed++;
          dirty = true;
        } catch {
          // Skip binary or unreadable files during repo scan
        }
      }
    }

    const workers: Promise<void>[] = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push(extractWorker());
    }
    await Promise.all(workers);
  }

  if (pruneMissing) {
    for (const key of cache.keys()) {
      if (!seenPaths.has(key)) {
        cache.delete(key);
        dirty = true;
      }
    }
  }

  if (dirty) {
    await writeSkeletonCache(cachePath, workspaceRoot, cache);
  }

  const skeletons = resolvedSlots.filter((entry): entry is FileSkeleton => entry !== null);
  return { skeletons, cacheHits, recomputed };
}
