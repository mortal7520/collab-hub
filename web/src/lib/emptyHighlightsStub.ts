export const bundledLanguages = {};
export const bundledLanguagesBase = {};
export const bundledLanguagesAlias = {};
export const bundledLanguagesInfo: unknown[] = [];

export const themes: Record<string, unknown> = {};

export function isSupportedLanguage() {
  return false;
}

export async function registerLanguages() {
  return undefined;
}

export function codeToTokens() {
  return { tokens: [], bg: '', fg: '' };
}

export class LiveTokenizer {}

export function createOnigurumaEngine() {
  throw new Error('shiki-wasm disabled in offline curated build');
}

export default {
  themes,
  isSupportedLanguage,
  registerLanguages,
  codeToTokens,
  LiveTokenizer,
  createOnigurumaEngine,
};
