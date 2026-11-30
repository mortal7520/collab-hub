import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function offlineAssetsPlugin() {
  return {
    name: 'collabhub-offline-assets',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      if (!id.includes('@excalidraw')) return null;
      let next = code;
      let changed = false;
      if (next.includes('ASSETS_FALLBACK_URL')) {
        next = next.replace(
          /"ASSETS_FALLBACK_URL",\s*`https:\/\/esm\.sh\/[^\n;)]+\/dist\/prod\/`/g,
          '"ASSETS_FALLBACK_URL",((typeof window!=="undefined"&&window.location)?new URL("./excalidraw-assets/",window.location.href).toString():"./excalidraw-assets/")',
        );
        next = next.replace(
          /return\s+([a-zA-Z0-9_$]+)\.push\(new URL\(([^,]+),\s*[a-zA-Z0-9_$]+\.ASSETS_FALLBACK_URL\)\),\s*\1/g,
          'if(!$1.length){$1.push(new URL($2,((typeof window!=="undefined"&&window.location)?new URL("./excalidraw-assets/",window.location.href).toString():"./excalidraw-assets/")))}return $1',
        );
        changed = next !== code;
      }
      if (next.includes('"unload",this.onUnload') || next.includes("'unload',this.onUnload")) {
        const replaced = next
          .replaceAll('"unload",this.onUnload', '"pagehide",this.onUnload')
          .replaceAll("'unload',this.onUnload", "'pagehide',this.onUnload");
        if (replaced !== next) {
          next = replaced;
          changed = true;
        }
      }
      return changed ? { code: next, map: null } : null;
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [offlineAssetsPlugin(), react(), tailwindcss()],
  define: {
    'process.env.IS_PREACT': JSON.stringify('false'),
  },
  build: {
    outDir: path.resolve(__dirname, '../public/dist'),
    emptyOutDir: true,
    assetsDir: 'v4-assets',
    chunkSizeWarningLimit: 1800,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/react-dom') || id.includes('node_modules/scheduler')) return 'react-vendor';
          return undefined;
        },
      },
    },
  },
});
