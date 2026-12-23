import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Database-bound modules (executor, vault, notify) and the BullMQ/SMTP wiring are covered by the integration suites of
      // apps/api (test/publishing.int.test.ts) and apps/worker (test/worker.int.test.ts) against Postgres and Redis.
      exclude: ['src/**/*.test.ts', 'src/index.ts', 'src/executor.ts', 'src/vault.ts', 'src/notify.ts'],
      thresholds: { lines: 80 },
    },
  },
});
