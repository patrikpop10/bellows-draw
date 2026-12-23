import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

// Reuse an existing local Chromium install instead of downloading ~170 MB:
// prefer a project-local one (PLAYWRIGHT_BROWSERS_PATH=0 style), then the sibling
// bellows-ts checkout that already carries the matching build (1260). Never writes
// into ~/.cache implicitly; CI installs its own via `playwright install chromium`.
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  const candidates = [
    path.join(root, 'node_modules/playwright-core/.local-browsers'),
    path.resolve(root, '../bellows-ts/node_modules/playwright-core/.local-browsers'),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (found) process.env.PLAYWRIGHT_BROWSERS_PATH = found;
}

export default {
  testDir: './e2e',
  // `.pw.mjs` matches neither Vitest's `tests/**/*.test.ts` nor `tsx scripts/e2e.ts`.
  testMatch: '**/*.pw.mjs',
  timeout: 120_000,
  workers: 1,
  // Keep Playwright artifacts inside gitignored node_modules so `git status` stays clean.
  outputDir: './node_modules/.cache/bellows-draw-pw-results',
  reporter: [['list']],
  use: {
    browserName: 'chromium',
    headless: true,
  },
};
