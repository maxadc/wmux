/**
 * Fork: plain-SSH terminal launch helpers (no remote wmux).
 *
 * The launch line runs a local ssh client that starts a remote bash with the
 * wmux OSC 7 rcfile. An optional initial remote directory is passed as
 * base64 in an environment variable (`WMUX_DIR_B64`) instead of shell quoting:
 * base64 uses only [A-Za-z0-9+/=], so the line is safe typed into cmd.exe and
 * PowerShell without any quoting or %VAR% expansion hazards. The remote rc
 * decodes it and cd's before the first prompt.
 */

export const SSH_INITIAL_DIR_MAX = 1024;

/** Normalize an initial remote directory: trimmed, length-capped, no control chars. */
export function normalizeSshInitialDir(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > SSH_INITIAL_DIR_MAX) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

function base64Utf8(value: string): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(value, 'utf8').toString('base64');
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function sshRcPath(): string {
  return '~/.wmux-ssh-rc.sh';
}

/**
 * The shell line typed into the local terminal (and replayed after a daemon
 * restart recovery) to open an interactive ssh session.
 */
export function buildSshLaunchCommand(target: string, initialDir?: string, port?: number): string {
  const dir = normalizeSshInitialDir(initialDir);
  const portArgs = typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? ` -p ${port}` : '';
  if (!dir) return `ssh${portArgs} -tt ${target} bash --rcfile ${sshRcPath()} -i`;
  return `ssh${portArgs} -tt ${target} env WMUX_DIR_B64=${base64Utf8(dir)} bash --rcfile ${sshRcPath()} -i`;
}

/** Extract `-p <port>` from a user-written ssh command line. */
export function parseSshPort(command: string | undefined): number | undefined {
  if (typeof command !== 'string') return undefined;
  const m = /(?:^|\s)-p\s*(\d{1,5})(?=\s|$)/.exec(command);
  if (!m) return undefined;
  const port = Number(m[1]);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

export function normalizeSshPort(input: unknown): number | undefined {
  const port = typeof input === 'string' && input.trim() !== '' ? Number(input.trim()) : input;
  return typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

/**
 * Add an initial directory to an EXISTING ssh launch line while preserving
 * every ssh option the user wrote (-p port, -i key, -o ...). The directory is
 * injected as `env WMUX_DIR_B64=<base64>` right before the remote bash
 * command; the remote rc decodes and cd's. A line already carrying the env var
 * gets its value replaced. Unknown remote commands are left untouched.
 */
export function withSshInitialDir(command: string, initialDir?: string): string {
  const dir = normalizeSshInitialDir(initialDir);
  if (!dir) return command;
  const b64 = base64Utf8(dir);
  if (/WMUX_DIR_B64=[A-Za-z0-9+/=]+/.test(command)) {
    return command.replace(/WMUX_DIR_B64=[A-Za-z0-9+/=]+/, `WMUX_DIR_B64=${b64}`);
  }
  const remote = new RegExp(`(?:^|\\s)(bash\\s+--rcfile\\s+${sshRcPath().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+-i)(?:\\s|$)`);
  if (remote.test(command)) {
    return command.replace(remote, (match, bashPart: string) => {
      const lead = match.startsWith(' ') ? ' ' : '';
      const trail = match.endsWith(' ') ? ' ' : '';
      return `${lead}env WMUX_DIR_B64=${b64} ${bashPart}${trail}`;
    });
  }
  return command;
}

/** True when a launch line starts an ssh client (used to record replay on recovery). */
export function isSshLaunchCommand(line: string | undefined): boolean {
  if (typeof line !== 'string') return false;
  return /(^|[\\/\s"])ssh(\.exe)?(\s|$)/i.test(line);
}
