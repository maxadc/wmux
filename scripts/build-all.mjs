#!/usr/bin/env node
// One-click build for the current system: every artifact wmux ships, in one
// command. `npm start` and `npm run make` each cover a slice of the build;
// this runs the whole slice set for the host platform and reports one summary.
//
//   npm run build:all [options]
//   node scripts/build-all.mjs [options]
//
// Steps (the artifact ones run in parallel — they are independent):
//
//   install       npm ci when node_modules is missing, plus the Electron binary
//                 (always with --install)
//   native        the Rust terminal core, core/wmux-term (scripts/build-native-terminal.mjs;
//                 its own stamps skip it when nothing changed)
//   hooks         the native hook bridge, core/wmux-native (scripts/build-native-hooks.mjs)
//   daemon        dist/daemon-bundle + dist/daemon-web (npm run build:daemon)
//   mcp           dist/mcp + dist/mcp-bundle (npm run build:mcp)
//   cli           dist/cli-bundle (npm run build:cli)
//   computer-use  the host's computer-use helper: .NET on Windows, Swift on
//                 macOS; nothing to build on Linux
//   typecheck     npm run typecheck:quiet (only with --typecheck)
//   make          the installer, out/ (npm run make; only with --make)
//   package       the app directory, out/ (npm run package; only with --package)
//
// make/package run last, after the artifact steps, so the stage they package is
// complete.
//
// Options:
//   --only <steps>    build exactly these steps (comma-separated)
//   --skip <steps>    build everything except these
//   --force            rebuild the terminal core even when its stamps are fresh
//   --profile <p>     terminal-core profile: `release` (default) or `dev-fast`
//   --install          run npm ci even when node_modules exists
//   --typecheck        also type-check the repo
//   --make             also build the installer into out/
//   --package          also package the app directory into out/
//   -h, --help         this help
//
// A step whose toolchain is missing (rustc for native/hooks, the .NET SDK for
// computer-use on Windows, Xcode's swift for it on macOS) is reported as
// skipped with the reason instead of failing the run: one missing tool never
// hides the state of the others. Exit code 1 only when a step that ran failed.

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const argv = process.argv.slice(2);

// ── Arguments ───────────────────────────────────────────────────────────────

const HELP = `build-all — every artifact wmux ships, for this system, in one command.

Usage: npm run build:all [options]

Steps: install, native, hooks, daemon, mcp, cli, computer-use,
       typecheck (--typecheck), make (--make), package (--package).
The default selection is install, native, hooks, daemon, mcp, cli, computer-use.

Options:
  --only <steps>    build exactly these steps (comma-separated)
  --skip <steps>    build everything except these
  --force            rebuild the terminal core even when its stamps are fresh
  --profile <p>     terminal-core profile: release (default) or dev-fast
  --install          run npm ci even when node_modules exists
  --typecheck        also type-check the repo
  --make             also build the installer into out/
  --package          also package the app directory into out/
  -h, --help         show this help

A step whose toolchain is missing is reported as skipped, not failed.`;

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(HELP);
  process.exit(0);
}

const hasFlag = (name) => argv.includes(name);

const flagValue = (name) => {
  const at = argv.indexOf(name);
  return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : null;
};

const stepList = (name) => {
  const value = flagValue(name);
  if (value === null) return null;
  const names = value.split(',').map((s) => s.trim()).filter(Boolean);
  if (!names.length) {
    console.error(`build-all: ${name} names no steps`);
    process.exit(2);
  }
  return names;
};

const DEFAULT_STEPS = ['install', 'native', 'hooks', 'daemon', 'mcp', 'cli', 'computer-use'];
const OPT_IN_STEPS = ['typecheck', 'make', 'package'];
const ALL_STEPS = [...DEFAULT_STEPS, ...OPT_IN_STEPS];

const force = hasFlag('--force');
const wantInstall = hasFlag('--install');

