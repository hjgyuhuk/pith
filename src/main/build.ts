import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

type SupportedTarget = "darwin-arm64" | "linux-x64" | "linux-arm64" | "windows-x64" | "windows-arm64";
type BunCompileTarget = `bun-${SupportedTarget}`;

interface TargetSpec {
  readonly bunTarget: BunCompileTarget;
  readonly addonFile: string;
  readonly outputName: string;
}

const TARGET_SPECS: Readonly<Record<SupportedTarget, TargetSpec>> = {
  "darwin-arm64": {
    bunTarget: "bun-darwin-arm64",
    addonFile: "./ts-pack-core-node.darwin-arm64.node",
    outputName: "pith-darwin-arm64",
  },
  "linux-x64": {
    bunTarget: "bun-linux-x64",
    addonFile: "./ts-pack-core-node.linux-x64-gnu.node",
    outputName: "pith-linux-x64",
  },
  "linux-arm64": {
    bunTarget: "bun-linux-arm64",
    addonFile: "./ts-pack-core-node.linux-arm64-gnu.node",
    outputName: "pith-linux-arm64",
  },
  "windows-x64": {
    bunTarget: "bun-windows-x64",
    addonFile: "./ts-pack-core-node.win32-x64-msvc.node",
    outputName: "pith-windows-x64.exe",
  },
  "windows-arm64": {
    bunTarget: "bun-windows-arm64",
    addonFile: "./ts-pack-core-node.win32-arm64-msvc.node",
    outputName: "pith-windows-arm64.exe",
  },
};

const RELEASE_TARGETS: readonly SupportedTarget[] = ["darwin-arm64", "linux-x64", "windows-x64"];

function resolveHostTarget(): SupportedTarget {
  const plat = process.platform === "win32" ? "windows" : process.platform;
  const key = `${plat}-${process.arch}` as SupportedTarget;
  if (!(key in TARGET_SPECS)) {
    throw new Error(`Unsupported host platform/arch: ${process.platform}-${process.arch}`);
  }
  return key;
}

async function compileTargetBinary(
  projectRoot: string,
  spec: TargetSpec,
  outfile: string,
): Promise<void> {
  const staticNativeLoaderPlugin: Bun.BunPlugin = {
    name: `pith-static-ts-pack-${spec.bunTarget}`,
    setup(build) {
      build.onLoad({ filter: /tree-sitter-language-pack[/\\]index\.js$/ }, () => ({
        loader: "js",
        contents: [
          `"use strict";`,
          `const decorateBinding = require("./binding.cjs");`,
          `const nativeBinding = require(${JSON.stringify(spec.addonFile)});`,
          `module.exports = decorateBinding(nativeBinding);`,
        ].join("\n"),
      }));
    },
  };

  const result = await Bun.build({
    entrypoints: [resolve(projectRoot, "src/main/cli.ts")],
    compile: {
      target: spec.bunTarget,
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
    throw new Error(`Bun single-binary compilation failed for ${spec.bunTarget}.`);
  }

  console.log(`Built standalone binary (${spec.bunTarget}): ${outfile}`);
}

async function runBuild(): Promise<void> {
  const projectRoot = resolve(import.meta.dir, "../..");
  const distDir = resolve(projectRoot, "dist");
  mkdirSync(distDir, { recursive: true });

  const packIndexPath = resolve(
    projectRoot,
    "node_modules/@xberg-io/tree-sitter-language-pack/index.js",
  );
  if (!existsSync(packIndexPath)) {
    throw new Error(`Expected @xberg-io/tree-sitter-language-pack at ${packIndexPath}`);
  }

  const args = process.argv.slice(2);
  if (args.includes("--all")) {
    for (const targetKey of RELEASE_TARGETS) {
      const spec = TARGET_SPECS[targetKey];
      await compileTargetBinary(projectRoot, spec, resolve(distDir, spec.outputName));
    }
    return;
  }

  const targetArg = args.find((a) => a.startsWith("--target="))?.slice("--target=".length);
  if (targetArg) {
    if (!(targetArg in TARGET_SPECS)) {
      throw new Error(
        `Unknown target "${targetArg}". Supported: ${Object.keys(TARGET_SPECS).join(", ")}`,
      );
    }
    const spec = TARGET_SPECS[targetArg as SupportedTarget];
    await compileTargetBinary(projectRoot, spec, resolve(distDir, spec.outputName));
    return;
  }

  const hostKey = resolveHostTarget();
  const hostSpec = TARGET_SPECS[hostKey];
  const hostBinaryName = process.platform === "win32" ? "pith.exe" : "pith";
  await compileTargetBinary(projectRoot, hostSpec, resolve(distDir, hostBinaryName));
}

runBuild().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
