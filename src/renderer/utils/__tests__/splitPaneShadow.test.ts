import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createLeafPane, createRemoteSurface, createWorkspace, type Workspace } from '../../../shared/types';
import type { PcRailHostFeed } from '../../../shared/pcRail';
import type { ToastLevel } from '../../stores/slices/toastSlice';
import { splitPaneShadowAware } from '../splitPaneShadow';

// Split-on-shadow: a shadow workspace's split mints a session on the host and
// fills the new pane with it — the plain split would leave an empty leaf that
// reconcile folds away (a no-op the user never sees). The helper is the only
// glue between the split entry points (Ctrl+D, the prefix actions, the pane
// header's buttons) and the host's /api/sessions.

const HOST = 'h1';
const ROW = 'wsrow1';
const SHADOW_ID = `shadow:${HOST}:${ROW}`;
const MINTED = 'sess-new';

interface BridgeStub {
  workspaceCreate: ReturnType<typeof vi.fn>;
  sessionClose: ReturnType<typeof vi.fn>;
  refresh: ReturnType<typeof vi.fn>;
}

let bridge: BridgeStub;

function setWindow(withElectronApi: boolean): void {
  (globalThis as unknown as { window: unknown }).window = withElectronApi
    ? { electronAPI: { remote: bridge, pcRail: bridge } }
    : {};
}

/** The shadow's own row, as the host's feed would carry it: one live session. */
const FEEDS: Record<string, PcRailHostFeed> = {
  [HOST]: {
    workspaces: [{ id: ROW, name: 'Remote', panes: [{ sessionId: 'sess-src', cwd: '/work' }] }],
    fetchedAt: 0,
    failedTicks: 0,
  },
};

// No return annotation on purpose: the inferred object type keeps each mock's
// Mock<T> shape (so `.mock.calls` is typed at the use sites), and it is still
// structurally a SplitPaneShadowStoreApi when the tests pass `() => state`
// to the helper. Each implementation carries the store field's exact
// signature so the inference lands on the right T.
function fakeStore(opts: {
  workspaces: Workspace[];
  activeWorkspaceId?: string;
  splitPaneResult?: string | false;
  splitInheritsCwd?: boolean;
} = { workspaces: [] }) {
  return {
    activeWorkspaceId: opts.activeWorkspaceId ?? opts.workspaces[0]?.id ?? '',
    workspaces: opts.workspaces,
    pcRailFeeds: FEEDS,
    pcRailHosts: [{ id: HOST, label: 'Office PC' }],
    splitInheritsCwd: opts.splitInheritsCwd ?? true,
    splitPane: vi.fn(
      (_paneId: string, _direction: 'horizontal' | 'vertical', _workspaceId?: string) =>
        opts.splitPaneResult ?? 'pane-new',
    ),
    addRemoteSurface: vi.fn((
      _paneId: string,
      _hostId: string,
      _sessionId: string,
      _shell?: string,
      _cwd?: string,
      _workspaceId?: string,
      _owned?: boolean,
      _remoteWorkspaceId?: string,
    ) => undefined),
    clearSplitCwdSeed: vi.fn((_paneId: string) => undefined),
    pushToast: vi.fn((_toast: { message: string; level: ToastLevel }) => undefined),
    setRemoteHostAuthRejected: vi.fn((_hostId: string, _rejected: boolean) => undefined),
  };
}

/** A shadow workspace whose active surface is the row's session. */
function shadowWorkspace(): Workspace {
  const leaf = createLeafPane(createRemoteSurface(HOST, 'sess-src', 'bash', '/work', false, ROW), 1);
  return { id: SHADOW_ID, name: 'Remote', rootPane: leaf, activePaneId: leaf.id };
}

beforeEach(() => {
  bridge = {
    workspaceCreate: vi.fn(async () => ({ ok: true as const, sessionId: MINTED })),
    sessionClose: vi.fn(async () => ({ ok: true as const })),
    refresh: vi.fn(async () => true),
  };
  setWindow(true);
});

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe('splitPaneShadowAware — an ordinary workspace', () => {
  it('splits plainly and mints nothing', async () => {
    const local = createWorkspace('Local', 1);
    const state = fakeStore({ workspaces: [local] });

    await splitPaneShadowAware(() => state, local.rootPane.id, 'horizontal');

    expect(state.splitPane).toHaveBeenCalledWith(local.rootPane.id, 'horizontal', undefined);
    expect(bridge.workspaceCreate).not.toHaveBeenCalled();
    expect(state.addRemoteSurface).not.toHaveBeenCalled();
  });

  it('splits plainly when the workspace is gone', async () => {
    const state = fakeStore({ workspaces: [] });
    await splitPaneShadowAware(() => state, 'pane-x', 'vertical', 'ws-gone');
    expect(state.splitPane).not.toHaveBeenCalled();
  });
});

