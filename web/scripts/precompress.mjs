import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, constants, gzipSync, zstdCompressSync } from 'node:zlib';

const dist = new URL('../../public/dist/', import.meta.url);
const formats = [
  ['br', brotliCompressSync, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }],
  ['zst', zstdCompressSync, { params: { [constants.ZSTD_c_compressionLevel]: 19 } }],
  ['gz', gzipSync, { level: 9 }],
];

for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !/\.(?:js|mjs|css|html|svg|json)$/i.test(entry.name)) continue;

  const file = `${entry.parentPath}/${entry.name}`;
  const raw = readFileSync(file);
  for (const [ext, compress, options] of formats) {
    writeFileSync(`${file}.${ext}`, compress(raw, options));
  }
}
