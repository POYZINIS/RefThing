import { cp, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

// PDF.js's character maps, standard 14 fonts, colour profiles and WebAssembly
// image decoders. It fetches them at run time; without them documents that
// rely on fonts they don't embed, CJK encodings, JPEG 2000 or JBIG2 render
// wrongly or slowly. They ship with the app at /pdfjs/, so nothing is
// fetched from the web (as in PDFThing).
const PDFJS = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const PDFJS_DIRECTORIES = ['cmaps', 'standard_fonts', 'wasm', 'iccs'];
const PDFJS_TYPES: Record<string, string> = {
  '.wasm': 'application/wasm',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
};

function pdfjsAssets(): Plugin {
  let output = '';
  return {
    name: 'pdfjs-assets',
    configResolved(config) {
      output = path.resolve(config.root, config.build.outDir, 'pdfjs');
    },
    configureServer(server) {
      server.middlewares.use('/pdfjs', async (request, response, next) => {
        const parts = decodeURIComponent((request.url ?? '').split('?')[0] ?? '')
          .split('/')
          .filter(Boolean);
        const [directory = '', ...rest] = parts;
        const file = path.resolve(PDFJS, directory, ...rest);
        if (
          !PDFJS_DIRECTORIES.includes(directory) ||
          !file.startsWith(path.join(PDFJS, directory) + path.sep)
        ) {
          next();
          return;
        }
        try {
          const data = await readFile(file);
          response.setHeader(
            'Content-Type',
            PDFJS_TYPES[path.extname(file)] ?? 'application/octet-stream',
          );
          response.end(data);
        } catch {
          next();
        }
      });
    },
    async closeBundle() {
      for (const directory of PDFJS_DIRECTORIES) {
        await cp(path.join(PDFJS, directory), path.join(output, directory), {
          recursive: true,
          // A JavaScript engine for documents' own scripts: never used here.
          filter: (source) => !path.basename(source).startsWith('quickjs-eval'),
        });
      }
    },
  };
}

// The e2e stack (e2e/stack.mjs) runs an isolated backend + Vite pair on other
// ports; everyday dev uses the defaults.
const apiPort = process.env.REFTHING_API_PORT ?? '7171';
const webPort = Number(process.env.REFTHING_WEB_PORT ?? 5173);

export default defineConfig({
  plugins: [react(), tailwindcss(), pdfjsAssets()],
  // The model worker is an ES module (three.js + its loaders).
  worker: { format: 'es' },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: webPort,
    strictPort: true,
    proxy: {
      '/api': { target: `http://localhost:${apiPort}`, ws: true },
      '/blob': `http://localhost:${apiPort}`,
      '/ws': {
        target: `ws://localhost:${apiPort}`,
        ws: true,
      },
    },
  },
});
