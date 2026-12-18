import type { ScoredChunk } from "../shared/types.ts";

const MAX_OMITTED_NAMES = 8;
const HASH_DIRECTIVE_PATTERN = /^#(?:!|\[|(?:define|include|pragma|if|ifdef|ifndef|elif|else|endif|undef|error|warning|region|endregion)\b)/;

interface PendingDropRun {
  startLine: number;
  endLine: number;
  names: Set<string>;
}

function formatLineNumber(lineNo: number, width: number): string {
  return `${String(lineNo).padStart(width, " ")} | `;
}

function pickSkeletonSignatureLine(
  sourceLines: readonly string[],
  startLine: number,
  endLine: number,
): { readonly lineNo: number; readonly text: string } {
  let fallbackLineNo = startLine;
  let fallbackText = sourceLines[startLine - 1] ?? "";
  let inBlockComment = false;

  for (let lineNo = startLine; lineNo <= endLine; lineNo++) {
    const raw = sourceLines[lineNo - 1] ?? "";
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;

    if (fallbackText.trim().length === 0) {
      fallbackLineNo = lineNo;
      fallbackText = raw;
    }

    if (inBlockComment) {
      if (trimmed.includes("*/")) {
        inBlockComment = false;
      }
      continue;
    }

    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) {
        inBlockComment = true;
      }
      continue;
    }

    const isHashComment = trimmed.startsWith("#") && !HASH_DIRECTIVE_PATTERN.test(trimmed);
    if (
      !trimmed.startsWith("//") &&
      !trimmed.startsWith("--") &&
      !isHashComment
    ) {
      return { lineNo, text: raw };
    }
  }

  return { lineNo: fallbackLineNo, text: fallbackText };
}

function formatDropRun(run: PendingDropRun): string {
  const names = [...run.names];
  if (names.length === 0) {
    return `// ... Lines ${run.startLine}-${run.endLine} omitted ...`;
  }
  const shown = names.slice(0, MAX_OMITTED_NAMES);
  const overflow = names.length > MAX_OMITTED_NAMES ? `, +${names.length - MAX_OMITTED_NAMES} more` : "";
  return `// ... Lines ${run.startLine}-${run.endLine} omitted (${shown.join(", ")}${overflow}) ...`;
}

export function formatNumberedSource(
  filePath: string,
  language: string | null,
  sourceLines: readonly string[],
  reason: string,
): string {
  const width = Math.max(3, String(sourceLines.length).length);
  const header = `# ${filePath} (${language ?? "text"}, ${sourceLines.length} lines | ${reason})`;
  const body = sourceLines.map((line, idx) => `${formatLineNumber(idx + 1, width)}${line}`);
  return [header, ...body].join("\n");
}

export interface BudgetedChunkEntry {
  readonly groupKey: string;
  readonly chunk: ScoredChunk;
}

export interface FullChunkBudgetResult {
  readonly entries: BudgetedChunkEntry[];
  readonly demotedCount: number;
  readonly demotedByGroup: Map<string, number>;
}

export function applyFullChunkBudget(
  entries: readonly BudgetedChunkEntry[],
  budgetChars: number,
  fixedChars: number = 0,
): FullChunkBudgetResult {
  let totalChars = fixedChars;
  for (const { chunk } of entries) {
    if (chunk.tier === "PIN" || chunk.tier === "FULL") {
      totalChars += chunk.text.length;
    }
  }

  if (totalChars <= budgetChars) {
    return {
      entries: [...entries],
      demotedCount: 0,
      demotedByGroup: new Map(),
    };
  }

  // Protect the single highest-scoring FULL chunk per file (earliest index breaks ties)
  const protectedIndexByGroup = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.chunk.tier !== "FULL") continue;
    const prevIdx = protectedIndexByGroup.get(entry.groupKey);
    if (prevIdx === undefined || entry.chunk.score > entries[prevIdx]!.chunk.score) {
      protectedIndexByGroup.set(entry.groupKey, i);
    }
  }
  const protectedIndices = new Set(protectedIndexByGroup.values());

  // Rank unprotected FULL chunks by lowest score first (later index breaks ties deterministically)
  const demotableIndices: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.chunk.tier === "FULL" && !protectedIndices.has(i)) {
      demotableIndices.push(i);
    }
  }
  demotableIndices.sort((a, b) => {
    const scoreDiff = entries[a]!.chunk.score - entries[b]!.chunk.score;
    return scoreDiff !== 0 ? scoreDiff : b - a;
  });

  const demotedSet = new Set<number>();
  const demotedByGroup = new Map<string, number>();
  for (const idx of demotableIndices) {
    if (totalChars <= budgetChars) break;
    const entry = entries[idx]!;
    demotedSet.add(idx);
    totalChars -= entry.chunk.text.length;
    demotedByGroup.set(entry.groupKey, (demotedByGroup.get(entry.groupKey) ?? 0) + 1);
  }

  const nextEntries = entries.map((entry, idx) =>
    demotedSet.has(idx)
      ? {
          groupKey: entry.groupKey,
          chunk: { ...entry.chunk, tier: "SKELETON" as const, budgetDemoted: true },
        }
      : entry,
  );

  return {
    entries: nextEntries,
    demotedCount: demotedSet.size,
    demotedByGroup,
  };
}

