import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Separate `.live.ts` extension in tests-live/ so default `vitest run` never
    // discovers live-broker tests. File parallelism off for clean broker restarts.
    include: ['tests-live/**/*.live.ts'],
    testTimeout: 45_000,
    hookTimeout: 45_000,
    fileParallelism: false,
  },
});
