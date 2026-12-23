// Edit-request watcher for plain SSH terminals (no remote wmux needed).
//
// The remote `~/.wmux-ssh-rc.sh` defines a `code <file>` shim that drops a
// JSON request into ~/.wmux-edit-req/. This module keeps ONE background ssh
// connection per target running a scan loop and forwards each request to the
// renderer, which opens the file in an editor tab (read/write back over the
// SSH fs channel). Connections restart with backoff when they drop.

import { spawn, type ChildProcess } from 'child_process';
import { BrowserWindow } from 'electron';
import { IPC } from '../../shared/constants';

interface Watcher {
  child: ChildProcess | null;
  key: string;
  target: string;
  port?: number;
  buffer: string;
  stopped: boolean;
  restarts: number;
  timer: NodeJS.Timeout | null;
  /** Panes holding this watcher; it dies with the last one. */
  refs: number;
}

const watchers = new Map<string, Watcher>();

function keyOf(target: string, port?: number): string {
  return `${port ?? 22}:${target}`;
}

// Scan loop: print each queued request, then remove it. Sleep 1 s between
// scans; one connection per target keeps this cheap.
const LOOP_SCRIPT = `
D=~/.wmux-edit-req
mkdir -p "$D"
while :; do
  for f in "$D"/*.json; do
    [ -f "$f" ] || continue
    printf 'WMUXREQ\\t'; cat "$f"; printf '\\n'; rm -f "$f"
  done
  sleep 1
done
`;

function sshArgs(target: string, port?: number): string[] {
  return [
    '-o', 'ConnectTimeout=15',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-o', 'BatchMode=yes',
    ...(port ? ['-p', String(port)] : []),
    '--', target, 'bash', '-s',
  ];
}

function emit(target: string, path: string, verb?: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    const wc = win.webContents;
    if (wc && !wc.isDestroyed()) {
      try { wc.send(IPC.SSH_EDIT_REQUEST, { target, path, verb: verb || 'code' }); } catch { /* window going away */ }
    }
  }
}

function handleLine(w: Watcher, line: string): void {
  if (!line.startsWith('WMUXREQ\t')) return;
  const payload = line.slice('WMUXREQ\t'.length).trim();
  if (!payload) return;
  try {
    const req = JSON.parse(payload) as { path?: unknown; verb?: unknown };
    if (typeof req.path === 'string' && req.path) {
      const verb = typeof req.verb === 'string' && req.verb ? req.verb : 'code';
      emit(w.target, req.path, verb);
    }
  } catch { /* torn write on the remote; the shim writes whole lines */ }
}

function startChild(w: Watcher): void {
  if (w.stopped) return;
  let child: ChildProcess;
  try {
    child = spawn('ssh', sshArgs(w.target, w.port), { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch {
    scheduleRestart(w);
    return;
  }
  w.child = child;
  child.stdin?.end(LOOP_SCRIPT);
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    w.buffer += chunk;
    let nl: number;
    while ((nl = w.buffer.indexOf('\n')) >= 0) {
      const line = w.buffer.slice(0, nl).replace(/\r$/, '');
      w.buffer = w.buffer.slice(nl + 1);
      handleLine(w, line);
    }
    if (w.buffer.length > 64 * 1024) w.buffer = w.buffer.slice(-8 * 1024);
  });
  const revive = (): void => {
    w.child = null;
    if (!w.stopped) scheduleRestart(w);
  };
  child.on('close', revive);
  child.on('error', revive);
}

function scheduleRestart(w: Watcher): void {
  if (w.stopped || w.timer) return;
  // Backoff 2 s .. 60 s; a watcher that survives a while resets the count.
  w.restarts = Math.min(w.restarts + 1, 6);
  const delay = Math.min(2000 * 2 ** (w.restarts - 1), 60000);
  w.timer = setTimeout(() => {
    w.timer = null;
    if (w.restarts >= 6) w.restarts = 3; // retry forever, but gently
    startChild(w);
  }, delay);
}

/** Start (or reuse) the watcher for one ssh target. Refcounted: several panes
 *  on the same target share one connection; the last stop tears it down. */
export function startEditWatcher(target: string, port?: number): void {
  const key = keyOf(target, port);
  const existing = watchers.get(key);
  if (existing && !existing.stopped) {
    existing.refs += 1;
    if (existing.child) return;
    startChild(existing); // a ref arrived while it was between restarts
    return;
  }
  const w: Watcher = {
    key, target, port, buffer: '', stopped: false, restarts: 0, timer: null, child: null, refs: 1,
  };
  watchers.set(key, w);
  startChild(w);
}

/** Drop one ref; the watcher dies with the last one. Safe when none exists. */
export function stopEditWatcher(target: string, port?: number): void {
  const key = keyOf(target, port);
  const w = watchers.get(key);
  if (!w) return;
  w.refs -= 1;
  if (w.refs > 0) return;
  watchers.delete(key);
  w.stopped = true;
  if (w.timer) { clearTimeout(w.timer); w.timer = null; }
  if (w.child) {
    try { w.child.kill(); } catch { /* already gone */ }
    w.child = null;
  }
}

/** Stop every watcher (app shutdown / handler teardown). */
export function stopAllEditWatchers(): void {
  for (const key of [...watchers.keys()]) {
    const w = watchers.get(key);
    if (w) stopEditWatcher(w.target, w.port);
  }
}