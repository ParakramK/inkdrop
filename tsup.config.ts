import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/server/index.ts'],
  format: ['esm'],
  outDir: 'dist/server',
  clean: true,
  // tsup strips `node:` by default, but `node:sqlite` needs the prefix on Node.
  removeNodeProtocol: false,
});
