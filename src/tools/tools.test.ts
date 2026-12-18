import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPithConfig } from "../infrastructure/config.ts";
import { type FetchLike, JevApiError, scoreRelevanceBatch } from "../infrastructure/jev-client.ts";
import { listWorkspaceSourceFiles } from "../infrastructure/workspace-fs.ts";
import { extractSingleFileOutline } from "./read-outline.ts";
import { dehydrateSingleFile } from "./read-smart.ts";
import { searchWorkspaceSmart } from "./search-smart.ts";

let tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

function buildLargeTypeScriptFixture(): string {
  const parts: string[] = [
    `import { createHmac } from "node:crypto";`,
    `import type { AuthContext } from "./types.ts";`,
    ``,
  ];
  for (let i = 0; i < 45; i++) {
    parts.push(
      `export function unrelatedUtility${i}(input: string): string {`,
      `  const step1 = input.trim().toLowerCase();`,
      `  const step2 = step1.replace(/\\s+/g, "-");`,
      `  const step3 = step2 + "-${i}";`,
      `  const step4 = step3.slice(0, 64);`,
      `  const step5 = step4.repeat(1);`,
      `  const step6 = step5.split("-").join("_");`,
      `  return step6;`,
      `}`,
      ``,
    );
  }
  parts.push(
    `export function verifyWebhookSignature(secret: string, body: string, signature: string): boolean {`,
    `  const expected = createHmac("sha256", secret).update(body).digest("hex");`,
    `  return expected === signature;`,
    `}`,
    ``,
  );
  return parts.join("\n");
}

