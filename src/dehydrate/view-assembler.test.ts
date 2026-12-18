import { describe, expect, test } from "bun:test";
import { classifyChunkTier, resolveThresholdBand } from "../shared/thresholds.ts";
import type { ScoredChunk } from "../shared/types.ts";
import { applyFullChunkBudget, assembleDehydratedView } from "./view-assembler.ts";

describe("view-assembler", () => {
  test("renders PIN/FULL verbatim, SKELETON with signature+score, and merges consecutive DROP chunks", () => {
    const sourceLines = [
      `import { db } from "./db.ts";`, // 1
      ``, // 2
      `export function login(u: string) {`, // 3
      `  return db.find(u);`, // 4
      `}`, // 5
      ``, // 6
      `export function normalizeKey(k: string) {`, // 7
      `  return k.trim().toLowerCase();`, // 8
      `}`, // 9
      ``, // 10
      `// Token refresh logic`, // 11
      `export async function refreshToken(id: string) {`, // 12
      `  const row = await db.get(id);`, // 13
      `  return row.token;`, // 14
      `}`, // 15
      ``, // 16
      `export function verifySignature(payload: string) {`, // 17
      `  return payload.startsWith("v1:");`, // 18
      `}`, // 19
    ];

    const band = resolveThresholdBand("balanced");
    const raw: Array<Omit<ScoredChunk, "tier">> = [
      {
        id: "c0",
        startLine: 1,
        endLine: 1,
        breadcrumb: "auth.ts",
        symbolNames: [],
        pinned: true,
        text: sourceLines[0]!,
        score: 1.0,
      },
      {
        id: "c1",
        startLine: 3,
        endLine: 5,
        breadcrumb: "login",
        symbolNames: ["login"],
        pinned: false,
        text: sourceLines.slice(2, 5).join("\n"),
        score: 0.12,
      },
      {
        id: "c2",
        startLine: 7,
        endLine: 9,
        breadcrumb: "normalizeKey",
        symbolNames: ["normalizeKey"],
        pinned: false,
        text: sourceLines.slice(6, 9).join("\n"),
        score: 0.21,
      },
      {
        id: "c3",
        startLine: 11,
        endLine: 15,
        breadcrumb: "refreshToken",
        symbolNames: ["refreshToken"],
        pinned: false,
        text: sourceLines.slice(10, 15).join("\n"),
        score: 0.52,
      },
      {
        id: "c4",
        startLine: 17,
        endLine: 19,
        breadcrumb: "verifySignature",
        symbolNames: ["verifySignature"],
        pinned: false,
        text: sourceLines.slice(16, 19).join("\n"),
        score: 0.91,
      },
    ];

    const scored: ScoredChunk[] = raw.map((c) => ({
      ...c,
      tier: classifyChunkTier(c.score, c.pinned, band),
    }));

    const result = assembleDehydratedView("src/auth.ts", "typescript", sourceLines, scored);

    expect(result.text).toContain(`  1 | import { db } from "./db.ts";`);
    expect(result.text).toContain(`// ... Lines 3-9 omitted (login, normalizeKey) ...`);
    expect(result.text).toContain(
      ` 12 | export async function refreshToken(id: string) {  // [SKELETON refreshToken, L11-L15, score=0.52]`,
    );
    expect(result.text).toContain(` 17 | export function verifySignature(payload: string) {`);
    expect(result.text).toContain(` 18 |   return payload.startsWith("v1:");`);
    expect(result.text).toContain(` 19 | }`);
    expect(result.keptLines).toBe(5);
  });

  test("never silently drops non-empty gaps before FULL/SKELETON and handles Rust/block comments & single-line SKELETON", () => {
    const sourceLines = [
      `// standalone file banner`, // 1 (uncovered gap before FULL)
      `/* multi-line`, // 2
      `   block comment */`, // 3
      `#[derive(Debug, Clone)]`, // 4
      `pub struct Token { id: u64 }`, // 5
      `pub const TIMEOUT_MS: u64 = 5000;`, // 6 (single-line SKELETON)
    ];

    const scored: ScoredChunk[] = [
      {
        id: "c1",
        startLine: 2,
        endLine: 5,
        breadcrumb: "Token",
        symbolNames: ["Token"],
        pinned: false,
        text: sourceLines.slice(1, 5).join("\n"),
        score: 0.5,
        tier: "SKELETON",
      },
      {
        id: "c2",
        startLine: 6,
        endLine: 6,
        breadcrumb: "TIMEOUT_MS",
        symbolNames: ["TIMEOUT_MS"],
        pinned: false,
        text: sourceLines[5]!,
        score: 0.45,
        tier: "SKELETON",
      },
    ];

    const result = assembleDehydratedView("src/token.rs", "rust", sourceLines, scored);
    // Line 1 gap before SKELETON is explicitly accounted for as omitted
    expect(result.text).toContain("// ... Lines 1-1 omitted ...");
    // Multi-line block comment skipped, Rust #[derive] kept as signature with breadcrumb
    expect(result.text).toContain(
      "  4 | #[derive(Debug, Clone)]  // [SKELETON Token, L2-L5, score=0.50]",
    );
    // Single-line SKELETON is rendered verbatim without [SKELETON ...] inflation
    expect(result.text).toContain("  6 | pub const TIMEOUT_MS: u64 = 5000;");
    expect(result.text).not.toContain("[SKELETON L6-L6");
  });

  test("threshold presets strict / balanced / wide classify boundary scores as expected", () => {
    expect(classifyChunkTier(0.6, false, resolveThresholdBand("strict"))).toBe("SKELETON");
    expect(classifyChunkTier(0.6, false, resolveThresholdBand("balanced"))).toBe("SKELETON");
    expect(classifyChunkTier(0.6, false, resolveThresholdBand("wide"))).toBe("FULL");
    expect(classifyChunkTier(0.05, true, resolveThresholdBand("strict"))).toBe("PIN");
  });

  test("applyFullChunkBudget demotes lowest-scoring FULL chunks, deducts fixedChars, protects top-1 per file, and annotates budget", () => {
    const makeChunk = (
      id: string,
      startLine: number,
      endLine: number,
      score: number,
      tier: ScoredChunk["tier"],
      len: number,
    ): ScoredChunk => ({
      id,
      startLine,
      endLine,
      breadcrumb: id,
      symbolNames: [id],
      pinned: tier === "PIN",
      text: "x".repeat(len),
      score,
      tier,
    });

    // File A has PIN(100) + 2 FULL chunks (0.95 len 500, 0.72 len 500)
    // File B has 2 FULL chunks (0.88 len 500, 0.75 len 500)
    // Plus fixedChars = 600 (e.g. bypassed short file) -> total = 2700, budget = 1800
    const budgeted = applyFullChunkBudget(
      [
        { groupKey: "a.ts", chunk: makeChunk("pinA", 1, 1, 1.0, "PIN", 100) },
        { groupKey: "a.ts", chunk: makeChunk("topA", 2, 10, 0.95, "FULL", 500) },
        { groupKey: "a.ts", chunk: makeChunk("lowA", 11, 20, 0.72, "FULL", 500) },
        { groupKey: "b.ts", chunk: makeChunk("topB", 1, 10, 0.88, "FULL", 500) },
        { groupKey: "b.ts", chunk: makeChunk("lowB", 11, 20, 0.75, "FULL", 500) },
      ],
      1800,
      600,
    );

    expect(budgeted.demotedCount).toBe(2);
    const byId = new Map(budgeted.entries.map((e) => [e.chunk.id, e.chunk]));
    expect(byId.get("pinA")?.tier).toBe("PIN");
    expect(byId.get("topA")?.tier).toBe("FULL");
    expect(byId.get("topB")?.tier).toBe("FULL");
    expect(byId.get("lowA")?.tier).toBe("SKELETON");
    expect(byId.get("lowA")?.budgetDemoted).toBe(true);
    expect(byId.get("lowB")?.tier).toBe("SKELETON");
    expect(byId.get("lowB")?.budgetDemoted).toBe(true);

    // Verify rendered view prints `score=0.72, budget` and `# BUDGET:` header
    const lines = Array.from({ length: 20 }, (_, i) => `export function fn${i + 1}() {}`);
    const fileAChunks = budgeted.entries
      .filter((e) => e.groupKey === "a.ts")
      .map((e) => e.chunk);
    const view = assembleDehydratedView("a.ts", "typescript", lines, fileAChunks, 0, {
      demotedCount: 1,
      budgetChars: 32_000,
    });
    expect(view.text).toContain("# BUDGET: demoted 1 FULL chunk(s) to SKELETON to stay within 32KB output budget");
    expect(view.text).toContain("score=0.72, budget]");
  });
});
