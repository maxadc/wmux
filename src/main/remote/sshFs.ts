import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

function execFileText(
  file: string,
  args: readonly string[],
  opts: { timeout?: number; windowsHide?: boolean; maxBuffer?: number; input?: string },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, {
      timeout: opts.timeout,
      windowsHide: opts.windowsHide,
      maxBuffer: opts.maxBuffer,
      encoding: 'utf8',
    }, (err, stdout) => {
      if (err) { reject(err); return; }
      resolve(String(stdout ?? ''));
    });
    if (opts.input != null && child.stdin) {
      child.stdin.end(opts.input);
    }
  });
}

// Emit OSC 7 with an EMPTY hostname (file:///path): wmux's local cwd parser
// only accepts reports whose host is this machine (or empty/localhost), and
// an ssh pane is by definition another machine. A BEL terminator matches the
// built-in shell hook.
//
// The trailing part defines one edit-request shim per configured verb (the
// default `code` plus whatever the workspace profile adds): running the verb
// queues {"verb","path"} for the local wmux, which opens the file with the
// verb's mapped action. A verb is only defined when the remote has no real
// command of that name, so an existing tool always wins.
const OSC7_RC_BASE = [
  '# wmux ssh file-tree follow (bash-only, no remote wmux needed)',
  '# Login-shell environment first (what a plain `ssh host` would load).',
  'if [ -r /etc/profile ]; then . /etc/profile; fi',
  '__wmux_profile_loaded=0',
  'if [ -r ~/.bash_profile ]; then . ~/.bash_profile; __wmux_profile_loaded=1',
  'elif [ -r ~/.bash_login ]; then . ~/.bash_login; __wmux_profile_loaded=1',
  'elif [ -r ~/.profile ]; then . ~/.profile; __wmux_profile_loaded=1',
  'fi',
  // .bashrc unconditionally: the launch line is `bash -i --rcfile <this>`,
  // i.e. the interactive non-login shape, whose own default rc IS .bashrc.
  // A login chain that skipped it (a .bash_profile that sources nothing) must
  // not lose the user's aliases/prompt. Double-sourcing is harmless in practice.
  'if [ -r ~/.bashrc ]; then . ~/.bashrc; fi',
  'unset __wmux_profile_loaded',
  '__wmux_osc7() { printf "\\033]7;file://%s\\007" "$PWD"; }',
  'export PROMPT_COMMAND="${PROMPT_COMMAND:+$PROMPT_COMMAND; }__wmux_osc7"',
  '# Optional initial directory (base64 in WMUX_DIR_B64, set by the ssh command).',
  'if [ -n "${WMUX_DIR_B64:-}" ]; then',
  '  __wmux_dir=$(printf %s "$WMUX_DIR_B64" | base64 -d 2>/dev/null)',
  '  [ -n "$__wmux_dir" ] && cd -- "$__wmux_dir" 2>/dev/null',
  '  unset WMUX_DIR_B64 __wmux_dir',
  'fi',
  '__wmux_osc7',
];

function shimFor(verb: string): string[] {
  return [
    `# Edit-request shim for \`${verb}\` (managed by wmux).`,
    // Unconditional: the user configured this verb, so it intercepts even
    // when a command of that name exists on the remote. The rcfile only
    // loads inside wmux SSH sessions, so nothing else is affected.
    `${verb}() {`,
    '  local f="${1:-$PWD}"',
    `  [ -f "$f" ] || { echo "${verb}: not a file: $f" >&2; return 1; }`,
    '  # Absolute path: the local side resolves it from the remote home.',
    '  f="$(realpath -- "$f" 2>/dev/null || readlink -f -- "$f" 2>/dev/null || echo "$f")"',
    '  mkdir -p ~/.wmux-edit-req',
    `  printf '{\\"verb\\":\\"${verb}\\",\\"path\\":\\"%s\\"}\\n' "$f" > ~/.wmux-edit-req/"$$-$(date +%s%N)".json 2>/dev/null`,
    '}',
  ];
}

/** Safe verb name: letters, digits, underscore, dash; at most 32 chars. */
export function sanitizeVerb(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return /^[A-Za-z0-9_-]{1,32}$/.test(t) ? t : null;
}

export function buildSshRc(verbs: readonly string[] = ['code']): string {
  const safe = verbs.map(sanitizeVerb).filter((v): v is string => !!v);
  const list = safe.length > 0 ? safe : ['code'];
  const lines = [...OSC7_RC_BASE];
  for (const verb of [...new Set(list)]) lines.push(...shimFor(verb));
  lines.push('');
  return lines.join('\n');
}

const OSC7_RC = buildSshRc(['code']);

import type { RemoteFsEntry, RemoteFsListing } from '../../shared/remoteHosts';

const LIST_SCRIPT = `
d=\${1-}
cd -- "$d" 2>/dev/null || { printf 'ERR\\tnot-found\\n'; exit 0; }
printf 'OK\\n'
for name in .* *; do
  [ "$name" = "." ] || [ "$name" = ".." ] && continue
  [ -e "$name" ] || [ -L "$name" ] || continue
  if [ -L "$name" ]; then k=l
  elif [ -d "$name" ]; then k=d
  else k=f
  fi
  printf '%s\\t%s\\n' "$k" "$name"
done
`;

