import { AI_IMPORT, type FoundModel, looksLikeAi, modelEnvInSource, modelsInSource } from './models.js';
import type { SnapshotSource } from './snapshot.js';
import { isSourceFile } from './source-values.js';

/** Never the app: build output, dependencies and tests. */
const NEVER =
  /(^|\/)(node_modules|dist|build|out|coverage|\.next|\.venv|venv|site-packages|__pycache__|vendor|tests?|__tests__|e2e|fixtures?|__mocks__|mocks)\/|\.(test|spec|stories|d)\.[cm]?[jt]sx?$|(^|\/)(test_[^/]*|conftest|[^/]*_test)\.py$/;
/** Seldom the app: used only when nothing else is found. */
const SELDOM =
  /(^|\/)(examples?|samples?|demos?|scripts?|seeds?|docs?|docs-site|migrations|benchmarks?|evals?|tools\/dev)\//;
const MAX_FILES = 2000;

export interface CodeFile {
  path: string;
  text: string;
  models: FoundModel[];
  /** It imports a model SDK. */
  ai: boolean;
}

export const isAppFile = (p: string) => !p.startsWith('.verctrl/') && !NEVER.test(p);
export const isSideFile = (p: string) => SELDOM.test(p);

/** The app's source files. Examples, samples and scripts only when `side` is true. */
export async function appCode(src: SnapshotSource, all: string[], side = false): Promise<CodeFile[]> {
  const out: CodeFile[] = [];
  const files = all.filter((f) => isSourceFile(f) && isAppFile(f) && isSideFile(f) === side);
  for (const path of files.slice(0, MAX_FILES)) {
    const text = await src.read(path);
    if (!text || text.length > 400_000) continue;
    out.push({ path, text, models: modelsInSource(text, path), ai: AI_IMPORT.test(text) });
  }
  return out;
}

const ANY_LANGUAGE =
  /\.(go|rb|php|java|kt|kts|cs|rs|swift|scala|ex|exs|dart|vue|svelte|astro|ipynb|sh|lua|cpp|cc|r|jl|clj)$/i;

/** Whether anything in the project talks to an AI model, in whatever language it is written. */
export async function usesAi(src: SnapshotSource, all: string[], code: CodeFile[]): Promise<boolean> {
  if (code.some((f) => f.ai || f.models.length || looksLikeAi(f.text, f.path))) return true;
  const others = all.filter((f) => ANY_LANGUAGE.test(f) && isAppFile(f));
  for (const path of others.slice(0, MAX_FILES)) {
    const text = await src.read(path);
    if (text && text.length <= 2_000_000 && looksLikeAi(text, path)) return true;
  }
  return false;
}

/** A price list or a model picker names many models and is not where the app chooses one. */
const isCatalogue = (f: CodeFile) => new Set(f.models.map((m) => m.name)).size > 6;

/** The files that decide which models the app uses, the likeliest main one first. */
export function modelFiles(code: CodeFile[], promptFile?: string): CodeFile[] {
  const score = (f: CodeFile) =>
    (f.path === promptFile ? 8 : 0) +
    (f.ai ? 4 : 0) +
    (f.models.length ? 2 : 0) -
    f.path.split('/').length / 10;
  return code
    .filter((f) => (f.models.length && !isCatalogue(f)) || (f.ai && modelEnvInSource(f.text, f.path)))
    .sort((a, b) => score(b) - score(a) || a.path.localeCompare(b.path));
}