describe('splitPaneShadowAware — a shadow workspace', () => {
  it('mints on the host, into the shadow\'s own row, and fills the new pane', async () => {
    const ws = shadowWorkspace();
    const state = fakeStore({ workspaces: [ws] });

    await splitPaneShadowAware(() => state, ws.rootPane.id, 'horizontal');

    // The mint targets the row the shadow projects: the session joins the
    // workspace on the host, so the feed lists it and reconcile keeps the tab.
    expect(bridge.workspaceCreate).toHaveBeenCalledWith(HOST, ROW, '/work');
    expect(state.splitPane).toHaveBeenCalledWith(ws.rootPane.id, 'horizontal', ws.id);
    // owned: true (#1129 — closing the tab destroys it) and the host-side
    // workspace id (#1329 — the roster reads /api/workspaces by it).
    expect(state.addRemoteSurface).toHaveBeenCalledWith(
      'pane-new', HOST, MINTED, undefined, undefined, ws.id, true, ROW,
    );
    expect(state.clearSplitCwdSeed).toHaveBeenCalledWith('pane-new');
    // The feed refresh lands before any reconcile can prune the fresh tab.
    expect(bridge.refresh).toHaveBeenCalledWith({ hostId: HOST });
  });

  it('splits the clicked pane even when another workspace is active', async () => {
    const ws = shadowWorkspace();
    const other = createWorkspace('Other', 2);
    const state = fakeStore({ workspaces: [other, ws], activeWorkspaceId: other.id });

    await splitPaneShadowAware(() => state, ws.rootPane.id, 'horizontal', ws.id);

    expect(state.splitPane).toHaveBeenCalledWith(ws.rootPane.id, 'horizontal', ws.id);
    expect(state.addRemoteSurface).toHaveBeenCalledWith(
      'pane-new', HOST, MINTED, undefined, undefined, ws.id, true, ROW,
    );
  });

  it('does not inherit a cwd when splitInheritsCwd is off', async () => {
    const ws = shadowWorkspace();
    const state = fakeStore({ workspaces: [ws], splitInheritsCwd: false });

    await splitPaneShadowAware(() => state, ws.rootPane.id, 'horizontal', ws.id);

    expect(bridge.workspaceCreate).toHaveBeenCalledWith(HOST, ROW, undefined);
  });

  it('mints without a cwd when the source pane holds no remote terminal', async () => {
    const leaf = createLeafPane(undefined, 1);
    const ws: Workspace = { id: SHADOW_ID, name: 'Remote', rootPane: leaf, activePaneId: leaf.id };
    const state = fakeStore({ workspaces: [ws] });

    await splitPaneShadowAware(() => state, leaf.id, 'vertical', ws.id);

    expect(bridge.workspaceCreate).toHaveBeenCalledWith(HOST, ROW, undefined);
    expect(state.addRemoteSurface).toHaveBeenCalledWith(
      'pane-new', HOST, MINTED, undefined, undefined, ws.id, true, ROW,
    );
  });

  it('mints without a cwd when the row is not cached', async () => {
    const ws = shadowWorkspace();
    const state = fakeStore({ workspaces: [ws] });
    state.pcRailFeeds = {};

    await splitPaneShadowAware(() => state, ws.rootPane.id, 'horizontal', ws.id);

    expect(bridge.workspaceCreate).toHaveBeenCalledWith(HOST, ROW, undefined);
  });
});

describe('splitPaneShadowAware — failures', () => {
  it('toasts and leaves the tree untouched when the mint fails', async () => {
    bridge.workspaceCreate.mockResolvedValue({ ok: false, error: 'host offline' });
    const ws = shadowWorkspace();
    const state = fakeStore({ workspaces: [ws] });

    await splitPaneShadowAware(() => state, ws.rootPane.id, 'horizontal', ws.id);

    expect(state.splitPane).not.toHaveBeenCalled();
    expect(state.addRemoteSurface).not.toHaveBeenCalled();
    expect(state.pushToast).toHaveBeenCalledTimes(1);
    expect(state.pushToast.mock.calls[0][0].level).toBe('error');
  });

  it('flags the host auth-rejected', async () => {
    bridge.workspaceCreate.mockResolvedValue({ ok: false, error: 'nope', reason: 'auth-rejected' });
    const ws = shadowWorkspace();
    const state = fakeStore({ workspaces: [ws] });

    await splitPaneShadowAware(() => state, ws.rootPane.id, 'horizontal', ws.id);

    expect(state.setRemoteHostAuthRejected).toHaveBeenCalledWith(HOST, true);
    expect(state.pushToast).toHaveBeenCalledTimes(1);
  });

  it('toasts when the bridge call rejects', async () => {
    bridge.workspaceCreate.mockRejectedValue(new Error('ipc died'));
    const ws = shadowWorkspace();
    const state = fakeStore({ workspaces: [ws] });

    await splitPaneShadowAware(() => state, ws.rootPane.id, 'horizontal', ws.id);

    expect(state.splitPane).not.toHaveBeenCalled();
    expect(state.pushToast).toHaveBeenCalledTimes(1);
    expect(state.pushToast.mock.calls[0][0].level).toBe('error');
  });

  it('destroys the minted session when the split is refused at the cap', async () => {
    const ws = shadowWorkspace();
    const state = fakeStore({ workspaces: [ws], splitPaneResult: false });

    await splitPaneShadowAware(() => state, ws.rootPane.id, 'horizontal', ws.id);

    expect(state.addRemoteSurface).not.toHaveBeenCalled();
    // Nothing else would ever reap it (#1129's orphan).
    expect(bridge.sessionClose).toHaveBeenCalledWith(HOST, MINTED);
  });
});

describe('splitPaneShadowAware — no bridge', () => {
  it('falls back to the plain split when electronAPI has no remote', async () => {
    setWindow(false);
    const ws = shadowWorkspace();
    const state = fakeStore({ workspaces: [ws] });

    await splitPaneShadowAware(() => state, ws.rootPane.id, 'horizontal', ws.id);

    expect(state.splitPane).toHaveBeenCalledWith(ws.rootPane.id, 'horizontal', ws.id);
    expect(state.addRemoteSurface).not.toHaveBeenCalled();
  });

  it('falls back to the plain split when there is no window at all', async () => {
    delete (globalThis as unknown as { window?: unknown }).window;
    const ws = shadowWorkspace();
    const state = fakeStore({ workspaces: [ws] });

    await splitPaneShadowAware(() => state, ws.rootPane.id, 'horizontal', ws.id);

    expect(state.splitPane).toHaveBeenCalledWith(ws.rootPane.id, 'horizontal', ws.id);
  });
});