function joinRemote(base: string, name: string): string {
  if (base === '/') return `/${name}`;
  const sep = base.endsWith('/') ? '' : '/';
  return `${base}${sep}${name}`;
}

function sanitizeTarget(target: string): string {
  const t = target.trim();
  // Conservative: user@host, host, or host:port form is handled separately by ssh args.
  if (!t || /[\s"'`;&|><$(){}\\]/.test(t)) throw new Error('invalid ssh target');
  return t;
}

function sshCommonArgs(opts?: { port?: number; timeoutMs?: number }): string[] {
  const timeoutMs = opts?.timeoutMs ?? 8000;
  const args = [
    '-o', `ConnectTimeout=${Math.max(2, Math.ceil(timeoutMs / 1000))}`,
    '-o', 'StrictHostKeyChecking=accept-new',
  ];
  if (opts?.port) args.push('-p', String(opts.port));
  return args;
}

/**
 * Args for the interactive pane ssh. Windows OpenSSH does not support
 * ControlMaster/ControlPath (fails with "getsockname failed: Not a socket"),
 * so every background call is an ordinary ssh connection.
 */
export function sshInteractiveArgs(target: string): string[] {
  const safeTarget = sanitizeTarget(target);
  return [...sshCommonArgs({ timeoutMs: 15000 }), '-tt', '--', safeTarget, 'bash', '--rcfile', '~/.wmux-ssh-rc.sh', '-i'];
}

/** Args for background ssh exec (never prompts). */
function sshBackgroundArgs(target: string, opts?: { port?: number; timeoutMs?: number }): string[] {
  const safeTarget = sanitizeTarget(target);
  return [...sshCommonArgs(opts), '-o', 'BatchMode=yes', '--', safeTarget];
}

/**
 * List a remote directory over SSH (no remote wmux). Bash-only remote.
 * Uses the local OpenSSH `ssh` binary.
 */
/**
 * Install a tiny bash rcfile on the remote that emits OSC 7 cwd updates.
 * No remote wmux dependency; just writes a file over ssh.
 */
export async function sshEnsureOsc7Rc(target: string, opts?: { port?: number; timeoutMs?: number; verbs?: readonly string[] }): Promise<void> {
  sanitizeTarget(target);
  const timeoutMs = opts?.timeoutMs ?? 8000;
  const args = [...sshBackgroundArgs(target, opts), 'bash', '-s'];
  let verbs = opts?.verbs;
  // The rcfile is per-remote but verbs are per-workspace: several workspaces
  // on one host would otherwise clobber each other's shims. Merge the verbs
  // already present with the requested ones (always, even without a request:
  // a prepare without verbs must not erase what another workspace installed).
  try {
    const prev = await execFileText('ssh', args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 64 * 1024,
      input: `grep -oE '^[[:space:]]*[A-Za-z0-9_-]+\\(\\) \\{' ~/.wmux-ssh-rc.sh 2>/dev/null | sed 's/() {//; s/^[[:space:]]*//'`,
    });
    const existing = prev.split('\n').map((s) => s.trim()).filter(Boolean)
      // Skip the rcfile's own helpers (`__wmux_osc7` and friends): the grep
      // sees them as verb-shaped functions, but they are not verbs — giving
      // one a shim would clobber the OSC 7 cwd reporter.
      .filter((s) => !s.startsWith('__'));
    verbs = [...new Set([...(verbs ?? ['code']), ...existing])];
  } catch { /* no previous rcfile: write the requested set as is */ }
  const rc = verbs && verbs.length > 0 ? buildSshRc(verbs) : OSC7_RC;
  await execFileText('ssh', args, {
    timeout: timeoutMs + 2000,
    windowsHide: true,
    maxBuffer: 256 * 1024,
    input: `cat > ~/.wmux-ssh-rc.sh << 'WMUXRC'\n${rc}\nWMUXRC\n`,
  });
}

function parentDir(dir: string): string | null {
  if (dir === '/' || !dir) return null;
  const i = dir.replace(/\/+$/, '').lastIndexOf('/');
  if (i < 0) return null;
  return i === 0 ? '/' : dir.slice(0, i);
}

export async function sshReadDir(target: string, dir: string, opts?: { port?: number; timeoutMs?: number }): Promise<RemoteFsListing> {
  sanitizeTarget(target);
  const timeoutMs = opts?.timeoutMs ?? 8000;
  const args = [...sshBackgroundArgs(target, opts), 'bash', '-s', '--', dir];

  const stdout = await execFileText('ssh', args, {
    timeout: timeoutMs + 2000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
    input: LIST_SCRIPT,
  });

  const lines = stdout.replace(/\r\n/g, '\n').split('\n');
  const head = lines.shift() ?? '';
  if (head.startsWith('ERR')) {
    const reason = head.split('\t')[1] || 'not-found';
    throw new Error(`ssh ls failed: ${reason}`);
  }
  if (head !== 'OK') throw new Error('ssh ls failed: unexpected response');

  const entries: RemoteFsEntry[] = [];
  for (const line of lines) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const kind = line.slice(0, tab);
    const name = line.slice(tab + 1);
    if (!name || name === '.' || name === '..') continue;
    const isDirectory = kind === 'd';
    const isSymlink = kind === 'l';
    entries.push({ name, path: joinRemote(dir, name), isDirectory, isSymlink });
  }
  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { path: dir, parent: parentDir(dir), entries, truncated: false };
}

