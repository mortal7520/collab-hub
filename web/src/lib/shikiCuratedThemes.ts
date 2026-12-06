// Curated 2-theme Shiki registry (github-light & github-dark) eliminating 61 unused themes (~1.26 MiB saved).
type ThemeLoader = () => Promise<{ default: unknown }>;

const loadGithubLight: ThemeLoader = () => import('@shikijs/themes/github-light');
const loadGithubDark: ThemeLoader = () => import('@shikijs/themes/github-dark');

export interface CuratedThemeInfo {
  id: string;
  displayName: string;
  type: 'light' | 'dark';
  import: ThemeLoader;
}

export const bundledThemesInfo: CuratedThemeInfo[] = [
  { id: 'github-light', displayName: 'GitHub Light', type: 'light', import: loadGithubLight },
  { id: 'github-dark', displayName: 'GitHub Dark', type: 'dark', import: loadGithubDark },
];

export const bundledThemes: Record<string, ThemeLoader> = Object.fromEntries(
  bundledThemesInfo.map((info) => [info.id, info.import]),
);

export default bundledThemes;

// Pierre resolves the same Shiki loaders through a theme collection.
export const themes = {
  getTheme(name: string) {
    const theme = bundledThemesInfo.find(({ id }) => id === name);
    return theme && { name, load: theme.import };
  },
};
