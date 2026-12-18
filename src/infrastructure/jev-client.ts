import type { PithConfig, ScoringCandidate, ScoringOutcome } from "../shared/types.ts";

export class JevApiError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(message: string, status: number, retryable: boolean) {
    super(message);
    this.name = "JevApiError";
    this.status = status;
    this.retryable = retryable;
  }
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

interface SystemOneNoulAnswer {
  readonly type?: string;
  readonly noul?: number;
}

interface SystemOneResponse {
  readonly model?: string;
  readonly answers?: Record<string, SystemOneNoulAnswer>;
}

const MAX_RETRIES = 2;
const BASE_RETRY_DELAY_MS = 350;
const MAX_RETRY_AFTER_MS = 10_000;
const MAX_FILES_PER_PACK = 10;
const MAX_PACK_CHARS = 10_000;

export function buildJevRelevancePayload(
  candidate: ScoringCandidate,
  intent: string,
  model: string,
  mode: "chunk" | "file",
): Record<string, unknown> {
  const criteria =
    mode === "chunk"
      ? {
          true: "Directly implements, configures, defines types for, or helps investigate/modify the intent",
          false: "Unrelated logic, boilerplate, or safe to omit for this intent",
        }
      : {
          true: "This file likely contains code, types, or config relevant to the intent",
          false: "This file is unrelated to the intent",
        };

  return {
    model,
    state: {
      path: candidate.path,
      breadcrumb: candidate.breadcrumb,
      lines: candidate.lineRange,
      content: candidate.content,
    },
    questions: {
      relevant: {
        type: "noul",
        instructions: `Is this ${mode === "chunk" ? "code/data chunk" : "file skeleton"} relevant to the intent: ${intent}`,
        criteria,
      },
    },
  };
}

export function buildPackedFileScreeningPayload(
  pack: readonly ScoringCandidate[],
  intent: string,
  model: string,
): Record<string, unknown> {
  const state: Record<string, unknown> = {};
  const questions: Record<string, unknown> = {};
  const criteria = {
    true: "This file likely contains code, types, or config relevant to the intent",
    false: "This file is unrelated to the intent",
  };

  for (let i = 0; i < pack.length; i++) {
    const candidate = pack[i]!;
    const slotKey = `f${i}`;
    state[slotKey] = {
      path: candidate.path,
      lines: candidate.lineRange,
      skeleton: candidate.content,
    };
    questions[slotKey] = {
      type: "noul",
      instructions: `Is file "${slotKey}" (${candidate.path}) relevant to the intent: ${intent}`,
      criteria,
    };
  }

  return { model, state, questions };
}

function packFileCandidates(candidates: readonly ScoringCandidate[]): ScoringCandidate[][] {
  const packs: ScoringCandidate[][] = [];
  let current: ScoringCandidate[] = [];
  let currentChars = 0;

  for (const candidate of candidates) {
    const itemChars = candidate.content.length + candidate.path.length + 64;
    if (
      current.length > 0 &&
      (current.length >= MAX_FILES_PER_PACK || currentChars + itemChars > MAX_PACK_CHARS)
    ) {
      packs.push(current);
      current = [candidate];
      currentChars = itemChars;
    } else {
      current.push(candidate);
      currentChars += itemChars;
    }
  }

  if (current.length > 0) {
    packs.push(current);
  }
  return packs;
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) {
    const delta = timestamp - Date.now();
    if (delta > 0) return Math.min(MAX_RETRY_AFTER_MS, delta);
  }
  return null;
}

