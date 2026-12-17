import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open, readFile, writeFile, rename, mkdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkConnection } from './pages-watchdog.mjs';

const exec = promisify(execFile);
export const root = fileURLToPath(new URL('../', import.meta.url));
const data = join(root, '.data');
const stateFile = join(data, 'pages-watchdog-state.json');
const lockPath = join(data, 'pages-watchdog.lock');
const origin = 'https://syhm-zentrixa.github.io';
const page = `${origin}/pine-copper/`;
const repo = 'syhm-zentrixa/pine-copper';
const localOrigin = 'http://127.0.0.1:8788';
const domain = `gui/${process.getuid()}`;
const label = (name) => `com.pine.pages.${name}`;

async function command(file, args) {
  try {
    const { stdout } = await exec(file, args, {
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout.trim();
  } catch {
    // Never write auth details or command output from credential helpers to logs.
    throw new Error(`${file.split('/').pop()} ${args[0]} failed or timed out`);
  }
}
const gh = (args) => command('/opt/homebrew/bin/gh', args);
const launchctl = (args) => command('/bin/launchctl', args);

export async function readState() {
  try {
    return JSON.parse(await readFile(stateFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}
async function save(state) {
  await mkdir(data, { recursive: true, mode: 0o700 });
  const temp = `${stateFile}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  await rename(temp, stateFile);
}

async function fetchBody(url, { timeout = 10_000, limit = 2 * 1024 * 1024, headers = {} } = {}) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeout),
    headers,
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new Error('Response too large');
    chunks.push(Buffer.from(chunk));
  }
  return { response, text: Buffer.concat(chunks).toString('utf8') };
}
export async function catalog(base, cors, { timeout = 10_000 } = {}) {
  try {
    const { response, text } = await fetchBody(`${base}/api/dramas?cursor=`, {
      timeout,
      headers: { Origin: origin },
    });
    return (
      (!cors || response.headers.get('access-control-allow-origin') === origin) &&
      Array.isArray(JSON.parse(text).items)
    );
  } catch {
    return false;
  }
}
async function tunnel() {
  let file;
  try {
    file = await open(join(data, 'logs/pages-tunnel-error.log'));
    const { size } = await file.stat();
    const bytes = Math.min(size, 256 * 1024);
    const buffer = Buffer.alloc(bytes);
    await file.read(buffer, 0, bytes, size - bytes);
    const urls = [
      ...buffer.toString().matchAll(/\|\s+(https:\/\/[a-z0-9-]+\.trycloudflare\.com)\s+\|/g),
    ];
    return urls.length ? { url: urls.at(-1)[1] } : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    await file?.close();
  }
}
async function ensureServices() {
  for (const name of ['api', 'tunnel']) {
    try {
      await launchctl(['print', `${domain}/${label(name)}`]);
    } catch {
      const plist = join(homedir(), 'Library/LaunchAgents', `${label(name)}.plist`);
      await launchctl(['bootstrap', domain, plist]);
    }
  }
}
async function pageUses(url) {
  try {
    const { text } = await fetchBody(`${page}?connection-check=${Date.now()}`, {
      headers: { 'Cache-Control': 'no-cache' },
    });
    const scripts = [...text.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)];
    for (const [, src] of scripts.slice(0, 3)) {
      const asset = new URL(src, page);
      if (asset.origin !== origin || !asset.pathname.startsWith('/pine-copper/assets/')) continue;
      if ((await fetchBody(asset.href)).text.includes(url)) return true;
    }
  } catch {
    /* CDN propagation or network error: retry the verification. */
  }
  return false;
}

const io = {
  now: Date.now,
  localOrigin,
  save,
  ensureServices,
  tunnel,
  catalog,
  pageUses,
  backendAlive: async () => {
    try {
      return (
        JSON.parse((await fetchBody(`${localOrigin}/api/health`, { timeout: 4000 })).text).ok ===
        true
      );
    } catch {
      return false;
    }
  },
  online: async () => {
    try {
      await fetchBody('https://api.github.com/', { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  },
  restart: (name) => launchctl(['kickstart', '-k', `${domain}/${label(name)}`]),
  variable: () => gh(['variable', 'get', 'VITE_API_BASE_URL', '--repo', repo]),
  setVariable: (url) => gh(['variable', 'set', 'VITE_API_BASE_URL', '--repo', repo, '--body', url]),
  findRun: async (url) => {
    const runs = JSON.parse(
      await gh([
        'run',
        'list',
        '--repo',
        repo,
        '--workflow',
        'pages.yml',
        '--event',
        'workflow_dispatch',
        '--limit',
        '30',
        '--json',
        'databaseId,status,conclusion,displayTitle,updatedAt',
      ]),
    );
    return runs.find((run) => run.displayTitle === `Connect API ${url}`);
  },
  dispatch: (url) =>
    gh([
      'workflow',
      'run',
      'pages.yml',
      '--repo',
      repo,
      '--ref',
      'main',
      '-f',
      `api_base_url=${url}`,
    ]),
};

// launchd serializes this job; the lock also protects against manual --check.
async function acquireLock() {
  await mkdir(data, { recursive: true, mode: 0o700 });
  try {
    await mkdir(lockPath, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let owner;
    try {
      owner = JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8'));
    } catch {
      if (Date.now() - (await stat(lockPath)).mtimeMs < 5 * 60_000) return false;
    }
    if (owner?.pid) {
      try {
        process.kill(owner.pid, 0);
        return false;
      } catch (error) {
        if (error.code !== 'ESRCH') return false;
      }
    }
    await rm(lockPath, { recursive: true, force: true });
    try {
      await mkdir(lockPath, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  }
  await writeFile(join(lockPath, 'owner.json'), JSON.stringify({ pid: process.pid }), {
    mode: 0o600,
  });
  return true;
}

export async function run() {
  if (!(await acquireLock())) return console.log('A watchdog check is already running.');
  try {
    const state = await checkConnection(await readState(), io);
    await save(state);
    console.log(`${new Date(state.checkedAt).toISOString()} ${state.status}: ${state.message}`);
  } finally {
    await rm(lockPath, { recursive: true, force: true });
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const action = process.argv[2] || '--check';
  if (action === '--status') console.log(JSON.stringify(await readState(), null, 2));
  else if (action === '--check')
    await run().catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  else throw new Error('Use --check or --status.');
}
