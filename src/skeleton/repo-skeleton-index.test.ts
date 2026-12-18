import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listWorkspaceSourceFiles } from "../infrastructure/workspace-fs.ts";
import { syncWorkspaceSkeletons } from "./repo-skeleton-index.ts";

let tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe("repo-skeleton-index", () => {
  test("caches skeletons by mtime+size and invalidates on modification or deletion", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-ws-"));
    const cacheDir = await mkdtemp(join(tmpdir(), "pith-cache-"));
    tempDirs.push(workspace, cacheDir);

    const alphaPath = join(workspace, "alpha.ts");
    const betaPath = join(workspace, "beta.ts");

    await writeFile(alphaPath, `export function computeTax(amount: number) { return amount * 0.1; }\n`);
    await writeFile(betaPath, `export class InvoiceMailer { send() { return true; } }\n`);

    // First sync: cold cache
    const files1 = await listWorkspaceSourceFiles(workspace);
    const sync1 = await syncWorkspaceSkeletons(workspace, cacheDir, files1, true);
    expect(sync1.skeletons.length).toBe(2);
    expect(sync1.cacheHits).toBe(0);
    expect(sync1.recomputed).toBe(2);
    expect(sync1.skeletons.find((s) => s.relativePath === "alpha.ts")?.summary).toContain(
      "computeTax",
    );

    // Second sync: unchanged -> 100% cache hit
    const files2 = await listWorkspaceSourceFiles(workspace);
    const sync2 = await syncWorkspaceSkeletons(workspace, cacheDir, files2, true);
    expect(sync2.cacheHits).toBe(2);
    expect(sync2.recomputed).toBe(0);

    // Modify alpha.ts -> only alpha recomputed
    await writeFile(
      alphaPath,
      `export function computeTax(amount: number) { return amount * 0.15; }\nexport function applyDiscount() { return 0; }\n`,
    );
    const files3 = await listWorkspaceSourceFiles(workspace);
    const sync3 = await syncWorkspaceSkeletons(workspace, cacheDir, files3, true);
    expect(sync3.cacheHits).toBe(1);
    expect(sync3.recomputed).toBe(1);
    expect(sync3.skeletons.find((s) => s.relativePath === "alpha.ts")?.summary).toContain(
      "applyDiscount",
    );

    // Delete beta.ts -> pruned from cache
    await rm(betaPath);
    const files4 = await listWorkspaceSourceFiles(workspace);
    const sync4 = await syncWorkspaceSkeletons(workspace, cacheDir, files4, true);
    expect(sync4.skeletons.length).toBe(1);
    expect(sync4.cacheHits).toBe(1);
    expect(sync4.recomputed).toBe(0);
  });

  test("uses real Tree-sitter structure extraction (captures symbols beyond line 15 fallback window)", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-ast-sk-"));
    const cacheDir = await mkdtemp(join(tmpdir(), "pith-ast-sk-cache-"));
    tempDirs.push(workspace, cacheDir);

    const paddingLines = Array.from({ length: 24 }, (_, i) => `const pad${i} = ${i};`);
    const source = [
      ...paddingLines,
      `export class DeepSettlementEngine {`,
      `  reconcileLedger(batchId: string): boolean {`,
      `    return batchId.length > 0;`,
      `  }`,
      `}`,
    ].join("\n");
    await writeFile(join(workspace, "settlement.ts"), source);

    const files = await listWorkspaceSourceFiles(workspace);
    const sync = await syncWorkspaceSkeletons(workspace, cacheDir, files, true);
    const summary = sync.skeletons[0]?.summary ?? "";

    // Must contain AST-extracted line marker [L25] & method signature, proving no 15-line fallback
    expect(summary).toContain("[L25]");
    expect(summary).toContain("DeepSettlementEngine");
    expect(summary).toContain("reconcileLedger");
  });
});
