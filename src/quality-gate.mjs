/**
 * CollabHub v3.2 — Zero-Dependency Deliverable Quality Gate, Anti-Slop Engine & Contract Scaffolders
 *
 * Adapted from verified permissive late-2026 open-source standards:
 * - pbakaus/impeccable (Apache-2.0, 89dd7ea1627f): UI craft rules & anti-slop heuristics
 * - google-labs-code/design.md (Apache-2.0, db977b3c1d1f) & VoltAgent/awesome-design-md (MIT, fcc702849322): DESIGN.md format
 * - nextlevelbuilder/ui-ux-pro-max-skill (MIT, 8dcc92c1970f), Leonxlnx/taste-skill (MIT, 952435f63ace),
 *   Nutlope/hallmark (MIT, 04977e15f3df), jakubkrehel/skills (MIT, 672ae44ace6a): design token discipline & visual QA
 * - blader/humanizer (MIT, a32f24407364): anti-AI-prose cliché detection
 * - Fission-AI/OpenSpec (MIT, 31ef0c5e827c) & addyosmani/agent-skills (MIT, e997ac5b9a74): spec-driven engineering contracts
 * - google/elephant-goldfish-model (Apache-2.0, 46933754e63c): Goldfish fresh-context zero-prior-bias review briefs
 */
import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_ROOT, WORKTREE_DIR, resolveProjectDir } from './config.mjs';
import { analyzeArchitectureHealth, listEvidenceReceipts, recordEvidenceReceipt } from './dual-graph.mjs';

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '.output', '.svelte-kit', 'vendor',
  '.venv', 'venv', '__pycache__', '.turbo', '.cache',
]);

const SKIP_FILES = new Set([
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'Cargo.lock', 'poetry.lock', 'composer.lock',
]);

const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.py', '.go', '.rs', '.java', '.cs', '.rb', '.php']);
const UI_EXTS = new Set(['.html', '.htm', '.css', '.scss', '.jsx', '.tsx', '.vue', '.svelte']);
const COPY_EXTS = new Set(['.md', '.txt', '.html', '.htm']);
const TEXT_SCAN_EXTS = new Set([...CODE_EXTS, ...UI_EXTS, ...COPY_EXTS, '.json', '.yml', '.yaml', '.toml']);

const MAX_SCAN_BYTES = 512 * 1024;
const MONOLITH_LINE_THRESHOLD = 1500;

export const DESIGN_PRESETS = Object.freeze({
  'editorial-broadsheet': {
    id: 'editorial-broadsheet',
    name: 'Editorial Broadsheet',
    rationale: 'Architectural minimalism with high-contrast ink hierarchy, warm matte paper ground, and restrained vermilion focal accents.',
    colors: {
      background: '#F7F5F2',
      surface: '#FFFFFF',
      primary: '#1A1C1E',
      secondary: '#6C7278',
      accent: '#B8422E',
      border: '#DEDAD3',
    },
    typography: {
      display: 'Newsreader',
      body: 'Public Sans',
      mono: 'JetBrains Mono',
    },
    rounded: { sm: '4px', md: '8px', lg: '12px' },
    spacing: { xs: '4px', sm: '8px', md: '16px', lg: '24px', xl: '40px' },
  },
  'precision-obsidian': {
    id: 'precision-obsidian',
    name: 'Precision Obsidian',
    rationale: 'Dense instrument-grade dark cockpit prioritizing crisp legibility, neutral depth layers, and emerald/cyan telemetry signals without neon-purple gradients.',
    colors: {
      background: '#0B0F14',
      surface: '#131A22',
      primary: '#E8EDF2',
      secondary: '#94A3B8',
      accent: '#10B981',
      info: '#0EA5E9',
      border: '#223041',
    },
    typography: {
      display: 'Space Grotesk',
      body: 'IBM Plex Sans',
      mono: 'JetBrains Mono',
    },
    rounded: { sm: '4px', md: '8px', lg: '12px' },
    spacing: { xs: '4px', sm: '8px', md: '16px', lg: '24px', xl: '36px' },
  },
  'swiss-grid': {
    id: 'swiss-grid',
    name: 'Swiss Grid',
    rationale: 'High-clarity light technical canvas anchored on strict hairline borders, tabular numerals, and decisive cobalt focus states.',
    colors: {
      background: '#FFFFFF',
      surface: '#F8FAFC',
      primary: '#111315',
      secondary: '#475569',
      accent: '#1D4ED8',
      border: '#D6DAE0',
    },
    typography: {
      display: 'Plus Jakarta Sans',
      body: 'Plus Jakarta Sans',
      mono: 'IBM Plex Mono',
    },
    rounded: { sm: '2px', md: '6px', lg: '10px' },
    spacing: { xs: '4px', sm: '8px', md: '16px', lg: '24px', xl: '40px' },
  },
  'warm-craft': {
    id: 'warm-craft',
    name: 'Warm Craft',
    rationale: 'Tactile alabaster surface with deep espresso typography, forest-green affirmative controls, and amber secondary cues.',
    colors: {
      background: '#FAF7F2',
      surface: '#F3EDE3',
      primary: '#1F1A17',
      secondary: '#5C534A',
      accent: '#1F5E4B',
      warning: '#C47B2B',
      border: '#DFD5C7',
    },
    typography: {
      display: 'Fraunces',
      body: 'Instrument Sans',
      mono: 'JetBrains Mono',
    },
    rounded: { sm: '6px', md: '10px', lg: '16px' },
    spacing: { xs: '4px', sm: '8px', md: '16px', lg: '28px', xl: '44px' },
  },
});

