/**
 * Process harness for spawning a REAL `bstreams serve` sidecar in bellows-draw tests
 * (Playwright UI e2e + Node live tests). Builds sibling tools/Bellows.Streams (or uses
 * BSTREAMS_BIN), gives each daemon a private temp data/config dir unless a caller reuses one
 * (for kill -9 recovery tests), and only ever signals child PIDs this process spawned.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const bellowsRepoDir = path.resolve(
  process.env.BELLOW_REPO_DIR ?? path.join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'bellows'),
);

const active = new Map(); // pid -> { child, tmpDir }
let exitHook = false;
function installExitHook() {
  if (exitHook) return;
  exitHook = true;
  process.on('exit', () => {
    for (const [, rec] of active) {
      try { process.kill(rec.pid, 'SIGCONT'); } catch { /* ignore */ }
      try { process.kill(rec.pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  });
}
installExitHook();

function streamsExecutable() {
  const exe = process.platform === 'win32' ? 'bstreams.exe' : 'bstreams';
  return path.join(bellowsRepoDir, 'tools/Bellows.Streams/bin/Release/net11.0', exe);
}

export function ensureStreamsBuilt() {
  if (process.env.BSTREAMS_BIN) return process.env.BSTREAMS_BIN;
  const exe = streamsExecutable();
  if (!fs.existsSync(exe)) {
    execFileSync('dotnet', ['build', 'tools/Bellows.Streams', '-c', 'Release'], {
      cwd: bellowsRepoDir,
      stdio: 'inherit',
    });
  }
  return exe;
}

export async function spawnStreamsDaemon({
  bellPort,
  config,
  apiToken,
  token,
  extraArgs = [],
  tmpDir: existingTmpDir = null,
  keepDir = false,
}) {
  const ownsDir = existingTmpDir === null;
  const tmpDir = existingTmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'bd-streams-'));
  const tmpTmp = path.join(tmpDir, 'tmp');
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(tmpTmp, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const configPath = path.join(tmpDir, 'streams.json');
  if (ownsDir || !fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  }
  const exe = ensureStreamsBuilt();
  const args = [
    'serve',
    '--data', dataDir,
    '--connect', `127.0.0.1:${bellPort}`,
    '--config', configPath,
    '--lease-ms', '200',
    '--ephemeral-ms', '60000',
    ...(apiToken ? ['--api-token', apiToken] : []),
    ...(token ? ['--token', token] : []),
    ...extraArgs,
  ];
  const child = spawn(exe, args, {
    cwd: tmpDir,
    env: { ...process.env, TMPDIR: tmpTmp, TEMP: tmpTmp, TMP: tmpTmp },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  active.set(child.pid, { pid: child.pid, child, tmpDir: keepDir ? null : tmpDir });
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => { out += c.toString('utf8'); });
  child.stderr.on('data', (c) => { err += c.toString('utf8'); });
  const exit = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const cleanupDir = () => {
    if (ownsDir && !keepDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    active.delete(child.pid);
  };
  return {
    child,
    pid: child.pid,
    tmpDir,
    dataDir,
    tmpTmp,
    configPath,
    stdout: () => out,
    stderr: () => err,
    exit,
    async waitConnected(timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      while (!out.includes('bstreams serve: connected')) {
        if (child.exitCode !== null) {
          throw new Error(`bstreams exited early (code=${child.exitCode}):\n${out}\n${err}`);
        }
        if (Date.now() >= deadline) throw new Error(`bstreams never connected:\n${out}\n${err}`);
        await new Promise((r) => setTimeout(r, 30));
      }
    },
    async stopGracefully(timeoutMs = 5000) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
      const res = await Promise.race([
        exit,
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), timeoutMs)),
      ]);
      if (res && res.timeout) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        await Promise.race([exit, new Promise((r) => setTimeout(r, 2000))]);
      }
      cleanupDir();
      return res;
    },
    async forceCleanup() {
      try { child.kill('SIGCONT'); } catch { /* ignore */ }
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      // For kill -9 recovery tests, do not cleanupDir for the killed process if keepDir; the
      // caller reuses the directory for the restarted daemon and removes it in its own finally.
      await Promise.race([exit, new Promise((r) => setTimeout(r, 3000))]);
      if (!keepDir) cleanupDir();
      else active.delete(child.pid);
    },
    removeDir() {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

export async function cleanupAllStreams() {
  for (const [, rec] of [...active]) {
    try { process.kill(rec.pid, 'SIGCONT'); } catch { /* ignore */ }
    if (rec.child.exitCode === null && rec.child.signalCode === null) {
      try { rec.child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    if (rec.tmpDir) {
      try { fs.rmSync(rec.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    active.delete(rec.pid);
  }
}
