export const bundledLanguages = {};
export const bundledLanguagesBase = {};
export const bundledLanguagesAlias = {};
export const bundledLanguagesInfo: unknown[] = [];
export const themes: Record<string, unknown> = {};
export const isSupportedLanguage = () => false;
export const registerLanguages = async () => undefined;
export const codeToTokens = () => ({ tokens: [], bg: '', fg: '' });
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
