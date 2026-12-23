import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/tokens.ts', 'src/signing.ts', 'src/flags.ts', 'src/access.ts', 'src/credentials.ts'],
      thresholds: { lines: 95, branches: 85 },
    },
  },
});