/** base64-encode to keep any byte (incl. quotes, newlines) out of the shell. */
function b64(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64');
}

/**
 * Read one remote file over SSH as text. The file is base64-decoded from a
 * literal in the remote script, so paths with quotes/spaces survive; the
 * content comes back as base64 stdout (ascii-safe through execFile).
 * Throws on missing file / oversize / ssh failure.
 */
export async function sshReadFile(target: string, file: string, opts?: { port?: number; timeoutMs?: number; maxBytes?: number }): Promise<string> {
  sanitizeTarget(target);
  sanitizeTarget(file); // same conservative charset check as targets
  const timeoutMs = opts?.timeoutMs ?? 15000;
  const maxBytes = opts?.maxBytes ?? 2 * 1024 * 1024;
  const args = [...sshBackgroundArgs(target, opts), 'bash', '-s'];
  const script = [
    `P=$(printf %s '${b64(file)}' | base64 -d)`,
    '[ -f "$P" ] || { printf \'ERR\\tnot-found\\n\'; exit 0; }',
    `SZ=$(stat -c %s "$P" 2>/dev/null || wc -c < "$P")`,
    `[ "$SZ" -le ${maxBytes} ] || { printf 'ERR\\ttoo-large\\n'; exit 0; }`,
    `printf 'OK\\n'; base64 "$P" | tr -d '\\n'`,
  ].join('\n');
  const stdout = await execFileText('ssh', args, {
    timeout: timeoutMs + 2000,
    windowsHide: true,
    maxBuffer: Math.ceil(maxBytes * 1.4) + 64 * 1024,
    input: script,
  });
  const nl = stdout.indexOf('\n');
  const head = nl < 0 ? stdout : stdout.slice(0, nl);
  if (head.startsWith('ERR')) throw new Error(`ssh read failed: ${head.split('\t')[1] || 'error'}`);
  if (head !== 'OK') throw new Error('ssh read failed: unexpected response');
  const body = stdout.slice(nl + 1).replace(/\s+/g, '');
  if (!body) throw new Error('ssh read failed: empty payload');
  return Buffer.from(body, 'base64').toString('utf8');
}

/**
 * Write text content to a remote file over SSH (creates/overwrites, no backup).
 * Both path and content travel base64-encoded inside the script, so nothing
 * needs shell quoting.
 */
export async function sshWriteFile(target: string, file: string, content: string, opts?: { port?: number; timeoutMs?: number }): Promise<void> {
  sanitizeTarget(target);
  sanitizeTarget(file);
  const timeoutMs = opts?.timeoutMs ?? 15000;
  const args = [...sshBackgroundArgs(target, opts), 'bash', '-s'];
  const script = [
    `P=$(printf %s '${b64(file)}' | base64 -d)`,
    `printf %s '${b64(content)}' | base64 -d > "$P"`,
  ].join('\n');
  await execFileText('ssh', args, {
    timeout: timeoutMs + 2000,
    windowsHide: true,
    maxBuffer: 64 * 1024,
    input: script,
  });
}

/**
 * Write binary content to a remote file over SSH (creates/overwrites). Same
 * base64-in-script transport as sshWriteFile, so images travel byte-exact.
 * The content is base64'd here (callers pass a Buffer); a mkdir -p of the
 * file's directory keeps a fresh /tmp/wmux-shots/ working.
 */
export async function sshWriteFileBytes(target: string, file: string, content: Buffer, opts?: { port?: number; timeoutMs?: number; maxBytes?: number }): Promise<void> {
  sanitizeTarget(target);
  sanitizeTarget(file);
  const timeoutMs = opts?.timeoutMs ?? 15000;
  const maxBytes = opts?.maxBytes ?? 20 * 1024 * 1024;
  if (content.length > maxBytes) throw new Error(`ssh upload too large: ${content.length} bytes`);
  const args = [...sshBackgroundArgs(target, opts), 'bash', '-s'];
  const script = [
    `P=$(printf %s '${b64(file)}' | base64 -d)`,
    `mkdir -p "$(dirname "$P")"`,
    // base64 text is pure ASCII — safe as a literal, no outer encoding needed.
    `printf %s '${content.toString('base64')}' | base64 -d > "$P"`,
  ].join('\n');
  await execFileText('ssh', args, {
    timeout: timeoutMs + 2000,
    windowsHide: true,
    maxBuffer: 64 * 1024,
    input: script,
  });
}
