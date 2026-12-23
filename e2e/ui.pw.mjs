/**
 * Real Chromium UI tests for `bellows-draw` — production `vite build` served by
 * `vite preview` (same-origin `/bwp` WebSocket proxy) talking straight to a real
 * `bell serve --ws-port`, no relay process.
 *
 * Mirrors bellows-ts's Playwright setup: `e2e/*.pw.mjs` + `playwright.config.mjs`
 * (testMatch only `.pw.mjs` files, artifacts under node_modules/.cache).
 */
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BellowsClient } from 'bellows-ts';
import { StreamsClient } from 'bellows-ts/streams';
import { spawnBell, cleanupAllSpawned } from '../tests-live/bell-harness.mjs';
import { spawnStreamsDaemon, cleanupAllStreams } from '../tests-live/streams-harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_ID = 'bd-pw';

let bell = null;
let preview = null;
let streams = null;
let streamsDataDir = '';
let baseUrl = '';
let previewLog = '';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitPreview(origin, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const res = await fetch(origin + '/');
      if (res.ok) return;
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`vite preview did not come up at ${origin}\n${previewLog}`);
}

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(root, 'dist/index.html'))) {
    throw new Error('dist/ missing — run `npm run build` first (test:browser does)');
  }
  bell = await spawnBell({ serverId: SERVER_ID });
  streams = await spawnStreamsDaemon({
    bellPort: bell.ports.tcp,
    config: {
      apiPrefix: '$STREAM.',
      segmentBytes: 65536,
      syncMs: 20,
      streams: [{ name: 'DRAW', subjects: ['draw.*.events'] }],
    },
  });
  await streams.waitConnected();
  streamsDataDir = streams.dataDir;
  const port = await freePort();
  const viteBin = path.join(root, 'node_modules/vite/bin/vite.js');
  preview = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: root,
      env: { ...process.env, BELLOW_WS_TARGET: `ws://127.0.0.1:${bell.ports.ws}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  preview.stdout.on('data', (c) => { previewLog += c.toString('utf8'); });
  preview.stderr.on('data', (c) => { previewLog += c.toString('utf8'); });
  baseUrl = `http://127.0.0.1:${port}`;
  await waitPreview(baseUrl);
});

