import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { fileURLToPath } from 'url';

const scripts = fileURLToPath(new URL('../scripts', import.meta.url));

export default defineConfig({
  plugins: [viteSingleFile()],
  resolve: { alias: { '@lib': `${scripts}/lib` } },
  server: { fs: { allow: ['..'] } },
  build: { target: 'es2022', chunkSizeWarningLimit: 6000 },
  define: { global: 'globalThis' },
});
