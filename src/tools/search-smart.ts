import {
  applyFullChunkBudget,
  type BudgetedChunkEntry,
} from "../dehydrate/view-assembler.ts";
import { type FetchLike, scoreRelevanceBatch } from "../infrastructure/jev-client.ts";
import { type DiscoveredFile, listWorkspaceSourceFiles } from "../infrastructure/workspace-fs.ts";
import {
  clampSearchFileLimit,
  DEFAULT_SEARCH_BUDGET_CHARS,
  MAX_STAGE1_FILES,
  MIN_STAGE1_RELEVANCE,
} from "../shared/thresholds.ts";
import type {
  PithConfig,
  ScoredChunk,
  ScoringCandidate,
  SearchSmartInput,
  SearchSmartOutput,
} from "../shared/types.ts";
import { syncWorkspaceSkeletons } from "../skeleton/repo-skeleton-index.ts";
import {
  classifyPreparedChunks,
  prepareFileDehydration,
  renderClassifiedFile,
} from "./read-smart.ts";

function computeScopePrefixDepth(scope?: string): number {
  if (!scope || !scope.trim()) return 0;
  const cleaned = scope.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  if (!cleaned) return 0;
  const segments = cleaned.split("/");
  let depth = 0;
  for (const seg of segments) {
    if (/[*?[\]{}]/.test(seg)) break;
    if (seg.length > 0) depth++;
  }
  return depth;
}

function buildScopeGuardrailMessage(
  files: readonly DiscoveredFile[],
  scope?: string,
): string {
  const baseDepth = computeScopePrefixDepth(scope);
  const targetDepth = baseDepth === 0 ? 2 : baseDepth + 1;
  const buckets = new Map<string, number>();

  for (const file of files) {
    const parts = file.relativePath.split("/");
    const dirDepth = parts.length - 1;
    let key: string;
    if (dirDepth === 0) {
      key = "(root)";
    } else if (dirDepth <= baseDepth) {
      key = `${parts.slice(0, dirDepth).join("/")} (direct files)`;
    } else {
      key = parts.slice(0, Math.min(targetDepth, dirDepth)).join("/");
    }
    buckets.set(key, (buckets.get(key) ?? 0) + 1);
  }
  const topBuckets = [...buckets.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([dir, count]) => `  - ${dir} (${count} files)`);

  return [
    `search_smart guardrail: matched ${files.length} files${scope ? ` in scope "${scope}"` : ""}, exceeding Stage-1 limit (${MAX_STAGE1_FILES}).`,
    `Please re-run search_smart with a narrower \`scope\` (directory or glob) to avoid excessive latency. Largest directory buckets:`,
    ...topBuckets,
  ].join("\n");
}

