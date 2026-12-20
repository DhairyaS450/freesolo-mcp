import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsup';

const fromHere = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/**
 * One bundled file, dist/cli.js, with every dependency inside it. The published package
 * has no runtime dependencies, so `npx -y freesolo-mcp` installs one small package.
 *
 * No type declarations: this package is a program, not a library, and the tsup dts
 * plugin does not support the native TypeScript 7 compiler.
 */
export default defineConfig({
  entry: { cli: 'src/cli.ts' },
  outDir: 'dist',
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  bundle: true,
  splitting: false,
  // Bundle everything, including packages that tsup would leave as imports.
  noExternal: [/.*/],
  clean: true,
  dts: false,
  sourcemap: false,
  minify: false,
  // scripts/third-party.mjs reads this to list the packages inside the bundle, then deletes it.
  metafile: true,
  // Keep `node:` on built-in imports. Node 20 understands it.
  removeNodeProtocol: false,
  // The package is "type": "module", so a .js file is an ES module.
  outExtension: () => ({ js: '.js' }),
  esbuildOptions(options) {
    // Build from the core source files, never from a core build that may be out of date.
    options.alias = {
      ...options.alias,
      '@freesolo-mcp/core/node': fromHere('../core/src/node/index.ts'),
      '@freesolo-mcp/core': fromHere('../core/src/index.ts'),
    };
  },
});
