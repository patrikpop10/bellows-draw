import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Existing unit tests drive the Phase 1 peer-snapshot path with a fake BellowsClient; new
    // streams-replay tests explicitly re-enable detection with vi.stubEnv('BD_STREAMS', '1').
    env: { BD_STREAMS: '0' },
  },
});
