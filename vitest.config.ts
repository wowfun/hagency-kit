import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/tests/**/*.test.ts', 'tests/scripts/**/*.test.ts'],
    pool: 'forks',
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 15_000,
    globalSetup: ['./vitest.global-setup.ts'],
  },
});
