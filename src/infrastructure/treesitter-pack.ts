import {
  detectLanguageFromContent,
  detectLanguageFromPath,
  Pack,
  type ProcessResult,
  type Tree,
} from "@xberg-io/tree-sitter-language-pack";

let sharedPack: Pack | null = null;

function obtainLanguagePack(): Pack {
  if (sharedPack === null) {
    sharedPack = Pack.new();
  }
  return sharedPack;
}

export function detectSourceLanguage(filePath: string, content: string): string | null {
  const fromPath = detectLanguageFromPath(filePath);
  if (fromPath) return fromPath;
  return detectLanguageFromContent(content);
}

export function parseSourceTree(language: string, content: string): Tree | null {
  try {
    const pack = obtainLanguagePack();
    const parser = pack.parser(language);
    return parser.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[pith] tree-sitter parse fallback for "${language}": ${message}`);
    return null;
  }
}

export function extractFileStructure(language: string, content: string): ProcessResult | null {
  try {
    const pack = obtainLanguagePack();
    // Omit `features` to use default (structure/imports/exports): in @xberg-io/tree-sitter-language-pack@2.2.0
    // passing an explicit `features` array triggers a NAPI PascalCase serialization bug.
    return pack.process(content, { language });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[pith] tree-sitter structure fallback for "${language}": ${message}`);
    return null;
  }
}