const profile = flagValue('--profile') ?? 'release';
if (!['release', 'dev-fast'].includes(profile)) {
  console.error(`build-all: unknown terminal-core profile "${profile}" (have: release, dev-fast)`);
  process.exit(2);
}

let selected = DEFAULT_STEPS.slice();
if (hasFlag('--typecheck')) selected.push('typecheck');
if (hasFlag('--make')) selected.push('make');
if (hasFlag('--package')) selected.push('package');

const only = stepList('--only');
const skip = stepList('--skip');
for (const name of [...(only ?? []), ...(skip ?? [])]) {
  if (!ALL_STEPS.includes(name)) {
    console.error(`build-all: unknown step "${name}" (have: ${ALL_STEPS.join(', ')})`);
    process.exit(2);
  }
}
if (only) selected = only.slice();
if (skip) selected = selected.filter((name) => !skip.includes(name));

if (!selected.length) {
  console.error('build-all: nothing selected');
  process.exit(2);
}

// ── Toolchain checks ────────────────────────────────────────────────────────

/** The .NET SDK version global.json pins, when the repo has one. */
function pinnedDotnetSdk() {
  try {
    return JSON.parse(readFileSync(join(root, 'global.json'), 'utf8')).sdk?.version ?? null;
  } catch {
    return null;
  }
}

const TOOL_COMMANDS = { rust: 'rustc', dotnet: 'dotnet', swift: 'swift' };
const toolStatus = new Map();

/** null when the toolchain is usable, a short reason when it is not. */
function tool(name) {
  if (!toolStatus.has(name)) {
    let reason = null;
    try {
      execFileSync(TOOL_COMMANDS[name], ['--version'], { cwd: root, stdio: 'pipe', encoding: 'utf8' });
    } catch (error) {
      reason = error.code === 'ENOENT' ? 'not found' : 'not usable';
    }
    toolStatus.set(name, reason);
  }
  return toolStatus.get(name);
}

const TOOL_HINTS = {
  rust: (why) => `rustc ${why} — install the Rust toolchain (rustup, https://rustup.rs)`,
  dotnet: (why) => {
    const pinned = pinnedDotnetSdk();
    const pin = pinned ? ` (global.json pins ${pinned})` : '';
    return why === 'not found'
      ? `dotnet not found — install the .NET SDK${pin}`
      : `the .NET SDK is not usable${pin} — run \`dotnet --version\` in the repo root to see why`;
  },
  swift: (why) => `swift ${why} — install the Xcode command line tools`,
};

/** The toolchains a step needs on this platform. */
function needsOf(name) {
  switch (name) {
    case 'native':
    case 'hooks':
      return ['rust'];
    case 'computer-use':
      return process.platform === 'win32' ? ['dotnet'] : process.platform === 'darwin' ? ['swift'] : [];
    default:
      return [];
  }
}

// ── Step runners ────────────────────────────────────────────────────────────

/** Run a child process, prefixing every output line with its step name. */
function run(label, command, args) {
  const options = { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] };
  // Node >= 20 refuses to spawn a .cmd without a shell (EINVAL), and npm is a
  // .cmd on Windows. Spawn that one through cmd.exe with a pre-joined command
  // line — shell:true plus an args array also trips DEP0190, and no argument
  // this script passes needs cmd.exe quoting. Everything else spawns directly.
  const child = process.platform === 'win32' && command.endsWith('.cmd')
    ? spawn([command, ...args].join(' '), { ...options, shell: true })
    : spawn(command, args, options);
  return new Promise((resolve, reject) => {
    const pipe = (stream, sink) => {
      let rest = '';
      stream.on('data', (chunk) => {
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) if (line) sink.write(`[${label}] ${line}\n`);
      });
      stream.on('end', () => { if (rest) sink.write(`[${label}] ${rest}\n`); });
    };
    pipe(child.stdout, process.stdout);
    pipe(child.stderr, process.stderr);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`exited with code ${code}`))));
  });
}

const npmRun = (label, script, extra = []) => run(label, npm, ['run', script, ...extra]);

