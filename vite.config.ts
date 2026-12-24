import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/** Writes dist/sw.js, which stores the whole app so the web version works offline. */
function offline(): Plugin {
  return {
    name: 'nour-offline',
    apply: 'build',
    closeBundle() {
      const files = readdirSync('dist', { recursive: true, withFileTypes: true })
        .filter((d) => d.isFile() && d.name !== 'sw.js')
        .map((d) => join(d.parentPath, d.name))
        .sort();
      const hash = createHash('sha256');
      for (const f of files) hash.update(f).update(readFileSync(f));
      const urls = files.map((f) => './' + relative('dist', f).split(sep).join('/'));
      const sw = readFileSync('scripts/sw.template.js', 'utf8')
        .replace('__VERSION__', hash.digest('hex').slice(0, 12))
        .replace('__FILES__', JSON.stringify(urls));
      writeFileSync('dist/sw.js', sw);
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [react(), offline()],
  build: { outDir: 'dist', target: 'chrome120', chunkSizeWarningLimit: 4000 },
  server: { port: 5173, strictPort: true },
});