// Construct detector patterns dynamically so this file never triggers self-scan false positives.
const RE_MARKER_TODO = new RegExp(`(?:\\/\\/|\\/\\*|#)[ \\t]*(?:${['TO', 'DO'].join('')}|${['FIX', 'ME'].join('')}|${['T', 'BD'].join('')})\\s*:`, 'i');
const RE_NOT_IMPLEMENTED = new RegExp(`throw\\s+new\\s+Error\\([^\\n)]*not\\s+${['imple', 'mented'].join('')}`, 'i');
const RE_PLACEHOLDER_COPY = new RegExp(`(?:${['lor', 'em\\s+ips', 'um'].join('')}|${['com', 'ing\\s+so', 'on'].join('')}|${['sam', 'ple\\s+te', 'xt\\s+he', 're'].join('')}|insert\\s+[a-z0-9_-]{2,24}\\s+here)`, 'i');
const RE_DEBUGGER_LINE = new RegExp(`^\\s*${['debu', 'gger'].join('')};?\\s*$`);
const RE_NAMED_CATCH_EMPTY = /catch\s*\([^)\n]+\)\s*\{\s*\}/g;
const RE_PYTHON_EMPTY_EXCEPT = /except(?:\s+[^:\n]+)?:\s*\r?\n[ \t]*pass(?=[ \t]*(?:\r?\n|$))/g;

