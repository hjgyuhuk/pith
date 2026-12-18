import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import ignore from "ignore";
import type { FileSkeleton } from "../shared/types.ts";

const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "bin",
  "obj",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "target",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".pith-cache",
]);

const DEFAULT_IGNORED_FILES = new Set([
  ".DS_Store",
  "Thumbs.db",
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "go.sum",
]);

const DEFAULT_IGNORED_BINARY_EXTS = new Set([
  ".docx",
  ".xlsx",
  ".pptx",
  ".doc",
  ".xls",
  ".ppt",
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".tiff",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".dll",
  ".exe",
  ".pdb",
  ".so",
  ".dylib",
  ".a",
  ".o",
  ".obj",
  ".class",
  ".jar",
  ".war",
  ".wasm",
  ".nupkg",
  ".mp3",
  ".mp4",
  ".mov",
  ".avi",
  ".wav",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".sqlite",
  ".db",
]);

const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024; // 2MB cap for repo scanning
export const MAX_READ_FILE_BYTES = 10 * 1024 * 1024; // 10MB cap for read_smart OOM guard
const BINARY_PROBE_BYTES = 8192;

export class WorkspaceBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceBoundaryError";
  }
}

function isRelativePathOutsideRoot(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

export async function resolveSafeWorkspacePath(
  workspaceRoot: string,
  targetPath: string,
): Promise<{
  readonly absolutePath: string;
  readonly relativePath: string;
}> {
  const root = resolve(workspaceRoot);
  const lexicalAbsolute = isAbsolute(targetPath) ? resolve(targetPath) : resolve(root, targetPath);
  const lexicalRel = relative(root, lexicalAbsolute);
  if (isRelativePathOutsideRoot(lexicalRel)) {
    throw new WorkspaceBoundaryError(`Path "${targetPath}" escapes workspace root "${root}".`);
  }

  const realRoot = await realpath(root);
  const realTarget = await realpath(lexicalAbsolute);
  const realRel = relative(realRoot, realTarget);
  if (isRelativePathOutsideRoot(realRel)) {
    throw new WorkspaceBoundaryError(
      `Path "${targetPath}" resolves via symlink outside workspace root "${root}".`,
    );
  }

  return {
    absolutePath: realTarget,
    relativePath: lexicalRel.split(sep).join("/"),
  };
}

export async function readWorkspaceTextFile(
  absolutePath: string,
  maxBytes: number = MAX_READ_FILE_BYTES,
): Promise<{
  readonly content: string;
  readonly byteLength: number;
}> {
  const info = await stat(absolutePath);
  if (info.size > maxBytes) {
    throw new Error(
      `File "${absolutePath}" (${info.size} bytes) exceeds maximum readable limit (${maxBytes} bytes).`,
    );
  }
  const raw = await readFile(absolutePath);
  if (containsNullByte(raw)) {
    throw new Error(`File "${absolutePath}" appears to be binary and cannot be read as text.`);
  }
  const decoded = raw.toString("utf8");
  const content = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  return {
    content,
    byteLength: raw.byteLength,
  };
}

export function containsNullByte(buffer: Uint8Array): boolean {
  const limit = Math.min(buffer.byteLength, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

interface ScopedGitignore {
  readonly dirPrefix: string; // "" for root, "api" for api/.gitignore
  readonly matcher: ReturnType<typeof ignore>;
}

async function loadDirectoryGitignore(
  dirAbsPath: string,
  dirPrefix: string,
): Promise<ScopedGitignore | null> {
  try {
    const raw = await readFile(resolve(dirAbsPath, ".gitignore"), "utf8");
    const matcher = ignore();
    matcher.add(raw);
    return { dirPrefix, matcher };
  } catch {
    return null;
  }
}

function isIgnoredByGitignoreChain(
  chain: readonly ScopedGitignore[],
  relPath: string,
  isDir: boolean,
): boolean {
  for (const { dirPrefix, matcher } of chain) {
    const localRel = dirPrefix === "" ? relPath : relPath.slice(dirPrefix.length + 1);
    if (!localRel) continue;
    if (matcher.ignores(isDir ? `${localRel}/` : localRel)) {
      return true;
    }
  }
  return false;
}

function buildScopeMatcher(scope?: string): ((relPath: string) => boolean) | null {
  if (!scope || !scope.trim()) return null;
  const normalized = scope.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  if (!normalized) return null;

  const hasGlobMeta = /[*?[\]{}]/.test(normalized);
  if (!hasGlobMeta) {
    const prefix = `${normalized}/`;
    return (relPath: string) => relPath === normalized || relPath.startsWith(prefix);
  }

  const glob = new Bun.Glob(normalized);
  return (relPath: string) => glob.match(relPath);
}

export interface DiscoveredFile {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly mtimeMs: number;
  readonly size: number;
}

export async function listWorkspaceSourceFiles(
  workspaceRoot: string,
  scope?: string,
): Promise<DiscoveredFile[]> {
  const root = resolve(workspaceRoot);
  const scopeMatches = buildScopeMatcher(scope);
  const discovered: DiscoveredFile[] = [];

  async function walkDirectory(
    currentDir: string,
    dirPrefix: string,
    parentIgnores: readonly ScopedGitignore[],
  ): Promise<void> {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      // Skip unreadable or concurrently removed directories
      return;
    }

    const localIgnore = await loadDirectoryGitignore(currentDir, dirPrefix);
    const activeIgnores = localIgnore ? [...parentIgnores, localIgnore] : parentIgnores;

    for (const entry of entries) {
      const fullPath = resolve(currentDir, entry.name);
      const relPath = relative(root, fullPath).split(sep).join("/");

      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
        if (isIgnoredByGitignoreChain(activeIgnores, relPath, true)) continue;
        await walkDirectory(fullPath, relPath, activeIgnores);
        continue;
      }

      if (!entry.isFile()) continue;
      if (DEFAULT_IGNORED_FILES.has(entry.name)) continue;
      if (DEFAULT_IGNORED_BINARY_EXTS.has(extname(entry.name).toLowerCase())) continue;
      if (isIgnoredByGitignoreChain(activeIgnores, relPath, false)) continue;
      if (scopeMatches && !scopeMatches(relPath)) continue;

      let fileStat;
      try {
        fileStat = await stat(fullPath);
      } catch {
        // Skip files deleted or inaccessible during scan
        continue;
      }
      if (fileStat.size === 0 || fileStat.size > MAX_SCAN_FILE_BYTES) continue;

      discovered.push({
        absolutePath: fullPath,
        relativePath: relPath,
        mtimeMs: fileStat.mtimeMs,
        size: fileStat.size,
      });
    }
  }

  await walkDirectory(root, "", []);
  discovered.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return discovered;
}

export function resolveSkeletonCacheFile(cacheDir: string, workspaceRoot: string): string {
  const hash = createHash("sha256").update(resolve(workspaceRoot)).digest("hex").slice(0, 16);
  return resolve(cacheDir, `skeletons-${hash}.json`);
}

interface PersistedSkeletonCache {
  readonly version: 1;
  readonly workspaceRoot: string;
  readonly entries: Record<string, FileSkeleton>;
}

export async function readSkeletonCache(cachePath: string): Promise<Map<string, FileSkeleton>> {
  try {
    const raw = await readFile(cachePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedSkeletonCache>;
    if (parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== "object") {
      return new Map();
    }
    return new Map(Object.entries(parsed.entries));
  } catch {
    return new Map();
  }
}

export async function writeSkeletonCache(
  cachePath: string,
  workspaceRoot: string,
  entries: Map<string, FileSkeleton>,
): Promise<void> {
  await mkdir(dirname(cachePath), { recursive: true });
  const payload: PersistedSkeletonCache = {
    version: 1,
    workspaceRoot: resolve(workspaceRoot),
    entries: Object.fromEntries(entries.entries()),
  };
  const tempPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, JSON.stringify(payload), "utf8");
  await rename(tempPath, cachePath);
}