describe("read_smart & search_smart tools", () => {
  test("read_smart bypasses API for short files (< 12KB and < 350 lines)", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-short-"));
    tempDirs.push(workspace);
    await writeFile(join(workspace, "small.ts"), `export const answer = 42;\n`);

    let fetchCalls = 0;
    const mockFetch: FetchLike = async () => {
      fetchCalls++;
      return new Response("should not be called", { status: 500 });
    };

    const config = loadPithConfig({ workspaceRoot: workspace, apiKey: "" });
    const result = await dehydrateSingleFile(
      { path: "small.ts", intent: "find answer constant" },
      config,
      mockFetch,
    );

    expect(fetchCalls).toBe(0);
    expect(result.bypassed).toBe(true);
    expect(result.scoredChunks).toBe(0);
    expect(result.text).toContain("  1 | export const answer = 42;");
  });

  test("read_smart dehydrates large file with bounded concurrency and preserves imports + relevant function", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-large-"));
    tempDirs.push(workspace);
    const fixture = buildLargeTypeScriptFixture();
    await writeFile(join(workspace, "billing.ts"), fixture);

    let active = 0;
    let maxObservedConcurrency = 0;
    const mockFetch: FetchLike = async (_url, init) => {
      active++;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, active);
      await Bun.sleep(5);
      active--;

      const body = JSON.parse(String(init?.body)) as {
        state: { content: string };
      };
      const isRelevant = body.state.content.includes("verifyWebhookSignature");
      return new Response(
        JSON.stringify({
          model: "jev-mock",
          answers: {
            relevant: { type: "noul", noul: isRelevant ? 0.94 : 0.08 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const config = loadPithConfig({
      workspaceRoot: workspace,
      apiKey: "test-key",
      concurrency: 4,
    });
    const result = await dehydrateSingleFile(
      { path: "billing.ts", intent: "how webhook signatures are verified" },
      config,
      mockFetch,
    );

    expect(result.bypassed).toBe(false);
    expect(result.scoredChunks).toBeGreaterThan(3);
    expect(maxObservedConcurrency).toBeLessThanOrEqual(4);
    expect(result.text).toContain(`import { createHmac } from "node:crypto";`);
    expect(result.text).toContain("verifyWebhookSignature");
    expect(result.text).toContain("omitted");
    expect(result.keptLines).toBeLessThan(result.totalLines);
  });

  test("read_smart propagates 401 authentication error explicitly", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-auth-"));
    tempDirs.push(workspace);
    await writeFile(join(workspace, "big.ts"), buildLargeTypeScriptFixture());

    const mockFetch: FetchLike = async () =>
      new Response("Unauthorized", { status: 401 });

    const config = loadPithConfig({ workspaceRoot: workspace, apiKey: "bad-key" });
    await expect(
      dehydrateSingleFile({ path: "big.ts", intent: "check auth" }, config, mockFetch),
    ).rejects.toBeInstanceOf(JevApiError);
  });

  test("read_smart rejects path traversal outside workspace root", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-escape-"));
    tempDirs.push(workspace);
    const config = loadPithConfig({ workspaceRoot: workspace, apiKey: "k" });
    await expect(
      dehydrateSingleFile({ path: "../../etc/passwd", intent: "read" }, config),
    ).rejects.toThrow("escapes workspace root");
  });

  test("search_smart screens files in stage 1, respects scope & .gitignore, and dehydrates top candidates", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-search-"));
    const cacheDir = await mkdtemp(join(tmpdir(), "pith-search-cache-"));
    tempDirs.push(workspace, cacheDir);

    await mkdir(join(workspace, "src/auth"), { recursive: true });
    await mkdir(join(workspace, "src/ui"), { recursive: true });
    await writeFile(join(workspace, ".gitignore"), "ignored.ts\n");
    await writeFile(join(workspace, "ignored.ts"), `export const secret = 1;\n`);
    await writeFile(
      join(workspace, "src/auth/jwt.ts"),
      `export function signJwtToken(sub: string) { return "jwt:" + sub; }\n`,
    );
    await writeFile(
      join(workspace, "src/ui/button.ts"),
      `export function renderButton(label: string) { return "<button>" + label + "</button>"; }\n`,
    );

    const mockFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        state: Record<string, { path?: string } | string>;
        questions: Record<string, unknown>;
      };
      const answers: Record<string, { type: "noul"; noul: number }> = {};
      for (const qKey of Object.keys(body.questions)) {
        const entry = qKey === "relevant" ? body.state : (body.state[qKey] as { path?: string });
        const path = typeof entry === "object" && entry && "path" in entry ? String(entry.path) : "";
        answers[qKey] = { type: "noul", noul: path.includes("jwt.ts") ? 0.92 : 0.05 };
      }
      return new Response(
        JSON.stringify({ model: "jev-mock", answers }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const config = loadPithConfig({
      workspaceRoot: workspace,
      cacheDir,
      apiKey: "test-key",
    });

    const result = await searchWorkspaceSmart(
      { intent: "JWT token signing", scope: "src/**", max_files: 5 },
      config,
      mockFetch,
    );

    expect(result.scannedFiles).toBe(2);
    expect(result.selectedFiles.length).toBe(1);
    expect(result.selectedFiles[0]?.path).toBe("src/auth/jwt.ts");
    expect(result.text).toContain("signJwtToken");
    expect(result.text).not.toContain("ignored.ts");
  });

  test("rejects symlinks escaping workspace root while allowing literal '..notes.ts' inside root", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-sym-ws-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "pith-sym-out-"));
    tempDirs.push(workspace, outsideDir);

    const secretFile = join(outsideDir, "secret.txt");
    await writeFile(secretFile, "top secret");
    await symlink(secretFile, join(workspace, "leak.txt"));
    await writeFile(join(workspace, "..notes.ts"), `export const note = "ok";\n`);

    const config = loadPithConfig({ workspaceRoot: workspace, apiKey: "" });

    await expect(
      dehydrateSingleFile({ path: "leak.txt", intent: "read secret" }, config),
    ).rejects.toThrow("symlink outside workspace root");

    const literalResult = await dehydrateSingleFile(
      { path: "..notes.ts", intent: "read note" },
      config,
    );
    expect(literalResult.bypassed).toBe(true);
    expect(literalResult.text).toContain(`export const note = "ok";`);
  });

  test("search_smart Stage 2 flattens chunks across files so concurrency never multiplies", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-conc-"));
    const cacheDir = await mkdtemp(join(tmpdir(), "pith-conc-cache-"));
    tempDirs.push(workspace, cacheDir);

    const bigFixture = buildLargeTypeScriptFixture();
    await writeFile(join(workspace, "a.ts"), bigFixture);
    await writeFile(join(workspace, "b.ts"), bigFixture);
    await writeFile(join(workspace, "c.ts"), bigFixture);

    let active = 0;
    let peak = 0;
    const mockFetch: FetchLike = async (_url, init) => {
      active++;
      peak = Math.max(peak, active);
      await Bun.sleep(4);
      active--;
      const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
      const answers: Record<string, { type: "noul"; noul: number }> = {};
      for (const qKey of Object.keys(body.questions)) {
        answers[qKey] = { type: "noul", noul: 0.85 };
      }
      return new Response(
        JSON.stringify({ model: "jev-mock", answers }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const config = loadPithConfig({
      workspaceRoot: workspace,
      cacheDir,
      apiKey: "test-key",
      concurrency: 3,
    });

    await searchWorkspaceSmart(
      { intent: "webhook signature", max_files: 3 },
      config,
      mockFetch,
    );
    expect(peak).toBeLessThanOrEqual(3);
  });

  test("scoreRelevanceBatch aborts remaining workers immediately on 401 and honors 429 Retry-After", async () => {
    const config = loadPithConfig({ apiKey: "k", concurrency: 2 });
    const candidates = Array.from({ length: 20 }, (_, i) => ({
      id: `c${i}`,
      path: "f.ts",
      breadcrumb: "f.ts",
      lineRange: `${i + 1}-${i + 1}`,
      content: `const x${i} = ${i};`,
    }));

    let callsOn401 = 0;
    const authFailFetch: FetchLike = async () => {
      callsOn401++;
      return new Response("Unauthorized", { status: 401 });
    };

    await expect(
      scoreRelevanceBatch(candidates, "test", config, "chunk", authFailFetch),
    ).rejects.toBeInstanceOf(JevApiError);
    // With concurrency 2, at most the initial 2 in-flight workers should fire before aborting
    expect(callsOn401).toBeLessThanOrEqual(2);

    let attempts = 0;
    const retry429Fetch: FetchLike = async () => {
      attempts++;
      if (attempts === 1) {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "0" },
        });
      }
      return new Response(
        JSON.stringify({
          model: "jev-mock",
          answers: { relevant: { type: "noul", noul: 0.77 } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const retried = await scoreRelevanceBatch(
      [candidates[0]!],
      "test",
      config,
      "chunk",
      retry429Fetch,
    );
    expect(attempts).toBe(2);
    expect(retried.scores.get("c0")).toBe(0.77);
    expect(retried.degradedIds.size).toBe(0);
  });

  test("read_smart degrades an isolated transient 502 chunk to SKELETON with explicit warning instead of failing the whole file", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-degrade-"));
    tempDirs.push(workspace);
    await writeFile(join(workspace, "billing.ts"), buildLargeTypeScriptFixture());

    let callCount = 0;
    const partialFailFetch: FetchLike = async (_url, init) => {
      callCount++;
      const body = JSON.parse(String(init?.body)) as { state: { content: string } };
      // Force one specific unrelated chunk to fail with 502 across all retries
      if (body.state.content.includes("unrelatedUtility10(")) {
        return new Response("Bad Gateway", { status: 502 });
      }
      const isRelevant = body.state.content.includes("verifyWebhookSignature");
      return new Response(
        JSON.stringify({
          model: "jev-mock",
          answers: { relevant: { type: "noul", noul: isRelevant ? 0.92 : 0.1 } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const config = loadPithConfig({ workspaceRoot: workspace, apiKey: "test-key", concurrency: 4 });
    const result = await dehydrateSingleFile(
      { path: "billing.ts", intent: "verify webhook signature" },
      config,
      partialFailFetch,
    );

    expect(callCount).toBeGreaterThan(3);
    expect(result.text).toContain("# WARNING: 1 chunk(s) degraded to SKELETON");
    expect(result.text).toContain("degraded]");
    expect(result.text).toContain("verifyWebhookSignature");
  });

  test("search_smart Stage 1 guardrail stops when matched files exceed MAX_STAGE1_FILES and suggests scope buckets", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-guard-"));
    const cacheDir = await mkdtemp(join(tmpdir(), "pith-guard-cache-"));
    tempDirs.push(workspace, cacheDir);

    await mkdir(join(workspace, "api/controllers"), { recursive: true });
    await mkdir(join(workspace, "domain/models"), { recursive: true });
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 120; i++) {
      writes.push(writeFile(join(workspace, `api/controllers/c${i}.ts`), `export const c${i} = ${i};\n`));
    }
    for (let i = 0; i < 90; i++) {
      writes.push(writeFile(join(workspace, `domain/models/m${i}.ts`), `export const m${i} = ${i};\n`));
    }
    await Promise.all(writes);

    let fetchCalls = 0;
    const mockFetch: FetchLike = async () => {
      fetchCalls++;
      return new Response("should not be called", { status: 500 });
    };

    const config = loadPithConfig({ workspaceRoot: workspace, cacheDir, apiKey: "test-key" });
    const res = await searchWorkspaceSmart({ intent: "find order controller" }, config, mockFetch);

    expect(fetchCalls).toBe(0);
    expect(res.scannedFiles).toBe(210);
    expect(res.selectedFiles.length).toBe(0);
    expect(res.text).toContain("search_smart guardrail");
    expect(res.text).toContain("api/controllers (120 files)");
    expect(res.text).toContain("domain/models (90 files)");

    // Deep-scope drill-down: when scoped to a 2-level dir still exceeding 200 files, buckets drill into level 3
    await mkdir(join(workspace, "api/data/entities"), { recursive: true });
    await mkdir(join(workspace, "api/data/repos"), { recursive: true });
    const deepWrites: Promise<void>[] = [];
    for (let i = 0; i < 130; i++) {
      deepWrites.push(writeFile(join(workspace, `api/data/entities/e${i}.ts`), `export const e${i} = ${i};\n`));
    }
    for (let i = 0; i < 85; i++) {
      deepWrites.push(writeFile(join(workspace, `api/data/repos/r${i}.ts`), `export const r${i} = ${i};\n`));
    }
    await Promise.all(deepWrites);

    const deepRes = await searchWorkspaceSmart(
      { intent: "find entity", scope: "api/data" },
      config,
      mockFetch,
    );
    expect(deepRes.text).toContain("api/data/entities (130 files)");
    expect(deepRes.text).toContain("api/data/repos (85 files)");
  });

  test("strips UTF-8 BOM on read and skips .DS_Store, bin/obj, and binary extensions during scan", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-dotnet-"));
    tempDirs.push(workspace);

    await mkdir(join(workspace, "bin"), { recursive: true });
    await mkdir(join(workspace, "obj"), { recursive: true });
    await writeFile(join(workspace, "Program.cs"), "\uFEFFusing System;\nclass App {}\n");
    await writeFile(join(workspace, ".DS_Store"), "junk");
    await writeFile(join(workspace, "Spec.docx"), "PK\x03\x04binary");
    await writeFile(join(workspace, "bin/App.dll"), "MZ\x00binary");
    await writeFile(join(workspace, "obj/Generated.cs"), "class Gen {}");

    const config = loadPithConfig({ workspaceRoot: workspace, apiKey: "" });
    const readRes = await dehydrateSingleFile(
      { path: "Program.cs", intent: "entry point" },
      config,
    );
    expect(readRes.text).toContain("  1 | using System;");
    expect(readRes.text).not.toContain("\uFEFF");

    const discovered = await listWorkspaceSourceFiles(workspace);
    expect(discovered.map((f) => f.relativePath)).toEqual(["Program.cs"]);
  });

  test("honors nested .gitignore rules scoped to their own subdirectory", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-nested-gi-"));
    tempDirs.push(workspace);

    await mkdir(join(workspace, "api"), { recursive: true });
    await mkdir(join(workspace, "web"), { recursive: true });
    await writeFile(join(workspace, "api/.gitignore"), "generated.ts\n");
    await writeFile(join(workspace, "api/generated.ts"), "export const g = 1;\n");
    await writeFile(join(workspace, "api/controller.ts"), "export const c = 1;\n");
    await writeFile(join(workspace, "web/generated.ts"), "export const w = 1;\n");

    const discovered = await listWorkspaceSourceFiles(workspace);
    const paths = discovered.map((f) => f.relativePath);
    expect(paths).toContain("api/controller.ts");
    expect(paths).toContain("web/generated.ts");
    expect(paths).not.toContain("api/generated.ts");
  });

  test("packs file-mode Stage 1 candidates into multi-question Jev requests (<= 10 per pack)", async () => {
    const config = loadPithConfig({ apiKey: "k", concurrency: 5 });
    const candidates = Array.from({ length: 25 }, (_, i) => ({
      id: `src/mod${i}.ts`,
      path: `src/mod${i}.ts`,
      breadcrumb: `src/mod${i}.ts`,
      lineRange: "1-20",
      content: `File: src/mod${i}.ts\nexport function fn${i}() {}`,
    }));

    let httpCalls = 0;
    const packedFetch: FetchLike = async (_url, init) => {
      httpCalls++;
      const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
      const answers: Record<string, { type: "noul"; noul: number }> = {};
      for (const qKey of Object.keys(body.questions)) {
        answers[qKey] = { type: "noul", noul: 0.6 };
      }
      return new Response(JSON.stringify({ model: "jev-mock", answers }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const res = await scoreRelevanceBatch(candidates, "find mod", config, "file", packedFetch);
    expect(httpCalls).toBe(3);
    expect(res.scores.size).toBe(25);
    expect(res.degradedIds.size).toBe(0);
  });

  test("read_outline extracts nested code symbols and JSON top-level keys locally with zero API calls", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-outline-"));
    tempDirs.push(workspace);

    await writeFile(
      join(workspace, "service.ts"),
      [
        `export class OrderService {`,
        `  createOrder(id: string): boolean {`,
        `    return id.length > 0;`,
        `  }`,
        `  cancelOrder(id: string): void {}`,
        `}`,
        `export function formatCurrency(cents: number): string {`,
        `  return (cents / 100).toFixed(2);`,
        `}`,
      ].join("\n"),
    );

    await writeFile(
      join(workspace, "config.json"),
      JSON.stringify(
        {
          database: { host: "localhost", port: 5432 },
          cache: { ttlSeconds: 300 },
        },
        null,
        2,
      ),
    );

    const config = loadPithConfig({ workspaceRoot: workspace, apiKey: "" });
    const tsOutline = await extractSingleFileOutline({ path: "service.ts" }, config);
    expect(tsOutline.symbolCount).toBeGreaterThanOrEqual(4);
    expect(tsOutline.text).toContain("[L1-L6] Class: class OrderService");
    expect(tsOutline.text).toContain("  [L2-L4] Method: createOrder(id: string): boolean");
    expect(tsOutline.text).toContain("[L7-L9] Function: function formatCurrency");

    const jsonOutline = await extractSingleFileOutline({ path: "config.json" }, config);
    expect(jsonOutline.symbolCount).toBeGreaterThanOrEqual(4);
    expect(jsonOutline.text).toContain("[L2-L5] database");
    expect(jsonOutline.text).toContain("  [L3-L3] host");
    expect(jsonOutline.text).toContain("[L6-L8] cache");

    // Deep JSON respects explicit max_depth: 4 instead of capping at 2
    await writeFile(
      join(workspace, "deep.json"),
      JSON.stringify({ l1: { l2: { l3: { l4: "leaf" } } } }, null, 2),
    );
    const deepJson = await extractSingleFileOutline({ path: "deep.json", max_depth: 4 }, config);
    expect(deepJson.text).toContain("      [L5-L5] l4");

    // TOML preserves [table] and [[array_of_tables]] section headers with indented child keys
    await writeFile(
      join(workspace, "settings.toml"),
      [
        `[database]`,
        `host = "127.0.0.1"`,
        `port = 5432`,
        ``,
        `[[workers]]`,
        `name = "billing"`,
      ].join("\n"),
    );
    const tomlOutline = await extractSingleFileOutline({ path: "settings.toml" }, config);
    expect(tomlOutline.text).toContain("[L1-L4] [database]");
    expect(tomlOutline.text).toContain("  [L2-L2] host");
    expect(tomlOutline.text).toContain("[L5-L6] [[workers]]");
    expect(tomlOutline.text).toContain("  [L6-L6] name");
  });
});
