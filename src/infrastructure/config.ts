import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  clampConcurrency,
  DEFAULT_API_URL,
  DEFAULT_MODEL,
  DEFAULT_REQUEST_TIMEOUT_MS,
} from "../shared/thresholds.ts";
import type { PithConfig } from "../shared/types.ts";

export interface PithConfigOverrides {
  readonly apiUrl?: string;
  readonly model?: string;
  readonly apiKey?: string;
  readonly workspaceRoot?: string;
  readonly concurrency?: number;
  readonly cacheDir?: string;
  readonly maxChunkChars?: number;
  readonly maxOutputChars?: number;
  readonly requestTimeoutMs?: number;
}

export function loadPithConfig(
  overrides: PithConfigOverrides = {},
  env: Record<string, string | undefined> = process.env,
): PithConfig {
  const rawConcurrency =
    overrides.concurrency ??
    (env.PITH_CONCURRENCY ? Number(env.PITH_CONCURRENCY) : undefined);

  const rawMaxChunkChars =
    overrides.maxChunkChars ??
    (env.PITH_MAX_CHUNK_CHARS ? Number(env.PITH_MAX_CHUNK_CHARS) : undefined);

  const maxChunkChars =
    rawMaxChunkChars !== undefined && Number.isFinite(rawMaxChunkChars) && rawMaxChunkChars >= 400
      ? Math.floor(rawMaxChunkChars)
      : undefined;

  const rawMaxOutputChars =
    overrides.maxOutputChars ??
    (env.PITH_MAX_OUTPUT_CHARS ? Number(env.PITH_MAX_OUTPUT_CHARS) : undefined);

  const maxOutputChars =
    rawMaxOutputChars !== undefined &&
    Number.isFinite(rawMaxOutputChars) &&
    rawMaxOutputChars >= 2000
      ? Math.floor(rawMaxOutputChars)
      : undefined;

  const rawTimeoutMs =
    overrides.requestTimeoutMs ??
    (env.PITH_TIMEOUT_MS ? Number(env.PITH_TIMEOUT_MS) : undefined);

  const requestTimeoutMs =
    rawTimeoutMs !== undefined && Number.isFinite(rawTimeoutMs) && rawTimeoutMs >= 1000
      ? Math.floor(rawTimeoutMs)
      : DEFAULT_REQUEST_TIMEOUT_MS;

  const defaultCacheDir = resolve(env.XDG_CACHE_HOME || resolve(homedir(), ".cache"), "pith");

  return {
    apiUrl: overrides.apiUrl || env.PITH_API_URL || DEFAULT_API_URL,
    model: overrides.model || env.PITH_MODEL || DEFAULT_MODEL,
    apiKey: overrides.apiKey ?? env.PITH_API_KEY ?? env.TYPESAFE_API_KEY ?? "",
    workspaceRoot: resolve(overrides.workspaceRoot || env.PITH_WORKSPACE || process.cwd()),
    concurrency: clampConcurrency(rawConcurrency),
    cacheDir: resolve(overrides.cacheDir || env.PITH_CACHE_DIR || defaultCacheDir),
    maxChunkChars,
    maxOutputChars,
    requestTimeoutMs,
  };
}
