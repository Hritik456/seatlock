import { defineConfig } from 'vitest/config';

// The "source" condition makes @seatlock/core resolve to its TypeScript source, so tests need no build.
const conditions = ['source', 'module', 'node', 'development|production'];
const shared = { resolve: { conditions }, ssr: { resolve: { conditions } } };

export default defineConfig({
  test: {
    projects: [
      {
        ...shared,
        test: { name: 'unit', include: ['{packages,apps}/*/test/unit/**/*.test.ts', 'scripts/test/unit/**/*.test.ts'] },
      },
      {
        ...shared,
        test: {
          name: 'int',
          include: ['{packages,apps}/*/test/int/**/*.test.ts', 'scripts/test/int/**/*.test.ts'],
          testTimeout: 20_000,
          hookTimeout: 20_000,
        },
      },
    ],
  },
});
