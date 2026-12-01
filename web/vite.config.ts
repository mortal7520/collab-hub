import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  define: {
    'process.env.IS_PREACT': JSON.stringify('false'),
  },
  resolve: {
    alias: {
      'shiki/langs': path.resolve(__dirname, 'src/lib/shikiCuratedLangs.ts'),
      'shiki/wasm': path.resolve(__dirname, 'src/lib/emptyHighlightsStub.ts'),
      'shiki/engine/oniguruma': path.resolve(__dirname, 'src/lib/emptyHighlightsStub.ts'),
      '@pierre/highlights/themes/loader': path.resolve(__dirname, 'src/lib/emptyHighlightsStub.ts'),
      '@pierre/highlights': path.resolve(__dirname, 'src/lib/emptyHighlightsStub.ts'),
    },
  },
  worker: {
    format: 'es',
    rollupOptions: {
      output: {
        entryFileNames: 'v4-assets/elk-worker-[hash].js',
      },
    },
  },
  build: {
    outDir: path.resolve(__dirname, '../public/dist'),
    emptyOutDir: true,
    assetsDir: 'v4-assets',
    chunkSizeWarningLimit: 2400,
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
          if (id.includes('node_modules/echarts/') || id.includes('node_modules/zrender/')) {
            return 'echarts-vendor';
          }
          if (id.includes('node_modules/@antv/g6/')) {
            return 'g6-vendor';
          }
          return undefined;
        },
      },
    },
  },
});