export async function searchWorkspaceSmart(
  input: SearchSmartInput,
  config: PithConfig,
  fetchImpl: FetchLike = fetch,
): Promise<SearchSmartOutput> {
  if (!input.intent.trim()) {
    throw new Error("search_smart requires a non-empty intent.");
  }

  const maxFiles = clampSearchFileLimit(input.max_files);
  const discoveredFiles = await listWorkspaceSourceFiles(config.workspaceRoot, input.scope);

  if (discoveredFiles.length === 0) {
    return {
      text: `No matching source files found in workspace${input.scope ? ` for scope "${input.scope}"` : ""}.`,
      scannedFiles: 0,
      selectedFiles: [],
    };
  }

  if (discoveredFiles.length > MAX_STAGE1_FILES) {
    return {
      text: buildScopeGuardrailMessage(discoveredFiles, input.scope),
      scannedFiles: discoveredFiles.length,
      selectedFiles: [],
    };
  }

  // Prune missing cache entries only on unscoped full-repo scans
  const { skeletons } = await syncWorkspaceSkeletons(
    config.workspaceRoot,
    config.cacheDir,
    discoveredFiles,
    !input.scope,
  );

  if (skeletons.length === 0) {
    return {
      text: "No readable text files found to index.",
      scannedFiles: 0,
      selectedFiles: [],
    };
  }

  // Stage 1: Decision-model screening over static file skeletons
  const fileCandidates: ScoringCandidate[] = skeletons.map((sk) => ({
    id: sk.relativePath,
    path: sk.relativePath,
    breadcrumb: sk.relativePath,
    lineRange: `1-${sk.lineCount}`,
    content: sk.summary,
  }));

  const { scores: fileScores, degradedIds: stage1Degraded } = await scoreRelevanceBatch(
    fileCandidates,
    input.intent,
    config,
    "file",
    fetchImpl,
  );

  const ranked = skeletons
    .map((sk) => ({
      path: sk.relativePath,
      score: fileScores.get(sk.relativePath) ?? 0,
    }))
    .sort((a, b) => b.score - a.score);

  const aboveFloor = ranked.filter((item) => item.score >= MIN_STAGE1_RELEVANCE);
  const selected = (aboveFloor.length > 0 ? aboveFloor : ranked.slice(0, 1)).slice(0, maxFiles);

  // Stage 2: Prepare all selected files, flatten their chunks into ONE bounded batch
  const preparedEntries = await Promise.all(
    selected.map(async (item, idx) => {
      const prefix = `f${idx}:`;
      const prepared = await prepareFileDehydration(item.path, config, prefix);
      return { item, prefix, prepared };
    }),
  );

  const allStage2Candidates: ScoringCandidate[] = [];
  for (const entry of preparedEntries) {
    allStage2Candidates.push(...entry.prepared.candidates);
  }

  const { scores: stage2Scores, degradedIds: stage2Degraded } = await scoreRelevanceBatch(
    allStage2Candidates,
    input.intent,
    config,
    "chunk",
    fetchImpl,
  );

  // Classify chunks across all files and enforce a shared output budget (deducting bypassed short files + PINs)
  let fixedBypassedChars = 0;
  const classifiedPerFile = preparedEntries.map(({ item, prefix, prepared }) => {
    if (prepared.bypassedOutput) {
      fixedBypassedChars += prepared.bypassedOutput.text.length;
      return { item, prepared, scoredChunks: [] as ScoredChunk[], degradedCount: 0 };
    }
    const { scoredChunks, degradedCount } = classifyPreparedChunks(
      prepared,
      stage2Scores,
      "balanced",
      prefix,
      stage2Degraded,
    );
    return { item, prepared, scoredChunks, degradedCount };
  });

  const flattenedBudgetEntries: BudgetedChunkEntry[] = [];
  for (const entry of classifiedPerFile) {
    for (const chunk of entry.scoredChunks) {
      flattenedBudgetEntries.push({ groupKey: entry.item.path, chunk });
    }
  }

  const budgetChars = config.maxOutputChars ?? DEFAULT_SEARCH_BUDGET_CHARS;
  const budgeted = applyFullChunkBudget(flattenedBudgetEntries, budgetChars, fixedBypassedChars);

  const chunksByPath = new Map<string, ScoredChunk[]>();
  for (const entry of budgeted.entries) {
    const list = chunksByPath.get(entry.groupKey);
    if (list) {
      list.push(entry.chunk);
    } else {
      chunksByPath.set(entry.groupKey, [entry.chunk]);
    }
  }

  const dehydratedViews = classifiedPerFile.map(({ item, prepared, degradedCount }) => {
    const fileDemoted = budgeted.demotedByGroup.get(item.path) ?? 0;
    const result = renderClassifiedFile(
      prepared,
      chunksByPath.get(item.path) ?? [],
      degradedCount,
      fileDemoted > 0 ? { demotedCount: fileDemoted, budgetChars } : undefined,
    );
    return {
      path: item.path,
      score: item.score,
      view: result.text,
    };
  });

  const headerLines = [
    `# search_smart: ${selected.length}/${skeletons.length} files selected${input.scope ? ` (scope: ${input.scope})` : ""}`,
    ...selected.map((f, idx) => `#   ${idx + 1}. ${f.path} (file_score=${f.score.toFixed(2)})`),
  ];
  if (stage1Degraded.size > 0) {
    headerLines.push(
      `# WARNING: ${stage1Degraded.size} file(s) skipped in stage-1 due to transient Jev API errors`,
    );
  }
  if (budgeted.demotedCount > 0) {
    const budgetKb = Math.max(1, Math.round(budgetChars / 1000));
    headerLines.push(
      `# BUDGET: demoted ${budgeted.demotedCount} FULL chunk(s) to SKELETON across selected files to stay within ${budgetKb}KB output budget`,
    );
  }
  headerLines.push("");
  const summaryHeader = headerLines.join("\n");

  const sections = dehydratedViews.map(
    (entry) => `===== ${entry.path} (file_score=${entry.score.toFixed(2)}) =====\n${entry.view}`,
  );

  return {
    text: `${summaryHeader}\n${sections.join("\n\n")}`,
    scannedFiles: skeletons.length,
    selectedFiles: selected,
  };
}