const steps = {
  install: async () => {
    if (!existsSync(join(root, 'node_modules')) || wantInstall) {
      await run('install', npm, ['ci']);
    }
    // Electron's own installer: a no-op when the binary is already there, and
    // the one thing `npm ci` may leave out (a cached or pruned tree).
    const electronInstall = join(root, 'node_modules', 'electron', 'install.js');
    if (existsSync(electronInstall)) await run('install', process.execPath, [electronInstall]);
  },

  native: () => run('native', process.execPath, [
    'scripts/build-native-terminal.mjs', '--profile', profile, ...(force ? ['--force'] : []),
  ]),

  hooks: () => run('hooks', process.execPath, ['scripts/build-native-hooks.mjs']),

  daemon: () => npmRun('daemon', 'build:daemon'),

  mcp: () => npmRun('mcp', 'build:mcp'),

  cli: () => npmRun('cli', 'build:cli'),

  'computer-use': async () => {
    if (process.platform === 'win32') return npmRun('computer-use', 'build:computer-use-windows');
    if (process.platform === 'darwin') return npmRun('computer-use', 'build:computer-use-macos');
    return 'no computer-use helper on Linux';
  },

  typecheck: () => npmRun('typecheck', 'typecheck:quiet'),

  make: () => npmRun('make', 'make'),

  package: () => npmRun('package', 'package'),
};

// ── Run ─────────────────────────────────────────────────────────────────────

const started = Date.now();
/** name → { status: 'ok' | 'skipped', detail, ms } */
const results = new Map();

const record = (name, ms, status, detail) => results.set(name, { ms, status, detail });

/** One step: skip it with the reason when a toolchain it needs is missing. */
async function runStep(name) {
  const missing = needsOf(name).filter((toolName) => tool(toolName) !== null);
  if (missing.length) return { status: 'skipped', detail: missing.map((t) => TOOL_HINTS[t](tool(t))).join('; ') };
  const detail = await steps[name]();
  return { status: 'ok', detail };
}

// install goes first and alone: every other step reads node_modules.
if (selected.includes('install')) {
  const t0 = Date.now();
  try {
    const detail = await runStep('install');
    record('install', Date.now() - t0, detail.status, detail.detail);
  } catch (error) {
    record('install', Date.now() - t0, 'failed', error?.message ?? String(error));
  }
  selected = selected.filter((name) => name !== 'install');
}

// The artifact steps are independent: run them at once, like dev-build does.
const parallel = selected.filter((name) => name !== 'make' && name !== 'package');
await Promise.allSettled(parallel.map(async (name) => {
  const t0 = Date.now();
  try {
    const outcome = await runStep(name);
    record(name, Date.now() - t0, outcome.status, outcome.detail);
  } catch (error) {
    record(name, Date.now() - t0, 'failed', error?.message ?? String(error));
  }
}));

// make/package last: they package whatever the steps above produced.
for (const name of selected.filter((n) => n === 'make' || n === 'package')) {
  const t0 = Date.now();
  try {
    const outcome = await runStep(name);
    record(name, Date.now() - t0, outcome.status, outcome.detail);
  } catch (error) {
    record(name, Date.now() - t0, 'failed', error?.message ?? String(error));
  }
}

// ── Summary ─────────────────────────────────────────────────────────────────

let failed = false;
console.log('\nbuild-all:');
for (const name of ALL_STEPS.filter((n) => results.has(n))) {
  const { status, detail, ms } = results.get(name);
  if (status === 'failed') failed = true;
  // Both tags are seven characters, like dev-build's summary: the name column lines up.
  const tag = status === 'failed' ? 'FAILED ' : status.padEnd(7);
  const time = status === 'skipped' ? '     -' : `${(ms / 1000).toFixed(1).padStart(5)}s`;
  console.log(`  ${tag} ${name.padEnd(13)} ${time}${detail ? `  ${detail}` : ''}`);
}
console.log(`  total  ${((Date.now() - started) / 1000).toFixed(1)}s`);
process.exit(failed ? 1 : 0);