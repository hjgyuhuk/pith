import { describe, expect, test } from "bun:test";
import { parseSourceTree } from "../infrastructure/treesitter-pack.ts";
import { resolveEffectiveChunkMaxChars } from "../shared/thresholds.ts";
import { chunkPlainTextByLines, chunkSyntaxTree } from "./cst-chunker.ts";

describe("cst-chunker", () => {
  test("pins imports and generates Class > Method breadcrumbs for TypeScript", () => {
    const source = [
      `import { createHash } from "node:crypto";`,
      `import type { Session } from "./types.ts";`,
      ``,
      `// 中文注释验证 UTF-8 字节偏移不会错位`,
      `export class AuthService {`,
      `  login(user: string): string {`,
      `    const digest = createHash("sha256").update(user).digest("hex");`,
      `    return digest.repeat(2);`,
      `  }`,
      ``,
      `  refreshToken(token: string): string {`,
      `    const cleaned = token.trim();`,
      `    return cleaned + "::refreshed";`,
      `  }`,
      ``,
      `  revokeAllSessions(userId: string): boolean {`,
      `    const key = "revoke:" + userId;`,
      `    return key.length > 0;`,
      `  }`,
      `}`,
    ].join("\n");

    const tree = parseSourceTree("typescript", source);
    expect(tree).not.toBeNull();
    if (!tree) return;

    // Force splitting inside AuthService by setting a tight maxChars
    const chunks = chunkSyntaxTree(tree, source, "typescript", "auth.ts", 180);
    expect(chunks.length).toBeGreaterThanOrEqual(4);

    const pinnedChunks = chunks.filter((c) => c.pinned);
    expect(pinnedChunks.length).toBe(2);
    expect(pinnedChunks[0]?.text).toContain("import { createHash }");
    expect(pinnedChunks[1]?.text).toContain("import type { Session }");

    const breadcrumbs = chunks.map((c) => c.breadcrumb);
    expect(breadcrumbs.some((b) => b.includes("AuthService") && b.includes("refreshToken"))).toBe(
      true,
    );

    // Monotonic non-overlapping 1-based line ranges
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i]!.startLine).toBeGreaterThan(chunks[i - 1]!.endLine);
    }
  });

  test("generates $.a.b.c JSON path breadcrumbs when splitting large JSON", () => {
    const source = JSON.stringify(
      {
        database: {
          primary: { host: "db-1.internal", port: 5432, poolSize: 32, ssl: true },
          replica: { host: "db-2.internal", port: 5432, poolSize: 16, ssl: true },
        },
        billing: {
          provider: "stripe",
          webhookSecret: "whsec_placeholder",
          retryAttempts: 5,
        },
      },
      null,
      2,
    );

    const tree = parseSourceTree("json", source);
    expect(tree).not.toBeNull();
    if (!tree) return;

    const chunks = chunkSyntaxTree(tree, source, "json", "config.json", 140);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.some((c) => c.breadcrumb.startsWith("$.database"))).toBe(true);
    expect(chunks.some((c) => c.breadcrumb.startsWith("$.billing"))).toBe(true);
  });

  test("does not pin namespace containers as a single unsplit chunk", () => {
    const source = [
      `namespace Payments {`,
      `  export function calcFee(a: number) {`,
      `    const r = a * 0.029 + 30;`,
      `    return Math.round(r);`,
      `  }`,
      `  export function refundOrder(id: string) {`,
      `    const key = "refund:" + id.trim();`,
      `    return key.length > 7;`,
      `  }`,
      `  export function settleBatch(ids: string[]) {`,
      `    return ids.map((x) => x.trim()).filter(Boolean);`,
      `  }`,
      `}`,
    ].join("\n");

    const tree = parseSourceTree("typescript", source);
    expect(tree).not.toBeNull();
    if (!tree) return;

    const chunks = chunkSyntaxTree(tree, source, "typescript", "ns.ts", 140);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => !c.pinned)).toBe(true);
  });

  test("falls back cleanly to line-based chunking for plain text", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `log entry #${i + 1}: event payload data`);
    const content = lines.join("\n");
    const chunks = chunkPlainTextByLines(content, "app.log", 200);

    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0]?.startLine).toBe(1);
    expect(chunks[chunks.length - 1]?.endLine).toBe(40);
    expect(chunks.every((c) => c.breadcrumb === "app.log")).toBe(true);
  });

  test("scales chunk maxChars adaptively within [2400, 6400] unless explicitly configured", () => {
    expect(resolveEffectiveChunkMaxChars(50_000)).toBe(2400);
    expect(resolveEffectiveChunkMaxChars(240_000)).toBe(4000);
    expect(resolveEffectiveChunkMaxChars(503_000)).toBe(6400);
    expect(resolveEffectiveChunkMaxChars(503_000, 1200)).toBe(1200);
  });
});
