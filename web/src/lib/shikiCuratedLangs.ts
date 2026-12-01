// Curated Shiki language registry replacing full shiki/langs bundle (keeps dist compact and offline-safe).
type LangLoader = () => Promise<{ default: unknown }>;

export interface CuratedLanguageInfo {
  id: string;
  name: string;
  aliases?: string[];
  import: LangLoader;
}

export const bundledLanguagesInfo: CuratedLanguageInfo[] = [
  { id: 'typescript', name: 'TypeScript', aliases: ['ts', 'cts', 'mts'], import: () => import('@shikijs/langs/typescript') },
  { id: 'tsx', name: 'TSX', import: () => import('@shikijs/langs/tsx') },
  { id: 'javascript', name: 'JavaScript', aliases: ['js', 'cjs', 'mjs'], import: () => import('@shikijs/langs/javascript') },
  { id: 'jsx', name: 'JSX', import: () => import('@shikijs/langs/jsx') },
  { id: 'json', name: 'JSON', import: () => import('@shikijs/langs/json') },
  { id: 'jsonc', name: 'JSON with Comments', import: () => import('@shikijs/langs/jsonc') },
  { id: 'yaml', name: 'YAML', aliases: ['yml'], import: () => import('@shikijs/langs/yaml') },
  { id: 'toml', name: 'TOML', import: () => import('@shikijs/langs/toml') },
  { id: 'python', name: 'Python', aliases: ['py'], import: () => import('@shikijs/langs/python') },
  { id: 'go', name: 'Go', import: () => import('@shikijs/langs/go') },
  { id: 'rust', name: 'Rust', aliases: ['rs'], import: () => import('@shikijs/langs/rust') },
  { id: 'shellscript', name: 'Shell', aliases: ['bash', 'sh', 'shell', 'zsh'], import: () => import('@shikijs/langs/shellscript') },
  { id: 'powershell', name: 'PowerShell', aliases: ['ps', 'ps1', 'pwsh'], import: () => import('@shikijs/langs/powershell') },
  { id: 'sql', name: 'SQL', import: () => import('@shikijs/langs/sql') },
  { id: 'css', name: 'CSS', import: () => import('@shikijs/langs/css') },
  { id: 'html', name: 'HTML', aliases: ['htm'], import: () => import('@shikijs/langs/html') },
  { id: 'markdown', name: 'Markdown', aliases: ['md'], import: () => import('@shikijs/langs/markdown') },
  { id: 'diff', name: 'Diff', aliases: ['patch'], import: () => import('@shikijs/langs/diff') },
  { id: 'xml', name: 'XML', aliases: ['svg'], import: () => import('@shikijs/langs/xml') },
];

export const bundledLanguagesBase: Record<string, LangLoader> = Object.fromEntries(
  bundledLanguagesInfo.map((info) => [info.id, info.import]),
);

export const bundledLanguagesAlias: Record<string, LangLoader> = Object.fromEntries(
  bundledLanguagesInfo.flatMap((info) => (info.aliases ?? []).map((alias) => [alias, info.import])),
);

export const bundledLanguages: Record<string, LangLoader> = {
  ...bundledLanguagesBase,
  ...bundledLanguagesAlias,
};

export default bundledLanguages;