function computeBackoffWithJitter(attempt: number, retryAfterMs: number | null): number {
  if (retryAfterMs !== null) {
    return retryAfterMs;
  }
  const base = BASE_RETRY_DELAY_MS * 2 ** attempt;
  const jitter = Math.floor(Math.random() * base * 0.4);
  return base + jitter;
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function postSystemOneWithRetries(
  payload: Record<string, unknown>,
  config: PithConfig,
  fetchImpl: FetchLike,
  batchSignal: AbortSignal,
): Promise<SystemOneResponse> {
  const body = JSON.stringify(payload);
  let lastError: unknown;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (batchSignal.aborted) {
      throw batchSignal.reason instanceof Error
        ? batchSignal.reason
        : new Error("Batch scoring aborted");
    }

    const timeoutSignal = AbortSignal.timeout(config.requestTimeoutMs);
    const combinedSignal = AbortSignal.any([batchSignal, timeoutSignal]);
    let retryAfterMs: number | null = null;

    try {
      const response = await fetchImpl(config.apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.apiKey}`,
        },
        body,
        signal: combinedSignal,
      });

      if (response.status === 401 || response.status === 403) {
        const detail = await response.text().catch(() => "");
        throw new JevApiError(
          `Jev API authentication failed (${response.status}): ${detail || "check PITH_API_KEY / TYPESAFE_API_KEY"}`,
          response.status,
          false,
        );
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        const retryable = response.status === 429 || response.status >= 500;
        if (response.status === 429) {
          retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        }
        const err = new JevApiError(
          `Jev API request failed (${response.status}): ${detail || response.statusText}`,
          response.status,
          retryable,
        );
        if (!retryable || attempt === MAX_RETRIES) {
          throw err;
        }
        lastError = err;
      } else {
        return (await response.json()) as SystemOneResponse;
      }
    } catch (error) {
      if (batchSignal.aborted) {
        throw batchSignal.reason instanceof Error ? batchSignal.reason : error;
      }
      if (error instanceof JevApiError && !error.retryable) {
        throw error;
      }
      lastError = error;
      if (attempt === MAX_RETRIES) {
        throw error;
      }
    }

    await sleepAbortable(computeBackoffWithJitter(attempt, retryAfterMs), batchSignal);
  }

  throw lastError instanceof Error ? lastError : new Error("Failed to reach Jev System One API");
}

async function scoreSingleCandidate(
  candidate: ScoringCandidate,
  intent: string,
  config: PithConfig,
  mode: "chunk" | "file",
  fetchImpl: FetchLike,
  batchSignal: AbortSignal,
): Promise<ScoringOutcome> {
  const payload = buildJevRelevancePayload(candidate, intent, config.model, mode);
  const parsed = await postSystemOneWithRetries(payload, config, fetchImpl, batchSignal);
  const noul = parsed.answers?.relevant?.noul;
  if (typeof noul !== "number" || !Number.isFinite(noul)) {
    throw new JevApiError(
      `Jev API returned malformed response for "${candidate.id}": missing numeric answers.relevant.noul`,
      200,
      false,
    );
  }
  return { id: candidate.id, score: Math.max(0, Math.min(1, noul)) };
}

async function scorePackedFileCandidates(
  pack: readonly ScoringCandidate[],
  intent: string,
  config: PithConfig,
  fetchImpl: FetchLike,
  batchSignal: AbortSignal,
): Promise<ScoringOutcome[]> {
  const payload = buildPackedFileScreeningPayload(pack, intent, config.model);
  const parsed = await postSystemOneWithRetries(payload, config, fetchImpl, batchSignal);
  const outcomes: ScoringOutcome[] = [];

  for (let i = 0; i < pack.length; i++) {
    const candidate = pack[i]!;
    const slotKey = `f${i}`;
    const noul = parsed.answers?.[slotKey]?.noul;
    if (typeof noul !== "number" || !Number.isFinite(noul)) {
      throw new JevApiError(
        `Jev API returned malformed packed response for "${candidate.id}": missing numeric answers.${slotKey}.noul`,
        200,
        false,
      );
    }
    outcomes.push({ id: candidate.id, score: Math.max(0, Math.min(1, noul)) });
  }
  return outcomes;
}

export interface BatchScoreResult {
  readonly scores: Map<string, number>;
  readonly degradedIds: Set<string>;
}

function isRetryableScoringFailure(error: unknown): boolean {
  if (error instanceof JevApiError) {
    return error.retryable;
  }
  return error instanceof Error;
}

export async function scoreRelevanceBatch(
  candidates: readonly ScoringCandidate[],
  intent: string,
  config: PithConfig,
  mode: "chunk" | "file" = "chunk",
  fetchImpl: FetchLike = fetch,
): Promise<BatchScoreResult> {
  if (candidates.length === 0) {
    return { scores: new Map(), degradedIds: new Set() };
  }
  if (!config.apiKey.trim()) {
    throw new JevApiError(
      "Missing Jev API key. Set PITH_API_KEY or TYPESAFE_API_KEY in the environment.",
      401,
      false,
    );
  }

  const scores = new Map<string, number>();
  const degradedIds = new Set<string>();
  const maxAllowedDegraded =
    candidates.length <= 1 ? 0 : Math.max(2, Math.floor(candidates.length * 0.2));
  const batchController = new AbortController();
  let firstFatalError: unknown = null;

  // Stage-1 file screening packs multiple skeletons per Jev request to cut RTTs by ~10x
  const units: ScoringCandidate[][] =
    mode === "file" && candidates.length > 1
      ? packFileCandidates(candidates)
      : candidates.map((c) => [c]);

  const workerCount = Math.min(config.concurrency, units.length);
  let cursor = 0;

  async function workerLoop(): Promise<void> {
    while (!batchController.signal.aborted) {
      const index = cursor++;
      if (index >= units.length) return;
      const unit = units[index];
      if (!unit || unit.length === 0) return;

      try {
        if (mode === "file" && unit.length > 1) {
          const outcomes = await scorePackedFileCandidates(
            unit,
            intent,
            config,
            fetchImpl,
            batchController.signal,
          );
          for (const outcome of outcomes) {
            scores.set(outcome.id, outcome.score);
          }
        } else {
          const outcome = await scoreSingleCandidate(
            unit[0]!,
            intent,
            config,
            mode,
            fetchImpl,
            batchController.signal,
          );
          scores.set(outcome.id, outcome.score);
        }
      } catch (error) {
        if (batchController.signal.aborted) {
          return;
        }
        if (
          isRetryableScoringFailure(error) &&
          degradedIds.size + unit.length <= maxAllowedDegraded
        ) {
          for (const item of unit) {
            degradedIds.add(item.id);
          }
          continue;
        }
        firstFatalError = error;
        batchController.abort(error);
        return;
      }
    }
  }

  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push(workerLoop());
  }
  await Promise.all(workers);

  if (firstFatalError !== null) {
    throw firstFatalError;
  }

  return { scores, degradedIds };
}
