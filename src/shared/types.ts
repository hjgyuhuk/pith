export type ThresholdPreset = "strict" | "balanced" | "wide";

export interface ThresholdBand {
  readonly fullMin: number;
  readonly skeletonMin: number;
}

export type ChunkTier = "PIN" | "FULL" | "SKELETON" | "DROP";

export interface CodeChunk {
  readonly id: string;
  readonly startLine: number; // 1-based inclusive
  readonly endLine: number; // 1-based inclusive
  readonly breadcrumb: string;
  readonly symbolNames: readonly string[];
  readonly pinned: boolean;
  readonly text: string;
}

export interface ScoredChunk extends CodeChunk {
  readonly score: number;
  readonly tier: ChunkTier;
  readonly degraded?: boolean;
  readonly budgetDemoted?: boolean;
}

export interface FileSkeleton {
  readonly relativePath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly language: string | null;
  readonly lineCount: number;
  readonly summary: string;
}

export interface ScoringCandidate {
  readonly id: string;
  readonly path: string;
  readonly breadcrumb: string;
  readonly lineRange: string;
  readonly content: string;
}

export interface ScoringOutcome {
  readonly id: string;
  readonly score: number;
}

export interface PithConfig {
  readonly apiUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly workspaceRoot: string;
  readonly concurrency: number;
  readonly cacheDir: string;
  readonly maxChunkChars?: number;
  readonly maxOutputChars?: number;
  readonly requestTimeoutMs: number;
}

export interface ReadSmartInput {
  readonly path: string;
  readonly intent: string;
  readonly threshold?: ThresholdPreset;
}

export interface SearchSmartInput {
  readonly intent: string;
  readonly scope?: string;
  readonly max_files?: number;
}

export interface ReadSmartOutput {
  readonly text: string;
  readonly bypassed: boolean;
  readonly totalLines: number;
  readonly keptLines: number;
  readonly scoredChunks: number;
}

export interface SearchSmartOutput {
  readonly text: string;
  readonly scannedFiles: number;
  readonly selectedFiles: readonly { readonly path: string; readonly score: number }[];
}