const RE_PURPLE_GRADIENT_HEX = new RegExp(
  `linear-gradient\\([^\\n)]*(?:${['#6366f1', '#7c3aed', '#8b5cf6', '#a855f7', '#9333ea'].join('|')})[^\\n)]*(?:${['#ec4899', '#d946ef', '#f43f5e', '#a855f7'].join('|')})`,
  'i',
);
const RE_PURPLE_GRADIENT_TW = /from-(?:indigo|purple|violet)-\d{2,3}[^\n"']*to-(?:pink|fuchsia|purple)-\d{2,3}/i;
const RE_DEAD_HREF = /<a\b[^>]*\bhref\s*=\s*["']#["'][^>]*>/i;
const RE_DEAD_REACT_CLICK = /onClick\s*=\s*\{\s*\(\s*\)\s*=>\s*\{\s*\}\s*\}/;
const RE_DEAD_ALERT = new RegExp(`onclick\\s*=\\s*["']${['ale', 'rt'].join('')}\\(|${['ale', 'rt'].join('')}\\(\\s*['"]${['tha', 'nks'].join('')}`, 'i');
const RE_IMG_TAG = /<img\b[^>]*>/gi;
const RE_IMG_ALT = /\balt\s*=/i;
const RE_EYEBROW_PILL = /\b(?:rounded-full|eyebrow|tracking-widest)\b/gi;
const RE_INLINE_STYLE = /\bstyle\s*=\s*["']/gi;
const RE_DOCTYPE = /<!doctype\s+html/i;
const RE_VIEWPORT = /name\s*=\s*["']viewport["']/i;
const RE_CSS_VAR_DEF = /--[a-z0-9-]+\s*:/i;

const EN_AI_CLICHES = [
  ['del', 've\\s+in', 'to'].join(''),
  ['ri', 'ch\\s+tap', 'estry'].join(''),
  ['tes', 'tament\\s+t', 'o'].join(''),
  ['ga', 'me-chan', 'ger'].join(''),
  ['seam', 'lessly\\s+integ', 'rate'].join(''),
  ['un', 'lock\\s+the\\s+po', 'wer\\s+of'].join(''),
  ['in\\s+to', "day's\\s+fast-pa", 'ced\\s+world'].join(''),
  ["I'm\\s+thril", 'led\\s+to\\s+anno', 'unce'].join(''),
  ['elev', 'ate\\s+your\\s+.{1,30}\\s+to\\s+the\\s+ne', 'xt\\s+level'].join(''),
];
const RE_EN_CLICHES = new RegExp(`\\b(?:${EN_AI_CLICHES.join('|')})\\b`, 'gi');
const RE_ZH_CLICHES = new RegExp(
  `${[
    ['开启全', '新篇章'].join(''),
    ['不仅如此，', '更重要的是'].join(''),
    ['让我们', '一起探索'].join(''),
  ].join('|')}`,
  'g',
);
const RE_ZH_OVERUSED = new RegExp(['值得', '一提的是'].join(''), 'g');
const RE_HYPE_EMOJI = /[\u{1F680}\u{2728}\u{1F4A1}\u{1F525}\u{1F3AF}\u{1F31F}]/gu;
const RE_MIDDLE_DOT_UI = /[\u00b7]/g;
const RE_TOPBAR_HEADER = /<(?:header|nav)\b[^>]*class=["'][^"']*(?:topbar|hud-bar|header)[^"']*["'][^>]*>[\s\S]*?<\/(?:header|nav)>/gi;
const RE_PILL_ELEMENT = /class=["'][^"']*\bpill\b[^"']*["']/gi;

function normalizeCompare(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isInsideDir(rootDir, candidatePath) {
  const rel = path.relative(normalizeCompare(rootDir), normalizeCompare(candidatePath));
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function realpathSafe(p) {
  try {
    return (fs.realpathSync.native || fs.realpathSync)(p);
  } catch {
    return path.resolve(p);
  }
}

function resolveInsideProject(resolvedRoot, relOrSubPath, { mustExist = false } = {}) {
  const raw = String(relOrSubPath || '').trim();
  if (!raw || /[\0\r\n]/.test(raw) || path.isAbsolute(raw)) {
    throw new Error(`Invalid relative project path: ${relOrSubPath}`);
  }
  const candidate = path.resolve(resolvedRoot, raw);
  if (!isInsideDir(resolvedRoot, candidate) || normalizeCompare(candidate) === normalizeCompare(resolvedRoot)) {
    throw new Error(`Path escapes project root: ${relOrSubPath}`);
  }
  const realRoot = realpathSafe(resolvedRoot);
  if (fs.existsSync(candidate)) {
    const realTarget = realpathSafe(candidate);
    if (!isInsideDir(realRoot, realTarget) || normalizeCompare(realTarget) === normalizeCompare(realRoot)) {
      throw new Error(`Resolved symlink escapes project root: ${relOrSubPath}`);
    }
    return realTarget;
  }
  if (mustExist) {
    throw new Error(`File does not exist inside project: ${relOrSubPath}`);
  }
  // Check nearest existing ancestor directory for symlink escape before creating files
  let probe = path.dirname(candidate);
  while (probe && normalizeCompare(probe) !== normalizeCompare(resolvedRoot)) {
    if (fs.existsSync(probe)) {
      const realAnc = realpathSafe(probe);
      if (!isInsideDir(realRoot, realAnc)) {
        throw new Error(`Ancestor symlink escapes project root: ${relOrSubPath}`);
      }
      break;
    }
    const next = path.dirname(probe);
    if (next === probe) break;
    probe = next;
  }
  return candidate;
}

function isTestPath(relPosix) {
  const lower = relPosix.toLowerCase();
  if (/(^|\/)(test|tests|__tests__)(\/|$)/.test(lower)) return true;
  if (/\.(test|spec)\.[a-z0-9]+$/i.test(lower)) return true;
  return false;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function findConflictMarkerLine(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i];
    if (ln.startsWith('<<<<<<< ') || ln.startsWith('>>>>>>> ')) return i + 1;
  }
  return 0;
}

/**
 * Inspect whether a directory contains formal engineering & design contracts
 * (`DESIGN.md`, `SPEC.md`/`openspec`, `AGENTS.md`/`CLAUDE.md`).
 */
export function detectProjectContracts(projectDir) {
  const dir = String(projectDir || '').trim();
  const result = {
    has_design_md: false,
    has_spec_md: false,
    has_agents_md: false,
    has_readme_md: false,
    contract_files: [],
  };
  if (!dir || !fs.existsSync(dir)) return result;

  let rootEntries = [];
  try {
    rootEntries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return result;
  }

  const byLower = new Map();
  for (const ent of rootEntries) {
    const lower = ent.name.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, ent);
  }

  const pushIf = (rel) => {
    if (!result.contract_files.includes(rel)) result.contract_files.push(rel);
  };

  const designEnt = byLower.get('design.md');
  if (designEnt?.isFile()) {
    result.has_design_md = true;
    pushIf(designEnt.name);
  }

  for (const specName of ['spec.md', 'prd.md']) {
    const ent = byLower.get(specName);
    if (ent?.isFile()) {
      result.has_spec_md = true;
      pushIf(ent.name);
    }
  }
  const openSpecDir = byLower.get('openspec');
  if (openSpecDir?.isDirectory()) {
    result.has_spec_md = true;
    pushIf(openSpecDir.name);
  }

  for (const agName of ['agents.md', 'claude.md']) {
    const ent = byLower.get(agName);
    if (ent?.isFile()) {
      result.has_agents_md = true;
      pushIf(ent.name);
    }
  }

  const readmeEnt = byLower.get('readme.md');
  if (readmeEnt?.isFile()) {
    result.has_readme_md = true;
  }

  return result;
}

function discoverProjectFiles(rootDir, maxFiles) {
  const scanned = [];
  let hasTests = false;

  function walk(curDir) {
    if (scanned.length >= maxFiles) return;
    let entries = [];
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (scanned.length >= maxFiles) break;
      if (SKIP_DIRS.has(ent.name) || SKIP_FILES.has(ent.name)) continue;
      const fullPath = path.join(curDir, ent.name);
      const relPosix = path.relative(rootDir, fullPath).replaceAll('\\', '/');
      if (ent.isDirectory()) {
        if (/(^|\/)(test|tests|__tests__)$/i.test(ent.name)) {
          hasTests = true;
          continue;
        }
        walk(fullPath);
        continue;
      }
      if (!ent.isFile()) continue;
      if (isTestPath(relPosix)) {
        hasTests = true;
        continue;
      }
      if (/\.min\.[a-z]+$/i.test(ent.name)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!TEXT_SCAN_EXTS.has(ext)) continue;
      try {
        const st = fs.statSync(fullPath);
        if (st.size > MAX_SCAN_BYTES) continue;
      } catch {
        continue;
      }
      scanned.push({ fullPath, relPath: relPosix, ext });
    }
  }

  walk(rootDir);
  return { files: scanned, hasTests };
}

function buildGoldfishReviewBrief({ project, score, grade, verdict, contracts, scannedFiles, hasTests, recentReceiptsCount, findings }) {
  const topLines = findings.slice(0, 6).map((f) => `- [${f.severity}] ${f.file}:${f.line} (${f.rule}): ${f.fix}`);
  const lines = [
    `[Goldfish Fresh-Context Review Brief | project=${project}]`,
    `Pre-Audit: score=${score}/100, grade=${grade}, verdict=${verdict}, scanned=${scannedFiles}`,
    `Contracts: DESIGN.md=${contracts.has_design_md ? 'yes' : 'no'}, SPEC=${contracts.has_spec_md ? 'yes' : 'no'}, AGENTS=${contracts.has_agents_md ? 'yes' : 'no'} | Tests=${hasTests ? 'yes' : 'no'}, Receipts=${recentReceiptsCount}`,
    'Instructions: Inspect changed files without prior author conversation bias; verify contracts, edge failures, UI visual hierarchy, and test proof before shipping.',
  ];
  if (topLines.length > 0) {
    lines.push('Flagged Findings:');
    lines.push(...topLines);
  } else {
    lines.push('Flagged Findings: none from deterministic scan; perform adversarial review of edge cases & runtime UI rendering.');
  }
  return lines.join('\n');
}

/**
 * Run deterministic 4-dimension deliverable quality & anti-slop audit on a workspace repository
 * or explicit relative file list (`engineering_completeness`, `ui_anti_slop`, `copy_humanizer`, `proof_and_review`).
 */
export function auditDeliverableQuality(db = null, {
  projectDir = null,
  files = null,
  project = null,
  maxFiles = 160,
  strict = false,
  recordReceipt = false,
  actor = 'collab-hub',
  taskId = null,
  workspaceRoot = null,
  extraRoots = [WORKTREE_DIR],
  includeArchHealth = false,
} = {}) {
  const resolved = resolveProjectDir(projectDir || WORKSPACE_ROOT, {
    requireSubdir: false,
    workspaceRoot,
    extraRoots,
  });
  const rootDir = resolved.windows;
  const projName = String(project || path.basename(rootDir) || 'workspace').trim();
  const capFiles = Math.max(1, Math.min(500, Number(maxFiles) || 160));
  const contracts = detectProjectContracts(rootDir);

  if (files !== null && !Array.isArray(files)) {
    throw new Error('files must be an array of relative file paths');
  }

  let targets = [];
  let hasTests = false;
  const auditWarning = Array.isArray(files) && files.length === 0
    ? 'Empty file list supplied; no files were scanned.'
    : null;
  if (Array.isArray(files)) {
    const discovered = discoverProjectFiles(rootDir, 40);
    hasTests = discovered.hasTests;
    for (const rel of files.slice(0, capFiles)) {
      if (typeof rel !== 'string' || !rel.trim()) {
        throw new Error('Each item in files must be a non-empty relative path string');
      }
      const fullPath = resolveInsideProject(rootDir, rel, { mustExist: true });
      const st = fs.statSync(fullPath);
      if (!st.isFile() || st.size > MAX_SCAN_BYTES) continue;
      const cleanRel = path.relative(rootDir, fullPath).replaceAll('\\', '/');
      if (isTestPath(cleanRel)) hasTests = true;
      targets.push({ fullPath, relPath: cleanRel, ext: path.extname(fullPath).toLowerCase() });
    }
  } else {
    const discovered = discoverProjectFiles(rootDir, capFiles);
    targets = discovered.files;
    hasTests = discovered.hasTests;
  }

  const findings = [];
  const deductions = new Map();
  const dedByDimension = {
    engineering_completeness: 0,
    ui_anti_slop: 0,
    copy_humanizer: 0,
  };

  function addFinding({ rule, dimension, severity, weight, cap = null, file, line = 1, message, fix }) {
    findings.push({ rule, dimension, severity, file, line, message, fix });
    const prev = deductions.get(rule) || 0;
    const next = cap == null ? prev + weight : Math.min(cap, prev + weight);
    const delta = next - prev;
    if (delta > 0) {
      deductions.set(rule, next);
      if (Object.hasOwn(dedByDimension, dimension)) {
        dedByDimension[dimension] += delta;
      }
    }
  }

  let sourceCount = 0;
  let uiFilesCount = 0;
  let docFilesCount = 0;
  let hasCssCustomProps = false;

  for (const item of targets) {
    let text = '';
    try {
      text = fs.readFileSync(item.fullPath, 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\0')) continue;

    const { relPath, ext } = item;
    const isCode = CODE_EXTS.has(ext);
    const isUi = UI_EXTS.has(ext);
    const isCopy = COPY_EXTS.has(ext);
    if (isCode) sourceCount += 1;
    if (isUi) uiFilesCount += 1;
    if (isCopy) docFilesCount += 1;
    if ((ext === '.css' || ext === '.scss') && RE_CSS_VAR_DEF.test(text)) {
      hasCssCustomProps = true;
    }

    const lines = text.split(/\r?\n/);

    // Dimension A: Engineering Completeness
    const conflictLine = findConflictMarkerLine(lines);
    if (conflictLine > 0) {
      addFinding({
        rule: 'conflict-marker',
        dimension: 'engineering_completeness',
        severity: 'critical',
        weight: 25,
        cap: 50,
        file: relPath,
        line: conflictLine,
        message: 'Unresolved git merge conflict marker left in source file.',
        fix: 'Resolve both sides cleanly and remove conflict markers.',
      });
    }

    if (isCode || isUi) {
      for (let i = 0; i < lines.length; i += 1) {
        const ln = lines[i];
        if (RE_NOT_IMPLEMENTED.test(ln) || (isCode && RE_MARKER_TODO.test(ln))) {
          addFinding({
            rule: 'not-implemented-stub',
            dimension: 'engineering_completeness',
            severity: 'critical',
            weight: 20,
            cap: 40,
            file: relPath,
            line: i + 1,
            message: 'Unfinished stub or unresolved task marker in production path.',
            fix: 'Complete the real implementation or return explicit supported error contracts.',
          });
          break;
        }
      }

      if (RE_PLACEHOLDER_COPY.test(text)) {
        const m = RE_PLACEHOLDER_COPY.exec(text);
        addFinding({
          rule: 'placeholder-copy',
          dimension: 'engineering_completeness',
          severity: 'critical',
          weight: 20,
          cap: 40,
          file: relPath,
          line: m ? lineNumberAt(text, m.index) : 1,
          message: 'Dummy placeholder copy left inside deliverable.',
          fix: 'Replace dummy filler copy with real domain text and verified states.',
        });
      }
    }

    if (isCode) {
      RE_NAMED_CATCH_EMPTY.lastIndex = 0;
      const catchMatch = RE_NAMED_CATCH_EMPTY.exec(text);
      const pyMatch = ext === '.py' ? (RE_PYTHON_EMPTY_EXCEPT.lastIndex = 0, RE_PYTHON_EMPTY_EXCEPT.exec(text)) : null;
      const hit = catchMatch || pyMatch;
      if (hit) {
        addFinding({
          rule: 'empty-catch-block',
          dimension: 'engineering_completeness',
          severity: 'high',
          weight: 8,
          cap: 16,
          file: relPath,
          line: lineNumberAt(text, hit.index),
          message: 'Caught exception parameter is silently discarded in an empty block.',
          fix: 'Log contextual failure, propagate typed errors, or document intentional fallback.',
        });
      }

      for (let i = 0; i < lines.length; i += 1) {
        if (RE_DEBUGGER_LINE.test(lines[i])) {
          addFinding({
            rule: 'debugger-leftover',
            dimension: 'engineering_completeness',
            severity: 'high',
            weight: 10,
            cap: 20,
            file: relPath,
            line: i + 1,
            message: 'Debugger statement left in production code.',
            fix: 'Remove temporary debugger breakpoint.',
          });
          break;
        }
      }

      if (lines.length > MONOLITH_LINE_THRESHOLD) {
        addFinding({
          rule: 'monolithic-file',
          dimension: 'engineering_completeness',
          severity: 'low',
          weight: 3,
          cap: 6,
          file: relPath,
          line: lines.length,
          message: `Large monolithic source file (${lines.length} lines > ${MONOLITH_LINE_THRESHOLD}).`,
          fix: 'Split cohesive responsibilities into smaller single-purpose modules.',
        });
      }
    }

    // Dimension B: UI Anti-Slop & Craft
    if (isUi) {
      const purpleMatch = RE_PURPLE_GRADIENT_HEX.exec(text) || RE_PURPLE_GRADIENT_TW.exec(text);
      if (purpleMatch) {
        addFinding({
          rule: 'slop-purple-gradient',
          dimension: 'ui_anti_slop',
          severity: 'high',
          weight: 12,
          cap: 24,
          file: relPath,
          line: lineNumberAt(text, purpleMatch.index),
          message: 'Generic AI purple-pink gradient detected.',
          fix: 'Anchor palette in DESIGN.md with restrained contrast and cohesive surface tones.',
        });
      }

      const deadMatch = RE_DEAD_HREF.exec(text) || RE_DEAD_REACT_CLICK.exec(text) || RE_DEAD_ALERT.exec(text);
      if (deadMatch) {
        addFinding({
          rule: 'fake-dead-action',
          dimension: 'ui_anti_slop',
          severity: 'critical',
          weight: 18,
          cap: 36,
          file: relPath,
          line: lineNumberAt(text, deadMatch.index),
          message: 'Non-functional dead CTA link, no-op click handler, or fake alert stub detected.',
          fix: 'Wire interactive elements to real state transitions, routes, or handlers.',
        });
      }

      const eyebrowMatches = text.match(RE_EYEBROW_PILL) || [];
      if (eyebrowMatches.length >= 6) {
        addFinding({
          rule: 'eyebrow-pill-spam',
          dimension: 'ui_anti_slop',
          severity: 'medium',
          weight: 8,
          cap: 16,
          file: relPath,
          line: 1,
          message: `Excessive eyebrow/pill badge repetition (${eyebrowMatches.length} hits in one file).`,
          fix: 'Reserve pills for high-signal status indicators and let typography establish hierarchy.',
        });
      }

      if (ext !== '.css' && ext !== '.scss') {
        const inlineMatches = text.match(RE_INLINE_STYLE) || [];
        if (inlineMatches.length >= 14) {
          addFinding({
            rule: 'inline-style-sprawl',
            dimension: 'ui_anti_slop',
            severity: 'medium',
            weight: 6,
            cap: 12,
            file: relPath,
            line: 1,
            message: `Inline style attribute sprawl (${inlineMatches.length} hits in UI template).`,
            fix: 'Consolidate visual tokens and layout rules into semantic classes and CSS custom properties.',
          });
        }

        let imgMatch;
        RE_IMG_TAG.lastIndex = 0;
        while ((imgMatch = RE_IMG_TAG.exec(text)) !== null) {
          if (!RE_IMG_ALT.test(imgMatch[0])) {
            addFinding({
              rule: 'a11y-img-missing-alt',
              dimension: 'ui_anti_slop',
              severity: 'high',
              weight: 8,
              cap: 16,
              file: relPath,
              line: lineNumberAt(text, imgMatch.index),
              message: 'Image element is missing an alt attribute.',
              fix: 'Provide descriptive alt text or alt="" for purely decorative images.',
            });
            break;
          }
        }
      }

      if ((ext === '.html' || ext === '.htm') && RE_DOCTYPE.test(text) && !RE_VIEWPORT.test(text)) {
        addFinding({
          rule: 'a11y-missing-viewport-or-focus',
          dimension: 'ui_anti_slop',
          severity: 'medium',
          weight: 6,
          cap: 12,
          file: relPath,
          line: 1,
          message: 'HTML document is missing <meta name="viewport">.',
          fix: 'Add <meta name="viewport" content="width=device-width, initial-scale=1.0" /> in <head>.',
        });
      } else if ((ext === '.css' || ext === '.scss') && lines.length > 120 && !/:focus-visible/.test(text) && !/@media/.test(text)) {
        addFinding({
          rule: 'a11y-missing-viewport-or-focus',
          dimension: 'ui_anti_slop',
          severity: 'medium',
          weight: 6,
          cap: 12,
          file: relPath,
          line: 1,
          message: 'Large stylesheet lacks both :focus-visible keyboard states and @media responsive breakpoints.',
          fix: 'Define keyboard focus-visible rings and responsive @media layout adaptations.',
        });
      }

      if (ext === '.html' || ext === '.htm') {
        const headers = text.match(RE_TOPBAR_HEADER) || [];
        for (const hdr of headers) {
          const pillMatches = hdr.match(RE_PILL_ELEMENT) || [];
          if (pillMatches.length >= 6) {
            addFinding({
              rule: 'slop-topbar-pill-spam',
              dimension: 'ui_anti_slop',
              severity: 'low',
              weight: 3,
              cap: 6,
              file: relPath,
              line: 1,
              message: `Topbar/header packs ${pillMatches.length} .pill badges; replace decorative pills with quiet text metrics and 1 clear action.`,
              fix: 'Move secondary metadata out of header pills and use hairline spacing instead of outlined badges.',
            });
            break;
          }
        }
      }

      if (isUi && RE_MIDDLE_DOT_UI.test(text)) {
        RE_MIDDLE_DOT_UI.lastIndex = 0;
        addFinding({
          rule: 'slop-middle-dot-ui',
          dimension: 'ui_anti_slop',
          severity: 'low',
          weight: 2,
          cap: 4,
          file: relPath,
          line: 1,
          message: 'UI source contains middle dot (U+00B7) separator; use spaced pipe |, slash /, or layout gaps.',
          fix: 'Replace middle dot (U+00B7) characters in UI templates/copy with clean spacing or |.',
        });
      }
    }

    // Dimension C: Copy Humanizer & Anti-AI-Writing
    if (isCopy) {
      const enHits = text.match(RE_EN_CLICHES) || [];
      const zhHits = text.match(RE_ZH_CLICHES) || [];
      const zhRep = text.match(RE_ZH_OVERUSED) || [];
      const totalCliches = enHits.length + zhHits.length + (zhRep.length >= 3 ? zhRep.length : 0);
      if (totalCliches > 0) {
        const firstIdx = text.search(RE_EN_CLICHES) >= 0 ? text.search(RE_EN_CLICHES) : Math.max(0, text.search(RE_ZH_CLICHES));
        addFinding({
          rule: 'ai-prose-cliche',
          dimension: 'copy_humanizer',
          severity: 'medium',
          weight: 6,
          cap: 18,
          file: relPath,
          line: lineNumberAt(text, firstIdx),
          message: `Generic AI-generated prose clichés detected (${totalCliches} hit(s)).`,
          fix: 'Rewrite with concrete evidence, direct verbs, and exact user outcomes instead of filler hype.',
        });
      }

      const emojiHits = text.match(RE_HYPE_EMOJI) || [];
      if (emojiHits.length >= 8) {
        addFinding({
          rule: 'emoji-hype-spam',
          dimension: 'copy_humanizer',
          severity: 'low',
          weight: 4,
          cap: 8,
          file: relPath,
          line: 1,
          message: `Excessive decorative hype emojis (${emojiHits.length} hits in one document).`,
          fix: 'Trim repetitive decorative emojis and structure emphasis with clean headings and lists.',
        });
      }
    }
  }

  // Project-level contract checks (skip during narrow single-file diff scans when appropriate)
  if (!Array.isArray(files) && sourceCount > 5 && !contracts.has_spec_md && !contracts.has_agents_md && !contracts.has_readme_md) {
    addFinding({
      rule: 'missing-contract-spec',
      dimension: 'engineering_completeness',
      severity: 'medium',
      weight: 5,
      cap: 5,
      file: '.',
      line: 1,
      message: 'Multi-file source project has no SPEC.md, openspec/, AGENTS.md, or README.md contract.',
      fix: 'Generate SPEC.md via collab-hub vibe-spec or document architecture and acceptance criteria.',
    });
  }

  if (uiFilesCount >= 2 && !contracts.has_design_md && !hasCssCustomProps) {
    addFinding({
      rule: 'missing-design-contract',
      dimension: 'ui_anti_slop',
      severity: 'medium',
      weight: 8,
      cap: 8,
      file: '.',
      line: 1,
      message: 'Multi-file UI surface has neither DESIGN.md nor CSS custom property tokens.',
      fix: 'Create DESIGN.md via collab-hub design-md and define semantic CSS custom properties.',
    });
  }

  let archHealth = null;
  if (includeArchHealth === true && !auditWarning && targets.length >= 2) {
    try {
      archHealth = analyzeArchitectureHealth(db, {
        project: projName,
        projectDir: rootDir,
        workspaceRoot,
        extraRoots,
        maxFiles,
        complexityThreshold: 22,
        maxFunctionLines: 160,
        dupBlockLines: 8,
        persistScan: false,
      });
      for (const cyc of archHealth.circular_dependencies.slice(0, 2)) {
        addFinding({
          rule: 'circular-dependency',
          dimension: 'engineering_completeness',
          severity: 'high',
          weight: 10,
          cap: 20,
          file: cyc.files[0] || '.',
          line: 1,
          message: `Circular module import cycle detected (${cyc.files.join(' -> ')}).`,
          fix: 'Extract shared types/helpers into a neutral leaf module to make dependency graph acyclic.',
        });
      }
      for (const hs of archHealth.hotspots.slice(0, 2)) {
        addFinding({
          rule: 'complexity-hotspot',
          dimension: 'engineering_completeness',
          severity: 'medium',
          weight: 5,
          cap: 10,
          file: hs.file,
          line: hs.start_line,
          message: `Complexity hotspot in ${hs.name}() (cyclomatic=${hs.cyclomatic}, lines=${hs.lines}).`,
          fix: 'Decompose deep branches into small, single-purpose helpers with early returns.',
        });
      }
      for (const dup of archHealth.duplicates.slice(0, 2)) {
        const firstLoc = dup.locations[0] || { file: '.', line: 1 };
        addFinding({
          rule: 'duplicate-code-block',
          dimension: 'engineering_completeness',
          severity: 'medium',
          weight: 4,
          cap: 8,
          file: firstLoc.file,
          line: firstLoc.line,
          message: `Repeated ${dup.block_lines}+ line code block appears ${dup.occurrences_count} times.`,
          fix: 'Consolidate duplicate logic into one parameterized helper function.',
        });
      }
    } catch {
      archHealth = null;
    }
  }

  let recentReceiptsCount = 0;
  if (db) {
    try {
      recentReceiptsCount = listEvidenceReceipts(db, { project: projName, limit: 10 }).length;
    } catch {
      recentReceiptsCount = 0;
    }
  }

  let totalDeduction = 0;
  for (const val of deductions.values()) totalDeduction += val;
  const score = Math.max(0, Math.min(100, 100 - totalDeduction));
  const grade = score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 55 ? 'D' : 'F';

  const counts = { critical: 0, high: 0, medium: 0, low: 0, total: findings.length };
  for (const f of findings) {
    if (Object.hasOwn(counts, f.severity)) counts[f.severity] += 1;
  }

  const verdict = counts.critical > 0 || score < (strict ? 80 : 65)
    ? 'reject'
    : (counts.high > 0 || score < 85 ? 'needs_rework' : 'pass');

  const summary = `Quality ${verdict} (${score}/100, grade ${grade}) across ${targets.length} files: ${counts.critical} critical, ${counts.high} high, ${counts.medium} medium, ${counts.low} low.`;

  let receiptId = null;
  if (recordReceipt && db) {
    const rec = recordEvidenceReceipt(db, {
      project: projName,
      taskId,
      kind: 'quality_audit',
      actor,
      summary,
      commandOrRef: `quality_audit:${projName}`,
      exitCode: verdict === 'reject' ? 1 : 0,
      payloadText: JSON.stringify({
        score,
        grade,
        verdict,
        counts,
        top_findings: findings.slice(0, 10),
      }),
    });
    receiptId = rec.receipt_id;
  }

  const goldfish_review_brief = buildGoldfishReviewBrief({
    project: projName,
    score,
    grade,
    verdict,
    contracts,
    scannedFiles: targets.length,
    hasTests,
    recentReceiptsCount,
    findings,
  });

  return {
    project: projName,
    project_dir: rootDir,
    scanned_files: targets.length,
    ui_files: uiFilesCount,
    doc_files: docFilesCount,
    score,
    grade,
    verdict,
    strict: Boolean(strict),
    contracts,
    dimensions: {
      engineering_completeness: {
        score: Math.max(0, 100 - dedByDimension.engineering_completeness),
        findings: findings.filter((f) => f.dimension === 'engineering_completeness').length,
      },
      ui_anti_slop: {
        score: Math.max(0, 100 - dedByDimension.ui_anti_slop),
        findings: findings.filter((f) => f.dimension === 'ui_anti_slop').length,
      },
      copy_humanizer: {
        score: Math.max(0, 100 - dedByDimension.copy_humanizer),
        findings: findings.filter((f) => f.dimension === 'copy_humanizer').length,
      },
      proof_and_review: {
        has_tests: hasTests,
        recent_receipts_count: recentReceiptsCount,
      },
    },
    counts,
    findings: findings.slice(0, 80),
    truncated: findings.length > 80,
    has_tests: hasTests,
    recent_receipts_count: recentReceiptsCount,
    arch_health: archHealth
      ? {
        health_score: archHealth.health_score,
        grade: archHealth.grade,
        circular_count: archHealth.circular_count,
        hotspot_count: archHealth.hotspot_count,
        duplicate_count: archHealth.duplicate_count,
        circular_dependencies: archHealth.circular_dependencies,
        hotspots: archHealth.hotspots,
        duplicates: archHealth.duplicates,
      }
      : null,
    receipt_id: receiptId,
    warning: auditWarning,
    summary,
    goldfish_review_brief,
  };
}

function writeScaffoldSafely({ projectDir, outputPath, write, overwrite, markdown, extraRoots, workspaceRoot }) {
  if (write !== undefined && typeof write !== 'boolean') {
    throw new Error('write must be a strict boolean');
  }
  if (overwrite !== undefined && typeof overwrite !== 'boolean') {
    throw new Error('overwrite must be a strict boolean');
  }
  const doWrite = write === true;
  const doOverwrite = overwrite === true;

  if (!doWrite && !projectDir) {
    return {
      path: String(outputPath),
      written: false,
      dry_run: true,
      backup_path: null,
      bytes: Buffer.byteLength(markdown, 'utf8'),
      markdown,
    };
  }

  const resolved = resolveProjectDir(projectDir || WORKSPACE_ROOT, {
    requireSubdir: false,
    workspaceRoot,
    extraRoots,
  });
  const targetPath = resolveInsideProject(resolved.windows, outputPath, { mustExist: false });
  const bytes = Buffer.byteLength(markdown, 'utf8');

  if (!doWrite) {
    return {
      path: targetPath,
      written: false,
      dry_run: true,
      backup_path: null,
      bytes,
      markdown,
    };
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  let backupPath = null;
  if (fs.existsSync(targetPath)) {
    if (!doOverwrite) {
      throw new Error(`Refusing to overwrite existing file without overwrite=true: ${targetPath}`);
    }
    backupPath = `${targetPath}.bak.${Date.now()}`;
    fs.copyFileSync(targetPath, backupPath);
  }
  fs.writeFileSync(targetPath, markdown, 'utf8');
  return {
    path: targetPath,
    written: true,
    dry_run: false,
    backup_path: backupPath,
    bytes,
    markdown,
  };
}

/**
 * Scaffold a formal DESIGN.md token + rationale contract following `google-labs-code/design.md`
 * and `VoltAgent/awesome-design-md`. Dry-run by default unless `write: true`.
 */
export function scaffoldDesignSystemMd({
  projectDir = null,
  projectName = null,
  preset = 'precision-obsidian',
  write = false,
  overwrite = false,
  outputPath = 'DESIGN.md',
  workspaceRoot = null,
  extraRoots = [WORKTREE_DIR],
} = {}) {
  const key = String(preset || 'precision-obsidian').trim();
  const cfg = DESIGN_PRESETS[key];
  if (!cfg) {
    throw new Error(`Unknown design preset "${preset}". Allowed: ${Object.keys(DESIGN_PRESETS).join(', ')}`);
  }
  const title = String(projectName || (projectDir ? path.basename(path.resolve(projectDir)) : '') || 'Project').trim();
  const colorYaml = Object.entries(cfg.colors).map(([k, v]) => `  ${k}: "${v}"`).join('\n');
  const typoYaml = Object.entries(cfg.typography).map(([k, v]) => `  ${k}: "${v}"`).join('\n');
  const roundYaml = Object.entries(cfg.rounded).map(([k, v]) => `  ${k}: "${v}"`).join('\n');
  const spaceYaml = Object.entries(cfg.spacing).map(([k, v]) => `  ${k}: "${v}"`).join('\n');

  const markdown = [
    '---',
    `name: "${title} Design System"`,
    `preset: "${cfg.id}"`,
    'colors:',
    colorYaml,
    'typography:',
    typoYaml,
    'rounded:',
    roundYaml,
    'spacing:',
    spaceYaml,
    '---',
    '',
    `# DESIGN.md - ${title} (${cfg.name})`,
    '',
    '## Overview',
    '',
    cfg.rationale,
    '',
    '## Visual Hierarchy & Grid',
    '',
    '- Define one unmistakable primary action per view; keep secondary navigation and metadata quiet.',
    '- Bind all spacing, radii, and colors strictly to CSS custom properties derived from the frontmatter tokens above.',
    '- Preserve readable measure (55ch to 72ch for prose), tabular numerals (`font-variant-numeric: tabular-nums`) for live metrics, and clear above-the-fold composition.',
    '',
    '## Interactive States & Motion',
    '',
    '- Every button, link, and control must implement real state transitions (no placeholder `href="#"`, empty handlers, or fake alerts).',
    '- Animate only compositor-friendly properties (`transform`, `opacity`) and honor `@media (prefers-reduced-motion: reduce)`.',
    '',
    '## Accessibility Floor',
    '',
    '- Provide `<meta name="viewport" content="width=device-width, initial-scale=1.0" />` and responsive `@media` breakpoints.',
    '- Keep visible `:focus-visible` keyboard rings on every focusable element and non-empty descriptive `alt` text on informative `<img>` tags.',
    '- Maintain WCAG AA contrast (`>= 4.5:1` body text, `>= 3:1` UI components and large headings).',
    '',
    '## Anti-Slop Bans (DO NOT)',
    '',
    '- DO NOT use generic indigo-to-pink purple hero gradients (`#6366f1` -> `#ec4899`) as decorative filler.',
    '- DO NOT place tracked-uppercase pill eyebrows above every single heading or wrap simple lists in triple-nested cards.',
    '- DO NOT ship placeholder filler copy, broken imagery, or unverified UI states without inspecting rendered browser output.',
    '',
  ].join('\n');

  const writeRes = writeScaffoldSafely({
    projectDir,
    outputPath,
    write,
    overwrite,
    markdown,
    workspaceRoot,
    extraRoots,
  });

  return {
    kind: 'design_md',
    preset: cfg.id,
    ...writeRes,
  };
}

/**
 * Scaffold a disciplined `SPEC.md` engineering contract (`OpenSpec` + `addyosmani/agent-skills` + `elephant-goldfish-model`).
 * Dry-run by default unless `write: true`.
 */
export function scaffoldVibeSpecMd({
  projectDir = null,
  projectName = null,
  goal = '',
  write = false,
  overwrite = false,
  outputPath = 'SPEC.md',
  workspaceRoot = null,
  extraRoots = [WORKTREE_DIR],
} = {}) {
  const title = String(projectName || (projectDir ? path.basename(path.resolve(projectDir)) : '') || 'Project').trim();
  const cleanGoal = String(goal || '').trim() || `Deliver verifiable, production-grade changes for ${title}.`;

  const markdown = [
    `# SPEC.md - ${title} Engineering Contract`,
    '',
    '## 1. Goal & Non-Goals',
    '',
    `- **Primary Goal:** ${cleanGoal}`,
    '- **Non-Goals / Out of Scope:** Explicitly list unrelated refactors, unrequested visual themes, or speculative abstractions that must NOT be added.',
    '',
    '## 2. Verifiable Acceptance Criteria',
    '',
    '- [ ] Every public behavior has concrete pass/fail assertions covering happy path, invalid input, and failure recovery.',
    '- [ ] All interactive UI flows connect end to end with real state and persisted or tested behavior.',
    '- [ ] Quality gate passes (`collab_evidence(action="quality_audit")` / `collab-hub quality`) with 0 critical issues.',
    '',
    '## 3. Scope, Blast Radius & File Ownership',
    '',
    '- Run `collab_graph(action="blast_radius")` before editing coupled core modules.',
    '- Declare strict per-task file ownership (`collab_room` leases or `collab_worktree_create`) before concurrent work.',
    '- Reuse repository helpers and verified permissive upstream libraries rather than duplicating logic.',
    '',
    '## 4. Design System Anchor',
    '',
    '- Check `DESIGN.md` before building or modifying any UI surface; scaffold one with `collab-hub design-md` if missing.',
    '- Verify rendered visual layout and console cleanliness in a real browser (`chrome-devtools` or Playwright) instead of assuming CSS compiles visually.',
    '',
    '## 5. Verification Commands (Proof-Before-Claim)',
    '',
    '- Run syntax check, linter, targeted + full test suites, and record SHA-256 receipts (`collab_evidence`) after the final edit.',
    '- Never claim tests passed or work completed based on pre-edit runs or assumptions.',
    '',
    '## 6. Goldfish Fresh-Context Cross-Family Review Checklist',
    '',
    '- Hand off only the spec, diff, and receipts to a cross-family reviewer (`codex` vs `claude` vs `agy`) with zero conversational bias.',
    '- Reviewer verifies: zero unimplemented stubs, zero empty swallowed catches, zero generic AI UI/copy slop, strict input/path validation.',
    '',
  ].join('\n');

  const writeRes = writeScaffoldSafely({
    projectDir,
    outputPath,
    write,
    overwrite,
    markdown,
    workspaceRoot,
    extraRoots,
  });

  return {
    kind: 'vibe_spec',
    ...writeRes,
  };
}

function pickCrossFamilyReviewer(authorFamily, preferred = 'auto') {
  const author = String(authorFamily || 'gemini').trim().toLowerCase();
  const pref = String(preferred || 'auto').trim().toLowerCase();
  if (pref !== 'auto' && pref !== author) return pref;
  if (author.includes('gemini') || author === 'agy') return 'codex';
  if (author.includes('codex') || author.includes('openai')) return 'claude';
  return 'codex';
}

/**
 * Build a fresh-context cross-family Adversarial & Dogfood Review Brief modeled on
 * pragmatic practitioner red-team rules with an explicit anti-over-defensiveness guardrail.
 */
export function buildAdversarialReviewBrief({
  projectDir = null,
  summary = '',
  files = [],
  authorFamily = 'gemini',
  reviewerFamily = 'auto',
  findings = [],
  strictScope = 'local-tool',
} = {}) {
  const project = projectDir ? path.basename(path.resolve(projectDir)) : 'project';
  const reviewer = pickCrossFamilyReviewer(authorFamily, reviewerFamily);
  const topFiles = Array.isArray(files) ? files.slice(0, 12) : [];
  const cleanFindings = Array.isArray(findings) ? findings.slice(0, 10) : [];

  const prompt = [
    `[Cross-Family Adversarial Review | project=${project} | author=${authorFamily} -> reviewer=${reviewer} | scope=${strictScope}]`,
    summary ? `Scope Summary: ${String(summary).trim()}` : '',
    topFiles.length > 0 ? `Target Files:\n${topFiles.map((f) => `- ${f}`).join('\n')}` : '',
    cleanFindings.length > 0
      ? `Observed Runtime / Quality Findings:\n${cleanFindings.map((f) => `- [${f.severity || 'medium'}] ${f.file || '.'}:${f.line || 1} ${f.message || f.title || ''}`).join('\n')}`
      : 'Observed Runtime / Quality Findings: none pre-flagged; inspect fresh.',
    '',
    'Review Principles (Strict & Pragmatic):',
    '1. Look only for REAL blockers: runtime crashes, broken handlers, UTF-8/path bugs, visual/text clutter, UI overflow/overlap, silent catches, or real secret leaks.',
    '2. Anti-Over-Defensiveness Rule: Respect scope boundaries. For local developer tools, do NOT invent unrealistic multi-tenant network attack scenarios, forced bureaucratic boilerplate, or imaginary nitpicks just to avoid returning PASS.',
    '3. Keep review scannable and direct; avoid repetitive praise or middle-dot separators.',
    '',
    'Required Output Sections:',
    '## 1. Blockers & Real Bugs',
    '## 2. Practical UX / Practitioner Blind Spots',
    '## 3. Exact File Fixes',
    '## 4. Verdict (PASS / NEEDS_FIXES)',
  ].filter(Boolean).join('\n');

  return {
    project,
    author_family: authorFamily,
    reviewer_family: reviewer,
    strict_scope: strictScope,
    files: topFiles,
    prompt,
  };
}
