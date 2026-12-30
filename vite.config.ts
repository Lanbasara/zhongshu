import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { productBoundary } from './scripts/design-boundaries.ts';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';

// Keep PDF.js, character maps and image decoders on this origin. Only ship
// the JS decoders, never the scripting sandbox or the generic PDF viewer.
const root = fileURLToPath(new URL('.', import.meta.url));
const pdf = resolve(root, 'node_modules/pdfjs-dist');
const resources = new Map<string, Buffer>([['assets/pdf/worker.js', readFileSync(resolve(pdf, 'build/pdf.worker.min.mjs'))]]);
for (const directory of ['cmaps', 'standard_fonts', 'wasm']) {
  for (const name of readdirSync(resolve(pdf, directory))) {
    if (!/^(?:[\w.-]+\.(?:bcmap|ttf|pfb)|(?:jbig2|openjpeg)_nowasm_fallback\.js|LICENSE\w*)$/.test(name)) continue;
    resources.set('assets/pdf/' + directory + '/' + name, readFileSync(resolve(pdf, directory, name)));
  }
}
const pdfResources: Plugin = {
  name: 'pdf-resources',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const path = req.url?.slice(1) ?? '';
      const data = resources.get(path);
      if (!data) return next();
      res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
      res.end(data);
    });
  },
  generateBundle() {
    for (const [fileName, source] of resources) this.emitFile({ type: 'asset', fileName, source });
  },
};

export default defineConfig({
  root: 'src/web',
  plugins: [react(), tailwind(), pdfResources, productBoundary(root, resources)],
  build: { outDir: '../../dist/public', emptyOutDir: false, sourcemap: false },
  server: { host: '127.0.0.1', port: 3000, strictPort: true, proxy: { '/api': 'http://127.0.0.1:3001' } },
});
