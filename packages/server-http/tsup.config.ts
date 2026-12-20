import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsup';

/**
 * Two self-contained ESM files with every dependency bundled in:
 *   dist/vercel.js  the Vercel function body, re-exported by api/index.js
 *   dist/index.js   createApp, for other hosts
 *
 * Bundling means the deployed function does not depend on the host resolving pnpm
 * workspace links or compiling TypeScript. `@freesolo-mcp/core` is taken from its source,
 * so core does not have to be built first.
 */
export default defineConfig({
  entry: { index: 'src/index.ts', vercel: 'src/vercel.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  dts: false,
  splitting: false,
  sourcemap: false,
  noExternal: [/.*/],
  esbuildOptions(options) {
    options.alias = {
      ...options.alias,
      '@freesolo-mcp/core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
    };
  },
});
