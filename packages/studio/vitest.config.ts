import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    testTimeout: 120_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Job runners (uploads, exports, video, AI images, dispatcher), the Chromium renderer and the DB helpers need Postgres, S3,
      // clamd and Chromium: covered by test/studio.int.test.ts and the worker integration tests.
      exclude: [
        'src/**/*.test.ts',
        'src/index.ts',
        'src/deps.ts',
        'src/browser.ts',
        'src/uploads.ts',
        'src/exports.ts',
        'src/video.ts',
        'src/assets.ts',
        'src/ai.ts', // AI image job runner (budget ledger, storage, C2PA): test/studio.int.test.ts › AI Generate
        'src/jobs.ts', // queue dispatcher: apps/worker/test/studio-queues.int.test.ts
        'src/plan.ts', // re-exports only
      ],
      thresholds: { lines: 80 },
    },
  },
});
