// code-server for plain SSH targets: run the web VS Code on the remote,
// tunnel its loopback port to this machine over one ssh -L connection, and
// hand the URL to the renderer (it opens a browser tab). Refcounted per
// target like the edit watcher; the tunnel dies with the last stop.

import { spawn, execFile, type ChildProcess } from 'child_process';
import * as net from 'net';

interface Tunnel {
  target: string;
  port?: number;
  child: ChildProcess | null;
  localPort: number;
  refs: number;
}

const tunnels = new Map<string, Tunnel>();

function keyOf(target: string, port?: number): string {
  return `${port ?? 22}:${target}`;
}

function sshBase(target: string, port?: number, extra: string[] = []): string[] {
  return [
    '-o', 'ConnectTimeout=15',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-o', 'BatchMode=yes',
    ...(port ? ['-p', String(port)] : []),
    ...extra,
    '--', target,
  ];
}

function execRemote(target: string, port: number | undefined, script: string, timeoutMs = 20000): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile('ssh', [...sshBase(target, port), 'bash', '-s'], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 256 * 1024,
      encoding: 'utf8',
    }, (err, stdout) => {
      const code = err ? ((err as NodeJS.ErrnoException & { code?: number }).code ?? 1) : 0;
      resolve({ code: typeof code === 'number' ? code : 1, stdout: String(stdout ?? '') });
    }).stdin?.end(script);
  });
}

function freeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const p = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(p));
    });
  });
}

function portOf(bindAddr: string): number | null {
  const m = bindAddr.match(/:(\d+)\s*$/);
  return m ? Number(m[1]) : null;
}

function passwordOf(cfg: string): string | null {
  const m = cfg.match(/^\s*password:\s*(.+)$/m);
  return m ? m[1].trim().replace(/^['"]|['"]$/g, '') : null;
}

// A running check that works regardless of the process name (the launcher is
// a node binary, so pgrep -x misses it): ask the bind address itself.
async function probeRunning(target: string, sshPort: number | undefined, port: number): Promise<boolean> {
  const r = await execRemote(target, sshPort,
    `curl -fsS -m 4 -o /dev/null "http://127.0.0.1:${port}/" && echo WMUX_UP`);
  return r.stdout.includes('WMUX_UP');
}

/**
 * Ensure code-server runs on the remote, tunnel it locally, and return the
 * browser URL (plus the login password when auth is on). `install` allows
 * running the official install script when the binary is missing.
 */
export async function startCodeServer(target: string, sshPort?: number, opts?: { install?: boolean }): Promise<
  { ok: true; url: string; password?: string } | { ok: false; error: string }
> {
  const key = keyOf(target, sshPort);
  const have = await execRemote(target, sshPort, 'command -v code-server');
  let installed = have.code === 0;
  if (!installed && opts?.install) {
    const inst = await execRemote(target, sshPort,
      'curl -fsSL https://code-server.dev/install.sh | sh', 280000);
    installed = inst.code === 0;
    if (!installed) return { ok: false, error: 'install failed (see remote log)' };
  }
  if (!installed) return { ok: false, error: 'code-server not installed' };

  // Read the existing config, else start with defaults and read what it wrote.
  let cfg = (await execRemote(target, sshPort, 'cat ~/.config/code-server/config.yaml 2>/dev/null')).stdout;
  let bindAddr0 = cfg.match(/^\s*bind-addr:\s*(.+)$/m)?.[1]?.trim() || '127.0.0.1:8080';
  let running = await probeRunning(target, sshPort, portOf(bindAddr0) ?? 8080);
  if (!running) {
    const bind = bindAddr0;
    const args = bind ? `--bind-addr '${bind.replace(/'/g, '')}'` : '';
    await execRemote(target, sshPort,
      `setsid nohup code-server ${args} </dev/null >/dev/null 2>&1 & sleep 3; true`,
      30000);
    running = await probeRunning(target, sshPort, portOf(bind) ?? 8080);
    if (!running) return { ok: false, error: 'code-server did not start' };
    cfg = (await execRemote(target, sshPort, 'cat ~/.config/code-server/config.yaml 2>/dev/null')).stdout;
  }
  const bindAddr = cfg.match(/^\s*bind-addr:\s*(.+)$/m)?.[1]?.trim() || '127.0.0.1:8080';
  const remotePort = portOf(bindAddr) ?? 8080;
  const password = passwordOf(cfg) ?? undefined;

  // One tunnel per target: reuse the live one, else open a fresh ssh -L.
  const existing = tunnels.get(key);
  if (existing) {
    existing.refs += 1;
    if (existing.child) return { ok: true, url: `http://127.0.0.1:${existing.localPort}`, password };
  }
  let localPort: number;
  try {
    localPort = await freeLocalPort();
  } catch {
    return { ok: false, error: 'no free local port' };
  }
  const child = spawn('ssh', sshBase(target, sshPort, [
    '-N',
    '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
  ]), { windowsHide: true, stdio: 'ignore' });
  child.on('error', () => { tunnels.delete(key); });
  child.unref();
  tunnels.set(key, { target, port: sshPort, child, localPort, refs: existing ? existing.refs + 1 : 1 });

  // Wait until the tunnel accepts a connection (the remote service answers).
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const up = await new Promise<boolean>((resolve) => {
      const sock = net.connect(localPort, '127.0.0.1');
      const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
      sock.once('connect', () => done(true));
      sock.once('error', () => done(false));
    });
    if (up) return { ok: true, url: `http://127.0.0.1:${localPort}`, password };
    await new Promise((r) => setTimeout(r, 400));
  }
  return { ok: false, error: 'tunnel did not come up' };
}

/** Drop one ref; the tunnel dies with the last one (remote service stays up). */
export function stopCodeServer(target: string, sshPort?: number): void {
  const key = keyOf(target, sshPort);
  const t = tunnels.get(key);
  if (!t) return;
  t.refs -= 1;
  if (t.refs > 0) return;
  tunnels.delete(key);
  if (t.child) {
    try { t.child.kill(); } catch { /* already gone */ }
    t.child = null;
  }
}

export function stopAllCodeServers(): void {
  for (const key of [...tunnels.keys()]) {
    const t = tunnels.get(key);
    if (t) stopCodeServer(t.target, t.port);
  }
}