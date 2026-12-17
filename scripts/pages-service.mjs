import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { root as checkout } from './pages-watchdog-runtime.mjs';

if (platform() !== 'darwin') throw new Error('This service installer requires macOS launchd.');
const root = resolve(checkout);
const directory = join(homedir(), 'Library/LaunchAgents');
const domain = `gui/${process.getuid()}`;
const xml = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const entries = [
  [
    'api',
    ['/usr/local/bin/node', '--env-file-if-exists=.env', 'server/index.mjs'],
    { HOST: '127.0.0.1', PORT: '8788' },
    true,
  ],
  [
    'tunnel',
    [
      '/opt/homebrew/bin/cloudflared',
      'tunnel',
      '--url',
      'http://127.0.0.1:8788',
      '--no-autoupdate',
    ],
    {},
    true,
  ],
  [
    'watchdog',
    ['/usr/local/bin/node', join(root, 'scripts/pages-watchdog-runtime.mjs'), '--check'],
    {},
    false,
  ],
];
const pathFor = (name) => join(directory, `com.pine.pages.${name}.plist`);
function launchctl(args, required = true) {
  try {
    return execFileSync('/bin/launchctl', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    });
  } catch (error) {
    if (required)
      throw new Error(
        `launchctl ${args[0]} failed: ${error.stderr?.toString().trim() || 'no details'}`,
      );
    return '';
  }
}
function own(name) {
  const path = pathFor(name);
  if (existsSync(path) && !readFileSync(path, 'utf8').includes(`<string>${xml(root)}</string>`))
    throw new Error(`${path} belongs to another checkout; refusing to overwrite it.`);
}
function plist(name, args, extraEnv, keepAlive) {
  const env = {
    PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    GH_PROMPT_DISABLED: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...extraEnv,
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.pine.pages.${name}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${xml(root)}</string>
<key>EnvironmentVariables</key><dict>${Object.entries(env)
    .map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`)
    .join('')}</dict>
<key>RunAtLoad</key><true/>
${keepAlive ? '<key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>' : '<key>StartInterval</key><integer>60</integer>'}
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${xml(join(root, '.data/logs', `pages-${name}.log`))}</string>
<key>StandardErrorPath</key><string>${xml(join(root, '.data/logs', `pages-${name}-error.log`))}</string>
</dict></plist>\n`;
}
const action = process.argv[2] || 'status';
if (action === 'install') {
  for (const [name, args] of entries) {
    own(name);
    if (!existsSync(args[0])) throw new Error(`Missing executable: ${args[0]}`);
  }
  if (!existsSync('/opt/homebrew/bin/gh') || !existsSync(join(root, 'server/index.mjs')))
    throw new Error(
      'This local checkout needs gh and the private Pine backend before installation.',
    );
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, '.data/logs'), { recursive: true, mode: 0o700 });
  for (const [name, args, env, keepAlive] of entries) {
    const path = pathFor(name);
    writeFileSync(path, plist(name, args, env, keepAlive), { mode: 0o600 });
    const target = `${domain}/com.pine.pages.${name}`;
    // Preserve healthy running services during installation. The permanent
    // LaunchAgents files take over automatically on subsequent logins.
    if (!launchctl(['print', target], false)) launchctl(['bootstrap', domain, path]);
    console.log(`Installed ${name}: ${path}`);
  }
} else if (action === 'status') {
  for (const [name] of entries) {
    const text = launchctl(['print', `${domain}/com.pine.pages.${name}`], false);
    const state = text.match(/state = ([^\n]+)/)?.[1];
    console.log(
      `${name}: ${
        !text
          ? 'not loaded'
          : name === 'watchdog' && state !== 'running'
            ? 'scheduled (checks every 60 seconds)'
            : state || 'loaded'
      }`,
    );
  }
  const state = join(root, '.data/pages-watchdog-state.json');
  if (existsSync(state)) console.log(readFileSync(state, 'utf8'));
} else if (action === 'uninstall') {
  for (const [name] of entries) own(name);
  for (const [name] of [...entries].reverse()) {
    launchctl(['bootout', `${domain}/com.pine.pages.${name}`], false);
    if (existsSync(pathFor(name))) unlinkSync(pathFor(name));
  }
  console.log('Removed Pine API, tunnel and watchdog LaunchAgents.');
} else throw new Error('Use install, status or uninstall.');
