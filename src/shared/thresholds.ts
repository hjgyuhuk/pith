import type { ChunkTier, ThresholdBand, ThresholdPreset } from "./types.ts";

export const SHORT_FILE_MAX_BYTES = 12 * 1024;
export const SHORT_FILE_MAX_LINES = 350;
export const DEFAULT_CHUNK_MAX_CHARS = 2400;
export const ADAPTIVE_MAX_CHUNK_CHARS = 6400;
export const ADAPTIVE_TARGET_MAX_CHUNKS = 60;
export const DEFAULT_READ_BUDGET_CHARS = 32_000;
export const DEFAULT_SEARCH_BUDGET_CHARS = 48_000;
export const DEFAULT_CONCURRENCY = 15;
export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 20;
export const DEFAULT_SEARCH_MAX_FILES = 5;
export const HARD_MAX_SEARCH_FILES = 12;
export const MAX_STAGE1_FILES = 200;
export const MIN_STAGE1_RELEVANCE = 0.2;
export const DEFAULT_API_URL = "https://api.typesafe.ai/v1/systemone";
export const DEFAULT_MODEL = "jev-latest";
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const THRESHOLD_BANDS: Readonly<Record<ThresholdPreset, ThresholdBand>> = {
  strict: { fullMin: 0.8, skeletonMin: 0.5 },
  balanced: { fullMin: 0.7, skeletonMin: 0.35 },
  wide: { fullMin: 0.55, skeletonMin: 0.25 },
};

export function resolveThresholdBand(preset: ThresholdPreset = "balanced"): ThresholdBand {
  return THRESHOLD_BANDS[preset];
}

export function classifyChunkTier(
  score: number,
  pinned: boolean,
  band: ThresholdBand,
): ChunkTier {
  if (pinned) return "PIN";
  if (score >= band.fullMin) return "FULL";
  if (score >= band.skeletonMin) return "SKELETON";
  return "DROP";
}

export function clampSearchFileLimit(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_SEARCH_MAX_FILES;
  }
  const rounded = Math.floor(requested);
  if (rounded < 1) return 1;
  if (rounded > HARD_MAX_SEARCH_FILES) return HARD_MAX_SEARCH_FILES;
  return rounded;
}

export function clampConcurrency(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_CONCURRENCY;
  }
  const rounded = Math.floor(requested);
  if (rounded < MIN_CONCURRENCY) return MIN_CONCURRENCY;
  if (rounded > MAX_CONCURRENCY) return MAX_CONCURRENCY;
  return rounded;
}

export function parseThresholdPreset(raw?: string): ThresholdPreset {
  if (raw === undefined || raw === "") return "balanced";
  if (raw === "strict" || raw === "balanced" || raw === "wide") {
    return raw;
  }
  throw new Error(`Invalid threshold "${raw}". Expected "strict", "balanced", or "wide".`);
}

export function resolveEffectiveChunkMaxChars(
  contentLength: number,
  explicitMaxChars?: number,
): number {
  if (explicitMaxChars !== undefined) {
    return explicitMaxChars;
  }
  const scaled = Math.ceil(contentLength / ADAPTIVE_TARGET_MAX_CHUNKS);
  return Math.max(DEFAULT_CHUNK_MAX_CHARS, Math.min(ADAPTIVE_MAX_CHUNK_CHARS, scaled));
}
