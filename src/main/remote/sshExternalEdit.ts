// External-editor editing for plain SSH terminals (the VS Code Remote feel).
//
// When a remote `code <file>` request arrives and the workspace opted into
// external editing, this fetches the file over ssh into a temp copy, opens it
// with the system's default editor, and watches the copy: every change is
// written back over ssh (last writer wins). The remote file is the source of
// truth for a fresh `code` on the same path — an untouched copy reopens as
// is; a changed remote is not clobbered by a stale local copy.

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { sshReadFile, sshWriteFile } from './sshFs';

interface ExternalEdit {
  key: string;
  target: string;
  file: string;
  port?: number;
  tmp: string;
  /** Content last known on both sides, to skip echo writes. */
  lastSaved: string;
  timer: NodeJS.Timeout | null;
  watching: boolean;
}

const edits = new Map<string, ExternalEdit>();
const tmpDir = path.join(os.tmpdir(), 'wmux-ssh-edit');

function keyOf(target: string, file: string, port?: number): string {
  return `${port ?? 22}:${target}:${file}`;
}

function sanitizeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'file';
}

function stopWatching(e: ExternalEdit): void {
  e.watching = false;
  if (e.timer) { clearInterval(e.timer); e.timer = null; }
}

/**
 * Open a remote file in an external editor via a synced temp copy.
 * `launcher` picks how the copy is opened: 'system' hands it to the OS
 * association (`start`), 'vscode' to the local VS Code CLI (`code <tmp>`,
 * falling back to the OS association when that CLI is missing),
 * 'chooser' to the system's Open-with picker (the same dialog as
 * right-click → Open with), or `exec:<path>` to that exact local program
 * (same fallback on failure).
 * Re-calling for the same remote path re-opens the existing copy (the editor
 * usually just focuses its window) instead of clobbering unsaved edits.
 */
export async function openExternalEdit(target: string, file: string, port?: number, launcher: string = 'system'): Promise<{ ok: boolean; error?: string }> {
  const key = keyOf(target, file, port);
  const existing = edits.get(key);
  if (existing && fs.existsSync(existing.tmp)) {
    // Reopen: hand the temp file to the system again.
    launch(existing.tmp, launcher);
    return { ok: true };
  }
  let content: string;
  try {
    content = await sshReadFile(target, file, port ? { port } : undefined);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'ssh read failed' };
  }
  fs.mkdirSync(tmpDir, { recursive: true });
  const base = sanitizeName(path.basename(file));
  const tmp = path.join(tmpDir, `${Date.now().toString(36)}-${base}`);
  try {
    fs.writeFileSync(tmp, content, 'utf8');
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'temp write failed' };
  }
  const e: ExternalEdit = {
    key, target, file, port, tmp, lastSaved: content, timer: null, watching: false,
  };
  edits.set(key, e);
  startWatching(e);
  launch(tmp, launcher);
  return { ok: true };
}

function launch(tmp: string, launcher: string = 'system'): void {
  if (launcher === 'chooser') {
    // The system's Open-with picker: same dialog as right-click → Open with.
    try {
      const child = spawn('rundll32', ['shell32.dll,OpenAs_RunDLL', tmp], { windowsHide: true, detached: true, stdio: 'ignore' });
      child.on('error', () => launchSystem(tmp));
      child.unref();
      return;
    } catch {
      launchSystem(tmp);
      return;
    }
  }
  if (launcher === 'vscode' || launcher.startsWith('exec:')) {
    // A named program: VS Code CLI for 'vscode', the exact path for 'exec:'.
    // A failed spawn falls through to the OS association.
    const exe = launcher === 'vscode' ? 'code' : launcher.slice('exec:'.length).trim();
    if (exe) {
      try {
        const child = spawn(exe, [tmp], { windowsHide: true, detached: true, stdio: 'ignore' });
        child.on('error', () => launchSystem(tmp));
        child.unref();
        return;
      } catch {
        launchSystem(tmp);
        return;
      }
    }
  }
  launchSystem(tmp);
}

function launchSystem(tmp: string): void {
  try {
    // `start` opens the file with whatever the system associates with it.
    spawn('cmd', ['/c', 'start', '', tmp], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  } catch { /* the app stays alive; the copy exists */ }
}

function startWatching(e: ExternalEdit): void {
  if (e.watching) return;
  e.watching = true;
  let lastMtimeMs = 0;
  // Polling mtime: fs.watch on a file an editor may replace (rename+create)
  // loses the handle; a 700 ms stat is cheap and survives both save styles.
  e.timer = setInterval(() => {
    let st: fs.Stats;
    try {
      st = fs.statSync(e.tmp);
    } catch {
      // The copy is gone (editor closed it, user deleted): stop, keep the map
      // entry so a later `code` re-fetches.
      stopWatching(e);
      return;
    }
    if (st.mtimeMs === lastMtimeMs || st.size > 8 * 1024 * 1024) return;
    lastMtimeMs = st.mtimeMs;
    let next: string;
    try {
      next = fs.readFileSync(e.tmp, 'utf8');
    } catch {
      return;
    }
    if (next === e.lastSaved) return;
    e.lastSaved = next;
    sshWriteFile(e.target, e.file, next, e.port ? { port: e.port } : undefined).catch(() => {
      // Write back failed: keep watching; the next save pushes again.
      e.lastSaved = '';
    });
  }, 700);
}

/** Drop all sync state (app shutdown / handler teardown). */
export function stopAllExternalEdits(): void {
  for (const e of edits.values()) stopWatching(e);
  edits.clear();
}