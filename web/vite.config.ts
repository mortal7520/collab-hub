import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stubFile = path.resolve(__dirname, 'src/lib/emptyHighlightsStub.ts');

export default defineConfig({
  base: './',
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'shiki-html-tsx',
      enforce: 'pre',
      transform(code, id) {
        if (!id.endsWith('/@shikijs/langs/dist/html.mjs')) return;
        // Reuse the TSX grammar for scripts embedded in HTML.
        return code
          .replace(/^import javascript from .*\n/m, '')
          .replace(/^\.\.\.javascript,\r?\n/m, '')
          .replaceAll('source.js', 'source.tsx')
          .replace(String.raw`embeddedLangs\":[\"javascript\"`, String.raw`embeddedLangs\":[\"tsx\"`);
      },
    },
  ],
  define: {
    'process.env.IS_PREACT': JSON.stringify('false'),
  },
  resolve: {
    alias: [
      { find: 'shiki/langs', replacement: path.resolve(__dirname, 'src/lib/shikiCuratedLangs.ts') },
      { find: 'shiki/themes', replacement: path.resolve(__dirname, 'src/lib/shikiCuratedThemes.ts') },
      { find: '@pierre/theming/themes', replacement: path.resolve(__dirname, 'src/lib/shikiCuratedThemes.ts') },
      { find: 'shiki/wasm', replacement: stubFile },
      { find: 'shiki/engine/oniguruma', replacement: stubFile },
      { find: '@pierre/highlights/themes/loader', replacement: stubFile },
      { find: '@pierre/highlights', replacement: stubFile },
    ],
  },
  worker: {
    format: 'es',
    rollupOptions: {
      output: {
        entryFileNames: 'v4-assets/dagre-worker-[hash].js',
      },
    },
  },
  build: {
    outDir: path.resolve(__dirname, '../public/dist'),
    emptyOutDir: true,
    assetsDir: 'v4-assets',
    target: 'es2022',
    minify: 'terser',
    terserOptions: { compress: { passes: 2 } },
    chunkSizeWarningLimit: 1000,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/') || id.includes('node_modules/scheduler/')) {
            return 'react-vendor';
          }
          if (id.includes('node_modules/@pierre/')) {
            return 'pierre-diffs';
          }
          if (id.includes('node_modules/@xyflow/')) {
            return 'xyflow-vendor';
          }
          if (id.includes('node_modules/d3-')) {
            return 'viz-d3';
          }
          return undefined;
        },
      },
    },
  },
});
