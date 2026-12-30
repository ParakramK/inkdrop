import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

const apiPort = process.env.PORT?.trim() || '3000';

export default defineConfig({
  outDir: './dist/client',
  server: { port: 4321 },
  vite: {
    plugins: [tailwindcss()],
    server: {
      proxy: {
        '/api': `http://127.0.0.1:${apiPort}`,
        '/p': `http://127.0.0.1:${apiPort}`,
      },
    },
  },
});
