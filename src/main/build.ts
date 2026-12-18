import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

function resolveNativeAddonFilename(platform: string, arch: string): string {
  if (platform === "darwin" && arch === "arm64") {
    return "./ts-pack-core-node.darwin-arm64.node";
  }
  if (platform === "linux" && arch === "x64") {
    return "./ts-pack-core-node.linux-x64-gnu.node";
  }
  if (platform === "linux" && arch === "arm64") {
    return "./ts-pack-core-node.linux-arm64-gnu.node";
  }
  if (platform === "win32" && arch === "x64") {
    return "./ts-pack-core-node.win32-x64-msvc.node";
  }
  if (platform === "win32" && arch === "arm64") {
    return "./ts-pack-core-node.win32-arm64-msvc.node";
  }
  throw new Error(`Unsupported platform/arch for native tree-sitter addon: ${platform}-${arch}`);
}

async function compileSingleBinary(): Promise<void> {
  const projectRoot = resolve(import.meta.dir, "../..");
  const distDir = resolve(projectRoot, "dist");
  const binaryName = process.platform === "win32" ? "pith.exe" : "pith";
  const outfile = resolve(distDir, binaryName);
  mkdirSync(distDir, { recursive: true });

  const nativeAddonRel = resolveNativeAddonFilename(process.platform, process.arch);
  const packIndexPath = resolve(
    projectRoot,
    "node_modules/@xberg-io/tree-sitter-language-pack/index.js",
  );
  if (!existsSync(packIndexPath)) {
    throw new Error(`Expected @xberg-io/tree-sitter-language-pack at ${packIndexPath}`);
  }

  const staticNativeLoaderPlugin: Bun.BunPlugin = {
    name: "pith-static-ts-pack-addon",
    setup(build) {
      build.onLoad(
        { filter: /tree-sitter-language-pack[/\\]index\.js$/ },
        () => ({
          loader: "js",
          contents: [
            `"use strict";`,
            `const decorateBinding = require("./binding.cjs");`,
            `const nativeBinding = require(${JSON.stringify(nativeAddonRel)});`,
            `module.exports = decorateBinding(nativeBinding);`,
          ].join("\n"),
        }),
      );
    },
  };

  const result = await Bun.build({
    entrypoints: [resolve(projectRoot, "src/main/cli.ts")],
    compile: {
      outfile,
    },
    minify: true,
    sourcemap: "none",
    plugins: [staticNativeLoaderPlugin],
  });

  if (!result.success) {
    for (const log of result.logs) {
      console.error(log);
    }
    throw new Error("Bun single-binary compilation failed.");
  }

  console.log(`Built standalone binary: ${outfile}`);
}

compileSingleBinary().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