test.afterAll(async () => {
  if (preview && preview.exitCode === null) {
    try { preview.kill('SIGKILL'); } catch { /* ignore */ }
  }
  if (streams) {
    try { await streams.stopGracefully(5000); } catch { /* ignore */ }
  }
  await cleanupAllStreams();
  if (bell) {
    try { await bell.stopGracefully(5000); } catch { /* ignore */ }
  }
  await cleanupAllSpawned();
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
async function openBoard(browser, session, name = '') {
  const context = await browser.newContext();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseUrl });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/?session=${session}`);
  if (name) await page.locator('.name-input').fill(name);
  return { context, page };
}

async function waitOpen(page, presence = null, timeout = 15_000) {
  try {
    await page.waitForFunction(
      (want) => {
        const meta = document.querySelector('.meta');
        if (!meta || !meta.querySelector('.dot.open')) return false;
        if (want === null) return true;
        const m = (meta.textContent || '').match(/(\d+)\s+online/);
        return !!m && Number(m[1]) === want;
      },
      presence,
      { timeout },
    );
  } catch (e) {
    const info = await page.evaluate(() => ({
      meta: document.querySelector('.meta')?.textContent,
      toast: document.querySelector('.toast')?.textContent,
      url: location.href,
      text: document.body.innerText.slice(0, 200),
    })).catch((err) => ({ evalError: String(err) }));
    throw new Error(`${e.message} — ${JSON.stringify(info)}`);
  }
}

async function waitPresence(page, want, timeout = 15_000) {
  await page.waitForFunction(
    (n) => {
      const meta = document.querySelector('.meta');
      const m = meta && (meta.textContent || '').match(/(\d+)\s+online/);
      return !!m && Number(m[1]) === n;
    },
    want,
    { timeout },
  );
}

const baseCanvas = (page) => page.locator('.board canvas').first();

/** Count pixels differing from the board background colour. */
function nonBgPixels(page) {
  return baseCanvas(page).evaluate((c) => {
    const { width, height } = c;
    const data = c.getContext('2d').getImageData(0, 0, width, height).data;
    const bg = [data[0], data[1], data[2]];
    let n = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (
        Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]) > 24
      ) n++;
    }
    return n;
  });
}

function canvasSignature(page) {
  return baseCanvas(page).evaluate((c) => c.toDataURL());
}

/** RGB at logical board coordinates (canvas pixels = 1600x1000 logical units). */
function pixelAt(page, x, y) {
  return baseCanvas(page).evaluate((c, [px, py]) => {
    const d = c.getContext('2d').getImageData(px, py, 1, 1).data;
    return [d[0], d[1], d[2]];
  }, [x, y]);
}

/** Count non-background rows in a vertical slice of a canvas column. */
function columnThickness(page, x, yFrom, yTo) {
  return baseCanvas(page).evaluate((c, [px, y0, y1]) => {
    const ctx = c.getContext('2d');
    const { width } = c;
    const all = ctx.getImageData(0, 0, width, c.height).data;
    const bg = [all[0], all[1], all[2]];
    let rows = 0;
    for (let y = y0; y <= y1; y++) {
      const i = (y * width + px) * 4;
      if (
        Math.abs(all[i] - bg[0]) + Math.abs(all[i + 1] - bg[1]) + Math.abs(all[i + 2] - bg[2]) > 24
      ) rows++;
    }
    return rows;
  }, [x, yFrom, yTo]);
}

/** Real mouse drag on the board from logical point to logical point. */
async function drawStroke(page, from, to, steps = 12) {
  const box = await page.locator('.board').boundingBox();
  const at = ([lx, ly]) => ({
    x: box.x + (lx / 1600) * box.width,
    y: box.y + (ly / 1000) * box.height,
  });
  const a = at(from);
  const b = at(to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(a.x + ((b.x - a.x) * i) / steps, a.y + ((b.y - a.y) * i) / steps);
  }
  await page.mouse.up();
}


async function streamDrawInfo() {
  const c = await BellowsClient.connect('127.0.0.1', bell.ports.tcp, {
    heartbeat: false,
    requestTimeoutMs: 2000,
    connectTimeoutMs: 2000,
  });
  try {
    const sdk = new StreamsClient(c);
    return await sdk.info(2000);
  } finally {
    await c.close();
  }
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------
test('two contexts draw real mouse strokes → peer pixels change and converge', async ({ browser }) => {
  const a = await openBoard(browser, 'ui-draw', 'alice');
  const b = await openBoard(browser, 'ui-draw', 'bob');
  try {
    await waitOpen(a.page);
    await waitOpen(b.page);
    await waitOpen(a.page, 2);
    await waitOpen(b.page, 2);
    expect(await nonBgPixels(a.page)).toBe(0);
    expect(await nonBgPixels(b.page)).toBe(0);
    const empty = await canvasSignature(a.page);

    await drawStroke(a.page, [200, 200], [700, 600]);
    await expect.poll(() => nonBgPixels(b.page)).toBeGreaterThan(0);
    await expect.poll(async () => (await canvasSignature(a.page)) === (await canvasSignature(b.page))).toBe(true);
    expect(await canvasSignature(a.page)).not.toBe(empty);

    const afterA = await nonBgPixels(b.page);
    await drawStroke(b.page, [900, 300], [1200, 750]);
    await expect.poll(() => nonBgPixels(a.page)).toBeGreaterThan(afterA);
    await expect.poll(async () => (await canvasSignature(a.page)) === (await canvasSignature(b.page))).toBe(true);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

test('presence shows 2 online and drops to 1 online when a tab closes', async ({ browser }) => {
  const a = await openBoard(browser, 'ui-presence', 'alice');
  const b = await openBoard(browser, 'ui-presence', 'bob');
  try {
    await waitOpen(a.page);
    await waitOpen(b.page);
    await waitOpen(a.page, 2);
    await waitOpen(b.page, 2);

    await b.context.close();
    // No pagehide needed: peer expiry (15 s TTL, 5 s heartbeat tick) drops the count.
    await waitPresence(a.page, 1, 30_000);
  } finally {
    await a.context.close();
    await b.context.close().catch(() => {});
  }
});

test('named pointer label is visible on peer, rename updates it, idle pointer fades', async ({ browser }) => {
  const a = await openBoard(browser, 'ui-cursor', 'alice');
  const b = await openBoard(browser, 'ui-cursor', 'bob');
  try {
    await waitOpen(a.page);
    await waitOpen(b.page);
    await waitOpen(a.page, 2);
    await waitOpen(b.page, 2);

    const bBox = await a.page.locator('.board').boundingBox();
    await a.page.mouse.move(bBox.x + bBox.width * 0.5, bBox.y + bBox.height * 0.5);
    await expect(b.page.locator('.board .cursor-name')).toHaveText('alice');
    expect(await b.page.locator('.board .cursor').count()).toBeGreaterThan(0);

    await a.page.locator('.name-input').fill('alice-renamed');
    await expect(b.page.locator('.board .cursor-name')).toHaveText('alice-renamed');

    // >5 s idle: peer's local prune removes the stale pointer.
    await expect.poll(() => b.page.locator('.board .cursor').count(), { timeout: 12_000 }).toBe(0);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

test('clear wipes peer canvas, sessions are isolated, invalid session falls back to default', async ({ browser }) => {
  const a = await openBoard(browser, 'ui-clear', 'alice');
  const b = await openBoard(browser, 'ui-clear', 'bob');
  const c = await openBoard(browser, 'ui-iso-a', 'carol');
  const d = await openBoard(browser, 'ui-iso-b', 'dave');
  const e = await openBoard(browser, '../evil');
  try {
    await waitOpen(a.page, 2);
    await waitOpen(b.page, 2);

    await drawStroke(a.page, [300, 300], [800, 700]);
    await expect.poll(() => nonBgPixels(b.page)).toBeGreaterThan(0);

    await a.page.getByRole('button', { name: 'clear board' }).click();
    await expect.poll(() => nonBgPixels(b.page)).toBe(0);
    await expect.poll(() => nonBgPixels(a.page)).toBe(0);

    // isolation: a clear in `ui-iso-a` never clears `ui-iso-b`
    await waitOpen(c.page, 1);
    await waitOpen(d.page, 1);
    await drawStroke(d.page, [250, 250], [750, 650]);
    await expect.poll(() => nonBgPixels(d.page)).toBeGreaterThan(0);
    const dBefore = await canvasSignature(d.page);

    await drawStroke(c.page, [400, 400], [600, 600]);
    await expect.poll(() => nonBgPixels(c.page)).toBeGreaterThan(0);
    await c.page.getByRole('button', { name: 'clear board' }).click();
    await expect.poll(() => nonBgPixels(c.page)).toBe(0);
    await c.page.waitForTimeout(500);
    expect(await nonBgPixels(d.page)).toBeGreaterThan(0);
    expect(await canvasSignature(d.page)).toBe(dBefore);

    // hostile/invalid session param falls back to the shared `default` board
    await expect(e.page).toHaveURL(/\?session=default$/);
    await expect(e.page.locator('.session-chip b')).toHaveText('default');
    await waitOpen(e.page, 1);
  } finally {
    for (const p of [a, b, c, d, e]) await p.context.close();
  }
});

test('toolbar color, width, eraser work and invite-link button shows toast', async ({ browser }) => {
  const a = await openBoard(browser, 'ui-tools', 'artist');
  const b = await openBoard(browser, 'ui-tools', 'viewer');
  try {
    await waitOpen(a.page, 2);
    await waitOpen(b.page, 2);

    // colour: blue stroke shows up blue on the peer canvas
    await a.page.getByRole('button', { name: 'color #2563eb' }).click();
    await drawStroke(a.page, [200, 400], [950, 400]);
    await expect.poll(() => nonBgPixels(b.page)).toBeGreaterThan(0);
    const [r, , bl] = await pixelAt(b.page, 500, 400);
    expect(bl).toBeGreaterThan(150);
    expect(bl).toBeGreaterThan(r + 80);

    // width: slider at 12 produces a visibly thicker stroke than the default 4
    await a.page.getByRole('button', { name: 'color #16a34a' }).click();
    const widthInput = a.page.locator('input[aria-label="stroke width"]');
    await widthInput.evaluate((el) => {
      el.value = '12';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await drawStroke(a.page, [200, 750], [950, 750]);
    await expect.poll(() => pixelAt(b.page, 500, 750).then((p) => p[1] > p[0] + 40 && p[1] > 80)).toBe(true);
    const thick = await columnThickness(b.page, 400, 700, 800);
    expect(thick).toBeGreaterThanOrEqual(10);

    // eraser: erasing through the blue stroke restores the background there
    await a.page.getByRole('button', { name: 'eraser' }).click();
    await drawStroke(a.page, [380, 400], [620, 400]);
    await expect.poll(async () => {
      const p = await pixelAt(b.page, 500, 400);
      return p.every((v) => v > 245);
    }).toBe(true);
    const [r2, , b2] = await pixelAt(b.page, 800, 400);
    expect(b2).toBeGreaterThan(r2 + 80);

    // invite link: copies the current URL and shows the toast
    await a.page.locator('.session-chip').click();
    await expect(a.page.locator('.toast')).toHaveText('invite link copied');
    const copied = await a.page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain('?session=ui-tools');
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

test('Streams replay: board survives zero peers online and replay consumers leave no files', async ({ browser }) => {
  const infoBefore = await streamDrawInfo();
  const drawBefore = infoBefore.streams.find((s) => s.name === 'DRAW');
  const baselineSeq = drawBefore ? drawBefore.lastSeq : 0;

  const a = await openBoard(browser, 'ui-replay', 'alice');
  try {
    await waitOpen(a.page, 1);
    await drawStroke(a.page, [200, 200], [650, 550]);
    await drawStroke(a.page, [950, 250], [1250, 750]);
    await expect.poll(() => nonBgPixels(a.page)).toBeGreaterThan(0);

    // Wait for the final pointer-up events to reach the bstreams DRAW log + commit barrier.
    let lastSeen = -1;
    await expect.poll(async () => {
      const info = await streamDrawInfo();
      const s = info.streams.find((x) => x.name === 'DRAW');
      if (!s || s.lastSeq <= baselineSeq || s.lastCommittedSeq < s.lastSeq) {
        lastSeen = -1;
        return false;
      }
      const stable = s.lastSeq === lastSeen;
      lastSeen = s.lastSeq;
      return stable;
    }, { timeout: 10_000, intervals: [150, 200, 250] }).toBe(true);
    const sigA = await canvasSignature(a.page);
    await a.context.close(); // zero browsers/peers for this session remain

    const b = await openBoard(browser, 'ui-replay', 'bob');
    try {
      await waitOpen(b.page, 1);
      await expect.poll(() => nonBgPixels(b.page), { timeout: 10_000 }).toBeGreaterThan(0);
      await expect.poll(async () => (await canvasSignature(b.page)) === sigA, { timeout: 10_000 }).toBe(true);

      // Ephemeral replay consumer is deleted (and never writes .json/.cur files per join).
      await expect.poll(async () => {
        const info = await streamDrawInfo();
        return info.consumers.filter((c) => c.ephemeral && c.name.startsWith('replay-')).length;
      }, { timeout: 5000 }).toBe(0);
      const consumerDir = path.join(streamsDataDir, 'consumers', 'DRAW');
      const files = fs.existsSync(consumerDir) ? fs.readdirSync(consumerDir) : [];
      expect(files).toEqual([]);
    } finally {
      await b.context.close();
    }
  } finally {
    await a.context.close().catch(() => {});
  }
});

test('Streams replay: concurrent writes during replay converge to identical boards', async ({ browser }) => {
  const writer = await openBoard(browser, 'ui-concurrent', 'writer');
  let r1 = null;
  let r2 = null;
  try {
    await waitOpen(writer.page, 1);
    const openR1 = openBoard(browser, 'ui-concurrent', 'reader-1');
    const openR2 = openBoard(browser, 'ui-concurrent', 'reader-2');
    const drawWhileReplaying = (async () => {
      await drawStroke(writer.page, [150, 150], [600, 450]);
      await drawStroke(writer.page, [800, 200], [1150, 650]);
      await drawStroke(writer.page, [300, 700], [900, 850]);
    })();
    [r1, r2] = await Promise.all([openR1, openR2, drawWhileReplaying]);
    await waitOpen(writer.page);
    await waitOpen(r1.page);
    await waitOpen(r2.page);
    await expect.poll(async () => {
      const [sw, s1, s2] = await Promise.all([
        canvasSignature(writer.page),
        canvasSignature(r1.page),
        canvasSignature(r2.page),
      ]);
      const pixels = await nonBgPixels(r1.page);
      return pixels > 0 && sw === s1 && s1 === s2;
    }, { timeout: 10_000 }).toBe(true);
  } finally {
    await r1?.context.close().catch(() => {});
    await r2?.context.close().catch(() => {});
    await writer.context.close();
  }
});

test('broker SIGTERM restart: reconnecting toast, then open and strokes sync again', async ({ browser }) => {
  const a = await openBoard(browser, 'ui-restart', 'alice');
  const b = await openBoard(browser, 'ui-restart', 'bob');
  try {
    await waitOpen(a.page, 2);
    await waitOpen(b.page, 2);
    await drawStroke(a.page, [250, 250], [650, 650]);
    await expect.poll(() => nonBgPixels(b.page)).toBeGreaterThan(0);
    await expect.poll(async () => (await canvasSignature(a.page)) === (await canvasSignature(b.page))).toBe(true);
    const beforeRestart = await canvasSignature(a.page);

    const { ports } = bell;
    await bell.stopGracefully(5000);

    await expect(a.page.locator('.meta')).toContainText('reconnecting broker');
    await expect(a.page.locator('.toast')).toContainText(
      'broker offline — sharing paused, reconnecting automatically…',
    );
    await expect(b.page.locator('.meta')).toContainText('reconnecting broker');

    bell = await spawnBell({ port: ports.tcp, wsPort: ports.ws, serverId: SERVER_ID });
    await waitOpen(a.page, null, 25_000);
    await waitOpen(b.page, null, 25_000);
    await expect(a.page.locator('.toast')).toHaveCount(0);
    await waitOpen(a.page, 2, 20_000);
    await waitOpen(b.page, 2, 20_000);

    // board re-synced via peer snapshot: stroke drawn before the restart survived
    await expect.poll(() => nonBgPixels(b.page)).toBeGreaterThan(0);
    await expect.poll(async () => (await canvasSignature(a.page)) === beforeRestart).toBe(true);

    // reconnected peers still answer snapshot requests: a fresh joiner sees the board
    const f = await openBoard(browser, 'ui-restart', 'frank');
    try {
      await waitOpen(f.page, null, 20_000);
      await expect.poll(() => nonBgPixels(f.page)).toBeGreaterThan(0);
    } finally {
      await f.context.close();
    }

    // and new strokes still flow after the restart
    const beforeB = await canvasSignature(b.page);
    await drawStroke(a.page, [1000, 200], [1300, 700]);
    await expect.poll(async () => (await canvasSignature(b.page)) !== beforeB).toBe(true);
    await expect.poll(async () => (await canvasSignature(a.page)) === (await canvasSignature(b.page))).toBe(true);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});
