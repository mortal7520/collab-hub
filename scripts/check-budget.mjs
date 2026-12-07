import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROD_DIRS = ['bin', 'core', 'drivers', 'adapters', 'surface', 'scripts'];
const SOFT_WARN_FILE_LOC = 450;
const FORBIDDEN_DIRS = ['web', 'public/dist', 'src/packs', 'src/kernel'];
const LAYER_FORBIDDEN_IMPORTS = {
  core: /(?:from\s+|import\s*\(\s*)['"](?:\.\.\/)+(?:surface|bin)\//,
  drivers: /(?:from\s+|import\s*\(\s*)['"](?:\.\.\/)+(?:surface|bin)\//,
  adapters: /(?:from\s+|import\s*\(\s*)['"](?:\.\.\/)+(?:surface|bin)\//,
};
const FORBIDDEN_PATTERNS = [
  { name: 'shell:true', re: /\bshell\s*:\s*true\b/ },
  { name: 'personal_user_path', re: /[A-Za-z]:\\Users\\(?!Public|Default)[A-Za-z0-9._-]+\\|\/Users\/(?!Shared)[A-Za-z0-9._-]+\//i },
  { name: 'private_tailnet_ip', re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
];

const violations = [];
const warnings = [];
const fileStats = [];
let totalLoc = 0;

for (const rel of FORBIDDEN_DIRS) {
  if (fs.existsSync(path.join(ROOT, rel))) violations.push(`Forbidden legacy directory exists: ${rel}`);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const depCount = Object.keys(pkg.dependencies || {}).length;
if (depCount > 0) violations.push(`Runtime npm dependencies must be 0, found ${depCount}`);

const toolsJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools.json'), 'utf8'));
const deny = [...new Set([...(toolsJson.license_denylist || []), 'COMMONS-CLAUSE'])];
for (const t of toolsJson.tools || []) {
  if (deny.some((d) => String(t.license || '').toUpperCase().includes(d.toUpperCase()))) {
    violations.push(`Denied copyleft license in tools.json: ${t.name} (${t.license})`);
  }
}

function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(m?js|html|css)$/.test(e.name)) {
      const rel = path.relative(ROOT, p).replaceAll('\\', '/');
      const layer = rel.split('/')[0];
      const raw = fs.readFileSync(p, 'utf8');
      const lines = raw.split(/\r?\n/).length;
      totalLoc += lines;
      fileStats.push({ file: rel, lines });
      if (lines > SOFT_WARN_FILE_LOC) warnings.push(`File above soft guideline (${SOFT_WARN_FILE_LOC} LOC): ${rel} (${lines})`);
      if (LAYER_FORBIDDEN_IMPORTS[layer]?.test(raw)) {
        violations.push(`Layer boundary violation in ${rel}: "${layer}/" must not import surface/ or bin/`);
      }
      if (rel !== 'scripts/check-budget.mjs') {
        for (const pat of FORBIDDEN_PATTERNS) {
          if (pat.re.test(raw)) violations.push(`Forbidden pattern (${pat.name}) in ${rel}`);
        }
      }
    }
  }
}

for (const d of PROD_DIRS) walk(path.join(ROOT, d));

let testLoc = 0;
if (fs.existsSync(path.join(ROOT, 'test'))) {
  for (const e of fs.readdirSync(path.join(ROOT, 'test'))) {
    if (e.endsWith('.mjs')) {
      const raw = fs.readFileSync(path.join(ROOT, 'test', e), 'utf8');
      testLoc += raw.split(/\r?\n/).length;
      for (const pat of FORBIDDEN_PATTERNS.slice(1)) {
        if (pat.re.test(raw)) violations.push(`Forbidden pattern (${pat.name}) in test/${e}`);
      }
    }
  }
}

fileStats.sort((a, b) => b.lines - a.lines);
const report = {
  ok: violations.length === 0,
  total_prod_loc: totalLoc,
  soft_warn_file_loc: SOFT_WARN_FILE_LOC,
  test_loc: testLoc,
  file_count: fileStats.length,
  max_file: fileStats[0] || null,
  runtime_deps: depCount,
  warnings,
  violations,
  files: fileStats,
};

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (!report.ok) process.exit(1);
