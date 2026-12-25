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

/**
 * The `user@host` an ssh launch line targets, or undefined for a bare
 * `ssh host` / an ssh-config alias line. Same narrow shape as
 * withReverseTunnel's: the target sits in front of the remote command.
 */
export function parseSshTarget(line: string | undefined): string | undefined {
  if (typeof line !== 'string') return undefined;
  const m = /(?:^|\s)([^\s@]+@[^\s]+)(\s+(?:env\s+[A-Za-z0-9_]+=[^\s]+\s+)?bash\s)/i.exec(line);
  return m ? m[1] : undefined;
}

/**
 * The reverse tunnel an ssh launch line carries back to the app:
 * `-o StreamLocalBindUnlink=yes -R <remote-socket>:127.0.0.1:<tcp-port>`
 * makes the far sshd bind a unix socket on the remote side that forwards to
 * this app's RPC TCP listener, so remote-side wmux clients (the CLI, an
 * opencode plugin) drive the window with zero remote service — the line the
 * app types IS the line that keeps the socket alive.
 *
 * The socket path is the one the remote CLI derives for itself
 * (constants.getPipeName(): `<remote-home>/.wmux<suffix>.sock`, the suffix
 * read from the REMOTE env), so it is computed from the target's user: root@
 * → /root, any other user → /home/<user>. Fail-open everywhere: a non-ssh
 * line, a missing or out-of-range port, a target without a user (ssh config
 * decides the home), a line whose options sit after the target, or a line
 * already carrying -R all leave the line untouched.
 */
export function withReverseTunnel(line: string | undefined, port: number | undefined): string | undefined {
  if (!line || !isSshLaunchCommand(line)) return line;
  if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port >= 65536) return line;
  if (/(?:^|\s)-R\s/.test(line)) return line;
  // The target sits in front of the remote command: `ssh <opts> <target> bash
  // --rcfile …`, or withSshInitialDir's env-wrapped shape. The narrow shape
  // mirrors parseSshPort's — a user line that puts options after the target
  // is left alone.
  const m = /(?:^|\s)([^\s@]+@[^\s]+)(\s+(?:env\s+[A-Za-z0-9_]+=[^\s]+\s+)?bash\s)/i.exec(line);
  if (!m) return line;
  const user = m[1].slice(0, m[1].lastIndexOf('@'));
  if (!/^[\w.-]+$/.test(user)) return line;
  const home = user === 'root' ? '/root' : `/home/${user}`;
  const args = `-o StreamLocalBindUnlink=yes -R ${home}/.wmux.sock:127.0.0.1:${port}`;
  return line.replace(
    /(^|[\\/\s"])(ssh(?:\.exe)?)(\s)/i,
    (_full: string, lead: string, cmd: string, trail: string) => `${lead}${cmd} ${args}${trail}`,
  );
}
