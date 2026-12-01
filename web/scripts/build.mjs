import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, '..');
const distDir = path.resolve(webDir, '../public/dist');

const viteCli = path.join(webDir, 'node_modules', 'vite', 'bin', 'vite.js');
execFileSync(process.execPath, [viteCli, 'build'], { cwd: webDir, stdio: 'inherit' });

const htmlPath = path.join(distDir, 'index.html');
if (fs.existsSync(htmlPath)) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  if (html.includes('\u00b7')) {
    throw new Error('Middle dot U+00B7 detected in built index.html');
  }
}

let totalFiles = 0;
let totalBytes = 0;
let maxFileBytes = 0;
let maxFileRel = '';
let elkWorkerCount = 0;
const hasElkWorkerSrc = fs.existsSync(path.join(webDir, 'src/workers/elkLayoutWorker.ts'));

function scanBundleSafety(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      scanBundleSafety(full);
    } else {
      const sz = fs.statSync(full).size;
      totalFiles += 1;
      totalBytes += sz;
      if (sz > maxFileBytes) {
        maxFileBytes = sz;
        maxFileRel = path.relative(distDir, full);
      }
      if (sz > 14 * 1024 * 1024) {
        throw new Error(`Oversized output artifact (${(sz / 1024 / 1024).toFixed(2)} MB): ${full}`);
      }
      if (ent.name.startsWith('elk-worker-') && ent.name.endsWith('.js')) {
        elkWorkerCount += 1;
      }
      if (ent.name.endsWith('.js') || ent.name.endsWith('.mjs')) {
        const txt = fs.readFileSync(full, 'utf8');
        if (txt.includes('https://esm.sh/')) {
          throw new Error(`Unexpected external esm.sh CDN reference in built chunk: ${ent.name}`);
        }
        if (ent.name.startsWith('index-') && (txt.includes('org.eclipse.elk') || txt.includes('elk.bundled'))) {
          throw new Error(`EPL-2.0 isolation breach: elkjs leaked into main entry chunk ${ent.name}`);
        }
      }
    }
  }
}
scanBundleSafety(distDir);
if (hasElkWorkerSrc && elkWorkerCount === 0) {
  throw new Error('Expected dedicated isolated Worker chunk v4-assets/elk-worker-*.js in public/dist/');
}
console.log(
  `[collab-hub web] Built v5 bundle into ${distDir} (files=${totalFiles}, total_mb=${(totalBytes / 1024 / 1024).toFixed(2)}, elk_workers=${elkWorkerCount}, max_file=${maxFileRel}:${(maxFileBytes / 1024 / 1024).toFixed(2)}MB)`,
);
