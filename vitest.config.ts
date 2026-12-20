import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@freesolo-mcp\/core\/node$/, replacement: r('./packages/core/src/node/index.ts') },
      { find: /^@freesolo-mcp\/core$/, replacement: r('./packages/core/src/index.ts') },
      {
        find: /^@freesolo-mcp\/server-http$/,
        replacement: r('./packages/server-http/src/index.ts'),
      },
    ],
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'scripts/**/*.test.ts'],
    environment: 'node',
    testTimeout: 15000,
    coverage: {
      provider: 'v8',
      include: ['packages/core/src/**/*.ts'],
      reporter: ['text-summary', 'lcov'],
      thresholds: { lines: 85 },
    },
  },
});
