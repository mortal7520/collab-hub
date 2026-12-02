import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib, { brotliCompressSync } from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, '..');
const distDir = path.resolve(webDir, '../public/dist');

const viteCli = path.join(webDir, 'node_modules', 'vite', 'bin', 'vite.js');
execFileSync(process.execPath, [viteCli, 'build'], { cwd: webDir, stdio: 'inherit' });

const htmlPath = path.join(distDir, 'index.html');
if (fs.existsSync(htmlPath)) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  if (html.includes('\u00b7') || html.includes('\u30fb')) {
    throw new Error('Middle dot U+00B7/U+30FB detected in built index.html');
  }
}

let totalFiles = 0;
let totalRawBytes = 0;
let totalBrBytes = 0;
let totalZstBytes = 0;
let maxFileBytes = 0;
let maxFileRel = '';
const hasZstd = typeof zlib.zstdCompressSync === 'function';
const COMPRESSIBLE_RE = /\.(js|mjs|css|html|svg|json)$/i;

function scanBundleSafety(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      scanBundleSafety(full);
      continue;
    }
    const raw = fs.readFileSync(full);
    const sz = raw.length;
    totalFiles += 1;
    totalRawBytes += sz;
    if (sz > maxFileBytes) {
      maxFileBytes = sz;
      maxFileRel = path.relative(distDir, full);
    }
    if (sz > 1200 * 1024) {
      throw new Error(`Oversized output artifact (${(sz / 1024 / 1024).toFixed(2)} MiB): ${full}`);
    }
    if (ent.name.endsWith('.js') || ent.name.endsWith('.mjs')) {
      const txt = raw.toString('utf8');
      if (txt.includes('https://esm.sh/')) {
        throw new Error(`Unexpected external esm.sh CDN reference in built chunk: ${ent.name}`);
      }
      if (txt.includes('org.eclipse.elk') || txt.includes('elk.bundled')) {
        throw new Error(`EPL-2.0 elkjs residue detected in built chunk: ${ent.name}`);
      }
    }
    if (sz >= 1024 && COMPRESSIBLE_RE.test(ent.name)) {
      totalBrBytes += brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
      if (hasZstd) {
        totalZstBytes += zlib.zstdCompressSync(raw, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 19 } }).length;
      } else {
        totalZstBytes += sz;
      }
    } else {
      totalBrBytes += sz;
      totalZstBytes += sz;
    }
  }
}

scanBundleSafety(distDir);

const rawMiB = totalRawBytes / 1048576;
if (rawMiB > 3.5) {
  throw new Error(`Bundle size guardrail breached: raw ${rawMiB.toFixed(2)} MiB exceeds 3.50 MiB v6 budget (was 8.68 MiB in v5)`);
}

console.log(
  `[collab-hub web] Built v6 bundle into ${distDir} (files=${totalFiles}, raw=${rawMiB.toFixed(2)}MiB, br=${(totalBrBytes / 1048576).toFixed(2)}MiB, zst=${(totalZstBytes / 1048576).toFixed(2)}MiB, max_file=${maxFileRel}:${(maxFileBytes / 1024).toFixed(1)}KiB)`,
);
