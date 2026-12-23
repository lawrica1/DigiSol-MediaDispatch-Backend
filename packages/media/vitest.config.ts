import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    testTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // storage.ts (S3 client) and clamav.ts (clamd socket) talk to real services: covered by test/media.int.test.ts.
      exclude: ['src/**/*.test.ts', 'src/index.ts', 'src/storage.ts', 'src/clamav.ts'],
      thresholds: { lines: 80 },
    },
  },
});
