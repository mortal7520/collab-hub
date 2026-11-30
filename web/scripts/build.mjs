import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, '..');
const distDir = path.resolve(webDir, '../public/dist');

const viteCli = path.join(webDir, 'node_modules', 'vite', 'bin', 'vite.js');
execFileSync(process.execPath, [viteCli, 'build'], { cwd: webDir, stdio: 'inherit' });

const excalidrawProd = path.join(webDir, 'node_modules', '@excalidraw', 'excalidraw', 'dist', 'prod');
const excalidrawDev = path.join(webDir, 'node_modules', '@excalidraw', 'excalidraw', 'dist', 'dev');
const srcBase = fs.existsSync(excalidrawProd) ? excalidrawProd : excalidrawDev;
const targetExcalidrawDir = path.join(distDir, 'excalidraw-assets');
fs.mkdirSync(targetExcalidrawDir, { recursive: true });

let copiedDirs = 0;
for (const sub of ['fonts', 'data', 'locales']) {
  const from = path.join(srcBase, sub);
  if (fs.existsSync(from)) {
    fs.cpSync(from, path.join(targetExcalidrawDir, sub), { recursive: true });
    copiedDirs += 1;
  }
}

const htmlPath = path.join(distDir, 'index.html');
if (fs.existsSync(htmlPath)) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  if (html.includes('\u00b7')) {
    throw new Error('Middle dot U+00B7 detected in built index.html');
  }
}

function scanBundleSafety(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) scanBundleSafety(full);
    else {
      const sz = fs.statSync(full).size;
      if (sz > 14 * 1024 * 1024) {
        throw new Error(`Oversized output artifact (${Math.round(sz / 1024 / 1024)}MB): ${full}`);
      }
      if (ent.name.endsWith('.js')) {
        const txt = fs.readFileSync(full, 'utf8');
        if (txt.includes('https://esm.sh/')) {
          throw new Error(`Unexpected external esm.sh CDN reference in built chunk: ${ent.name}`);
        }
      }
    }
  }
}
scanBundleSafety(distDir);
console.log(`[collab-hub web] Built v4 bundle into ${distDir} (excalidraw_asset_dirs=${copiedDirs})`);
