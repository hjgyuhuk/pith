import { basename } from "node:path";
import { chunkPlainTextByLines, chunkSyntaxTree, splitSourceLines } from "../chunk/cst-chunker.ts";
import {
  applyFullChunkBudget,
  assembleDehydratedView,
  formatNumberedSource,
  type ViewBudgetNotice,
} from "../dehydrate/view-assembler.ts";
import { type FetchLike, scoreRelevanceBatch } from "../infrastructure/jev-client.ts";
import { detectSourceLanguage, parseSourceTree } from "../infrastructure/treesitter-pack.ts";
import { readWorkspaceTextFile, resolveSafeWorkspacePath } from "../infrastructure/workspace-fs.ts";
import {
  classifyChunkTier,
  DEFAULT_READ_BUDGET_CHARS,
  resolveEffectiveChunkMaxChars,
  resolveThresholdBand,
  SHORT_FILE_MAX_BYTES,
  SHORT_FILE_MAX_LINES,
} from "../shared/thresholds.ts";
import type {
  CodeChunk,
  PithConfig,
  ReadSmartInput,
  ReadSmartOutput,
  ScoredChunk,
  ScoringCandidate,
  ThresholdPreset,
} from "../shared/types.ts";

export interface PreparedFileDehydration {
  readonly relativePath: string;
  readonly language: string | null;
  readonly sourceLines: readonly string[];
  readonly bypassedOutput: ReadSmartOutput | null;
  readonly chunks: readonly CodeChunk[];
  readonly candidates: readonly ScoringCandidate[];
}

export async function prepareFileDehydration(
  filePath: string,
  config: PithConfig,
  candidateIdPrefix: string = "",
): Promise<PreparedFileDehydration> {
  const { absolutePath, relativePath } = await resolveSafeWorkspacePath(
    config.workspaceRoot,
    filePath,
  );
  const { content, byteLength } = await readWorkspaceTextFile(absolutePath);
  const sourceLines = splitSourceLines(content);
  const totalLines = sourceLines.length;
  const language = detectSourceLanguage(relativePath, content);

  // [0] Short-file circuit breaker: zero latency, zero API cost
  if (byteLength < SHORT_FILE_MAX_BYTES && totalLines < SHORT_FILE_MAX_LINES) {
    return {
      relativePath,
      language,
      sourceLines,
      bypassedOutput: {
        text: formatNumberedSource(
          relativePath,
          language,
          sourceLines,
          "short-file bypass: full text",
        ),
        bypassed: true,
        totalLines,
        keptLines: totalLines,
        scoredChunks: 0,
      },
      chunks: [],
      candidates: [],
    };
  }

  // [1] Language-agnostic CST chunking (with plain-text fallback)
  const fileName = basename(relativePath);
  const effectiveMaxChunkChars = resolveEffectiveChunkMaxChars(
    content.length,
    config.maxChunkChars,
  );
  let chunks: CodeChunk[];
  const tree = language ? parseSourceTree(language, content) : null;
  if (tree && language) {
    chunks = chunkSyntaxTree(tree, content, language, fileName, effectiveMaxChunkChars);
  } else {
    chunks = chunkPlainTextByLines(content, fileName, effectiveMaxChunkChars);
  }

  const candidates: ScoringCandidate[] = [];
  for (const chunk of chunks) {
    if (chunk.pinned) continue;
    candidates.push({
      id: `${candidateIdPrefix}${chunk.id}`,
      path: relativePath,
      breadcrumb: chunk.breadcrumb,
      lineRange: `${chunk.startLine}-${chunk.endLine}`,
      content: chunk.text,
    });
  }

  return {
    relativePath,
    language,
    sourceLines,
    bypassedOutput: null,
    chunks,
    candidates,
  };
}

export function classifyPreparedChunks(
  prepared: PreparedFileDehydration,
  scores: ReadonlyMap<string, number>,
  threshold: ThresholdPreset = "balanced",
  candidateIdPrefix: string = "",
  degradedIds: ReadonlySet<string> = new Set(),
): { readonly scoredChunks: ScoredChunk[]; readonly degradedCount: number } {
  const band = resolveThresholdBand(threshold);
  let degradedCount = 0;
  const scoredChunks: ScoredChunk[] = prepared.chunks.map((chunk) => {
    const candidateId = `${candidateIdPrefix}${chunk.id}`;
    if (!chunk.pinned && degradedIds.has(candidateId)) {
      degradedCount++;
      return { ...chunk, score: 0, tier: "SKELETON", degraded: true };
    }
    const score = chunk.pinned ? 1.0 : (scores.get(candidateId) ?? 0);
    const tier = classifyChunkTier(score, chunk.pinned, band);
    return { ...chunk, score, tier };
  });
  return { scoredChunks, degradedCount };
}

export function renderClassifiedFile(
  prepared: PreparedFileDehydration,
  scoredChunks: readonly ScoredChunk[],
  degradedCount: number,
  budgetNotice?: ViewBudgetNotice,
): ReadSmartOutput {
  if (prepared.bypassedOutput) {
    return prepared.bypassedOutput;
  }

  const assembled = assembleDehydratedView(
    prepared.relativePath,
    prepared.language,
    prepared.sourceLines,
    scoredChunks,
    degradedCount,
    budgetNotice,
  );
  return {
    text: assembled.text,
    bypassed: false,
    totalLines: prepared.sourceLines.length,
    keptLines: assembled.keptLines,
    scoredChunks: prepared.candidates.length,
  };
}

export async function dehydrateSingleFile(
  input: ReadSmartInput,
  config: PithConfig,
  fetchImpl: FetchLike = fetch,
): Promise<ReadSmartOutput> {
  if (!input.path.trim()) {
    throw new Error("read_smart requires a non-empty file path.");
  }
  if (!input.intent.trim()) {
    throw new Error("read_smart requires a non-empty intent.");
  }

  const prepared = await prepareFileDehydration(input.path, config);
  if (prepared.bypassedOutput) {
    return prepared.bypassedOutput;
  }

  const { scores, degradedIds } = await scoreRelevanceBatch(
    prepared.candidates,
    input.intent,
    config,
    "chunk",
    fetchImpl,
  );

  const { scoredChunks, degradedCount } = classifyPreparedChunks(
    prepared,
    scores,
    input.threshold ?? "balanced",
    "",
    degradedIds,
  );

  const budgetChars = config.maxOutputChars ?? DEFAULT_READ_BUDGET_CHARS;
  const budgeted = applyFullChunkBudget(
    scoredChunks.map((chunk) => ({ groupKey: prepared.relativePath, chunk })),
    budgetChars,
  );

  return renderClassifiedFile(
    prepared,
    budgeted.entries.map((e) => e.chunk),
    degradedCount,
    budgeted.demotedCount > 0
      ? { demotedCount: budgeted.demotedCount, budgetChars }
      : undefined,
  );
}
