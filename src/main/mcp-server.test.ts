import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { loadPithConfig } from "../infrastructure/config.ts";
import type { FetchLike } from "../infrastructure/jev-client.ts";
import { createPithMcpServer } from "./mcp-server.ts";

let tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe("pith MCP server", () => {
  test("lists read_smart & search_smart with routing boundaries and executes tool calls", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pith-mcp-"));
    const cacheDir = await mkdtemp(join(tmpdir(), "pith-mcp-cache-"));
    tempDirs.push(workspace, cacheDir);

    await writeFile(
      join(workspace, "hello.ts"),
      `export function greetUser(name: string) {\n  return "Hello " + name;\n}\n`,
    );

    const mockFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          model: "jev-mock",
          answers: { relevant: { type: "noul", noul: 0.95 } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const config = loadPithConfig({
      workspaceRoot: workspace,
      cacheDir,
      apiKey: "test-key",
    });

    const server = createPithMcpServer(config, mockFetch);
    const client = new Client({ name: "pith-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const instructions = client.getInstructions();
    expect(instructions).toContain("pith outline <path> --root <dir>");
    expect(instructions).toContain("pith read <path> --root <dir>");
    expect(instructions).toContain("pith search --root <dir>");

    const toolsList = await client.listTools();
    const names = toolsList.tools.map((t) => t.name).sort();
    expect(names).toEqual(["read_outline", "read_smart", "search_smart"]);

    const outlineTool = toolsList.tools.find((t) => t.name === "read_outline");
    expect(outlineTool?.description).toContain("pith outline <path> --root <dir>");

    const outlineResult = await client.callTool({
      name: "read_outline",
      arguments: { path: "hello.ts" },
    });
    expect(outlineResult.isError).not.toBe(true);
    const outlineText =
      Array.isArray(outlineResult.content) && outlineResult.content[0]?.type === "text"
        ? outlineResult.content[0].text
        : "";
    expect(outlineText).toContain("greetUser");
    expect(outlineText).toContain("0 API calls");

    const readTool = toolsList.tools.find((t) => t.name === "read_smart");
    expect(readTool?.description).toContain("read_file");
    expect(readTool?.description).toContain("grep");
    expect(readTool?.description).toContain("pith read <path> --root <dir>");

    const searchTool = toolsList.tools.find((t) => t.name === "search_smart");
    expect(searchTool?.description).toContain("pith search --root <dir>");

    const escapedOutline = await client.callTool({
      name: "read_outline",
      arguments: { path: "../outside.ts" },
    });
    expect(escapedOutline.isError).toBe(true);
    const escapedOutlineText =
      Array.isArray(escapedOutline.content) && escapedOutline.content[0]?.type === "text"
        ? escapedOutline.content[0].text
        : "";
    expect(escapedOutlineText).toContain("escapes workspace root");
    expect(escapedOutlineText).toContain("pith outline <path> --root <dir>");

    const escapedRead = await client.callTool({
      name: "read_smart",
      arguments: { path: "../outside.ts", intent: "inspect external file" },
    });
    expect(escapedRead.isError).toBe(true);
    const escapedReadText =
      Array.isArray(escapedRead.content) && escapedRead.content[0]?.type === "text"
        ? escapedRead.content[0].text
        : "";
    expect(escapedReadText).toContain("escapes workspace root");
    expect(escapedReadText).toContain("pith read <path> --root <dir>");

    const readResult = await client.callTool({
      name: "read_smart",
      arguments: { path: "hello.ts", intent: "greeting function" },
    });
    expect(readResult.isError).not.toBe(true);
    const readText =
      Array.isArray(readResult.content) && readResult.content[0]?.type === "text"
        ? readResult.content[0].text
        : "";
    expect(readText).toContain("greetUser");

    const searchResult = await client.callTool({
      name: "search_smart",
      arguments: { intent: "user greeting", max_files: 3 },
    });
    expect(searchResult.isError).not.toBe(true);
    const searchText =
      Array.isArray(searchResult.content) && searchResult.content[0]?.type === "text"
        ? searchResult.content[0].text
        : "";
    expect(searchText).toContain("hello.ts");

    await client.close();
    await server.close();
  });
});