export interface AssembledDehydratedView {
  readonly text: string;
  readonly keptLines: number;
}

export interface ViewBudgetNotice {
  readonly demotedCount: number;
  readonly budgetChars: number;
}

export function assembleDehydratedView(
  filePath: string,
  language: string | null,
  sourceLines: readonly string[],
  scoredChunks: readonly ScoredChunk[],
  degradedCount: number = 0,
  budgetNotice?: ViewBudgetNotice,
): AssembledDehydratedView {
  const totalLines = sourceLines.length;
  const lineWidth = Math.max(3, String(totalLines).length);
  const outputLines: string[] = [];
  let pendingDrop: PendingDropRun | null = null;
  let keptLines = 0;

  function flushDropRun(): void {
    if (!pendingDrop) return;
    outputLines.push(formatDropRun(pendingDrop));
    pendingDrop = null;
  }

  function appendDropRange(startLine: number, endLine: number, names: readonly string[]): void {
    if (startLine > endLine) return;
    if (!pendingDrop) {
      pendingDrop = {
        startLine,
        endLine,
        names: new Set(names),
      };
      return;
    }
    pendingDrop.endLine = Math.max(pendingDrop.endLine, endLine);
    for (const name of names) {
      pendingDrop.names.add(name);
    }
  }

  let cursorLine = 1;

  for (const chunk of scoredChunks) {
    // Never silently drop any non-empty gap between chunks
    if (chunk.startLine > cursorLine) {
      const gapHasContent = sourceLines
        .slice(cursorLine - 1, chunk.startLine - 1)
        .some((line) => line.trim().length > 0);
      if (gapHasContent) {
        appendDropRange(cursorLine, chunk.startLine - 1, []);
      }
    }

    if (chunk.tier === "PIN" || chunk.tier === "FULL") {
      flushDropRun();
      for (let lineNo = chunk.startLine; lineNo <= chunk.endLine; lineNo++) {
        const line = sourceLines[lineNo - 1] ?? "";
        outputLines.push(`${formatLineNumber(lineNo, lineWidth)}${line}`);
        keptLines++;
      }
    } else if (chunk.tier === "SKELETON") {
      flushDropRun();
      const sig = pickSkeletonSignatureLine(sourceLines, chunk.startLine, chunk.endLine);
      if (chunk.startLine === chunk.endLine && !chunk.degraded && !chunk.budgetDemoted) {
        outputLines.push(`${formatLineNumber(sig.lineNo, lineWidth)}${sig.text}`);
      } else {
        const scoreLabel = chunk.degraded
          ? "degraded"
          : chunk.budgetDemoted
            ? `score=${chunk.score.toFixed(2)}, budget`
            : `score=${chunk.score.toFixed(2)}`;
        outputLines.push(
          `${formatLineNumber(sig.lineNo, lineWidth)}${sig.text}  // [SKELETON ${chunk.breadcrumb}, L${chunk.startLine}-L${chunk.endLine}, ${scoreLabel}]`,
        );
      }
      keptLines++;
    } else {
      appendDropRange(chunk.startLine, chunk.endLine, chunk.symbolNames);
    }

    cursorLine = Math.max(cursorLine, chunk.endLine + 1);
  }

  if (cursorLine <= totalLines) {
    const trailingHasContent = sourceLines
      .slice(cursorLine - 1, totalLines)
      .some((line) => line.trim().length > 0);
    if (trailingHasContent) {
      appendDropRange(cursorLine, totalLines, []);
    }
  }

  flushDropRun();

  const reductionPct =
    totalLines > 0 ? Math.max(0, Math.round(((totalLines - keptLines) / totalLines) * 100)) : 0;

  const headerLines = [
    `# ${filePath} (${language ?? "text"}, ${totalLines} lines | kept ${keptLines}/${totalLines} lines, ${reductionPct}% dehydrated)`,
    `# Recall omitted ranges with native read_file("${filePath}", start_line, end_line)`,
  ];
  if (degradedCount > 0) {
    headerLines.push(
      `# WARNING: ${degradedCount} chunk(s) degraded to SKELETON due to transient Jev API errors`,
    );
  }
  if (budgetNotice && budgetNotice.demotedCount > 0) {
    const budgetKb = Math.max(1, Math.round(budgetNotice.budgetChars / 1000));
    headerLines.push(
      `# BUDGET: demoted ${budgetNotice.demotedCount} FULL chunk(s) to SKELETON to stay within ${budgetKb}KB output budget`,
    );
  }

  return {
    text: [...headerLines, ...outputLines].join("\n"),
    keptLines,
  };
}
