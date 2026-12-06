// Curated Shiki language registry deduplicating JS/JSX/TS -> TSX (~520 KiB saved, 19 languages preserved).
type LangLoader = () => Promise<{ default: unknown }>;
export interface CuratedLanguageInfo { id: string; name: string; aliases?: string[]; import: LangLoader }

function wrapWithAliases(loader: LangLoader, aliases: string[]): LangLoader {
  return async () => {
    const mod = await loader();
    const raw = (mod as { default?: unknown }).default ?? mod;
    const list = Array.isArray(raw) ? raw : [raw];
    return {
      default: list.map((entry, idx) => {
        if (idx !== 0 || !entry || typeof entry !== 'object') return entry;
        const g = entry as Record<string, unknown>;
        const existing = Array.isArray(g.aliases) ? (g.aliases as string[]) : [];
        return { ...g, aliases: Array.from(new Set([...existing, ...aliases])) };
      }),
    };
  };
}

const TSX_ALIASES = ['typescript', 'ts', 'cts', 'mts', 'javascript', 'js', 'cjs', 'mjs', 'jsx'];
const loadTsx: LangLoader = wrapWithAliases(() => import('@shikijs/langs/tsx'), TSX_ALIASES);
const loadJson: LangLoader = wrapWithAliases(() => import('@shikijs/langs/json'), ['jsonc']);
const loadHtml: LangLoader = async () => {
  const [tsx, html] = await Promise.all([loadTsx(), import('@shikijs/langs/html')]);
  return { default: [...(tsx.default as unknown[]), ...html.default] };
};

export const bundledLanguagesInfo: CuratedLanguageInfo[] = [
  { id: 'tsx', name: 'TSX', aliases: TSX_ALIASES, import: loadTsx },
  { id: 'json', name: 'JSON', aliases: ['jsonc'], import: loadJson },
  { id: 'yaml', name: 'YAML', aliases: ['yml'], import: () => import('@shikijs/langs/yaml') },
  { id: 'toml', name: 'TOML', import: () => import('@shikijs/langs/toml') },
  { id: 'python', name: 'Python', aliases: ['py'], import: () => import('@shikijs/langs/python') },
  { id: 'go', name: 'Go', import: () => import('@shikijs/langs/go') },
  { id: 'rust', name: 'Rust', aliases: ['rs'], import: () => import('@shikijs/langs/rust') },
  { id: 'shellscript', name: 'Shell', aliases: ['bash', 'sh', 'shell', 'zsh'], import: () => import('@shikijs/langs/shellscript') },
  { id: 'powershell', name: 'PowerShell', aliases: ['ps', 'ps1', 'pwsh'], import: () => import('@shikijs/langs/powershell') },
  { id: 'sql', name: 'SQL', import: () => import('@shikijs/langs/sql') },
  { id: 'css', name: 'CSS', import: () => import('@shikijs/langs/css') },
  { id: 'html', name: 'HTML', aliases: ['htm'], import: loadHtml },
  { id: 'markdown', name: 'Markdown', aliases: ['md'], import: () => import('@shikijs/langs/markdown') },
  { id: 'diff', name: 'Diff', aliases: ['patch'], import: () => import('@shikijs/langs/diff') },
  { id: 'xml', name: 'XML', aliases: ['svg'], import: () => import('@shikijs/langs/xml') },
];

export const bundledLanguagesBase: Record<string, LangLoader> = Object.fromEntries(bundledLanguagesInfo.map((i) => [i.id, i.import]));
export const bundledLanguagesAlias: Record<string, LangLoader> = Object.fromEntries(bundledLanguagesInfo.flatMap((i) => (i.aliases ?? []).map((a) => [a, i.import])));
export const bundledLanguages: Record<string, LangLoader> = { ...bundledLanguagesBase, ...bundledLanguagesAlias };
export default bundledLanguages;
