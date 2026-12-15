// ─── Split a pane, shadow-aware ──────────────────────────────────────────────
// Every split entry point (Ctrl+D / Ctrl+Shift+D, the prefix-mode actions, the
// pane header's split buttons) funnels through here instead of `splitPane`
// directly. In an ordinary workspace this IS `splitPane`: the new leaf is empty
// and EmptyLeafFunnel spawns a local shell into it. A shadow workspace never
// gets a local shell — its surfaces are another computer's — and an empty leaf
// there is folded away by reconcile (ShadowWorkspaceSync), so a plain split
// would be a no-op the user never sees. On a shadow the split instead MINTS a
// session on the host and fills the new pane with it:
//
//   1. the mint targets the shadow's own row id, so the session joins the
//      workspace the shadow projects — the host's feed lists it, reconcile's
//      prune keeps the tab (it only drops sessions the row does not carry),
//      and reopening the shadow rebuilds the tab from the row;
//   2. the source pane's cwd rides along — the row's own answer for that
//      session, the host's truth and never read from this disk — gated by
//      splitInheritsCwd exactly like a local split;
//   3. MINT FIRST: the session exists before the leaf, and splitPane +
//      addRemoteSurface run in one synchronous tick (the handleRemoteCreated
//      ordering) — no listener observes the leaf empty in between;
//   4. the session is OWNED (#1129): closing the tab destroys it, and a split
//      refused at the pane cap destroys it too rather than stranding it;
//   5. afterwards the host's feed is refreshed (the sidebar's `+` does the
//      same), so the row carries the session before any reconcile runs and the
//      fresh tab cannot be pruned for a moment.
//
// A failed mint (host offline, no --allow-input, no workspace grant) toasts the
// same wording useRemoteWorkspaceCreate uses; the split is simply not made.

import { t } from '../i18n';
import { noWorkspaceGrantMessage } from '../components/Remote/noWorkspaceGrant';
import { findLeaf } from '../../shared/paneUtils';
import { parseShadowWorkspaceId, type PcRailHostFeed } from '../../shared/pcRail';
import type { RemoteErrorReason } from '../../shared/remoteHosts';
import type { Workspace } from '../../shared/types';
import type { ToastLevel } from '../stores/slices/toastSlice';
import type { PcRailBridge } from '../../preload/preload';
import { destroyRemoteSessions } from './remoteSessionTeardown';

/** Structural subset of StoreState — the caller passes useStore.getState. */
export interface SplitPaneShadowStoreApi {
  activeWorkspaceId: string;
  workspaces: ReadonlyArray<Workspace>;
  pcRailFeeds?: Record<string, PcRailHostFeed>;
  pcRailHosts?: ReadonlyArray<{ id: string; label?: string }>;
  splitInheritsCwd: boolean;
  splitPane: (paneId: string, direction: 'horizontal' | 'vertical', workspaceId?: string) => string | false;
  addRemoteSurface: (
    paneId: string,
    hostId: string,
    sessionId: string,
    shell?: string,
    cwd?: string,
    workspaceId?: string,
    owned?: boolean,
    remoteWorkspaceId?: string,
  ) => void;
  clearSplitCwdSeed: (paneId: string) => void;
  pushToast: (toast: { message: string; level: ToastLevel }) => void;
  setRemoteHostAuthRejected: (hostId: string, rejected: boolean) => void;
}

/**
 * Split `paneId` in `direction`. An ordinary workspace gets the plain split;
 * a shadow workspace gets a session minted on its host, in the new pane, as
 * an owned remote-terminal surface.
 */
export async function splitPaneShadowAware(
  getState: () => SplitPaneShadowStoreApi,
  paneId: string,
  direction: 'horizontal' | 'vertical',
  workspaceId?: string,
): Promise<void> {
  const state = getState();
  const ws = state.workspaces.find((w) => w.id === (workspaceId ?? state.activeWorkspaceId));
  if (!ws) return;
  const binding = parseShadowWorkspaceId(ws.id);
  if (!binding) {
    // An ordinary workspace: the plain split, byte-for-byte what the split
    // buttons and chords have always done.
    state.splitPane(paneId, direction, workspaceId);
    return;
  }
  // No bridge (a node-environment test, or a preload without remote): degrade
  // to the plain split rather than dying silently — the same `typeof window`
  // guard destroyRemoteSessions uses.
  const remote = typeof window === 'undefined' ? undefined : window.electronAPI?.remote;
  if (!remote?.workspaceCreate) {
    state.splitPane(paneId, direction, workspaceId);
    return;
  }
  let res: { ok: true; sessionId: string } | { ok: false; error: string; reason?: RemoteErrorReason };
  try {
    res = await remote.workspaceCreate(binding.hostId, binding.remoteId, shadowSplitCwd(state, binding, ws, paneId));
  } catch (err: unknown) {
    // The bridge resolves { ok: false } on any failure, but an IPC call can
    // also reject (#1100's CodeRabbit note) — the toast is the same wording
    // useRemoteWorkspaceCreate gives a rejection.
    state.pushToast({
      message: t('remote.createWorkspaceFailed', { error: err instanceof Error ? err.message : String(err) }),
      level: 'error',
    });
    return;
  }
  if (!res.ok) {
    if (res.reason === 'auth-rejected') state.setRemoteHostAuthRejected(binding.hostId, true);
    const pc = state.pcRailHosts?.find((h) => h.id === binding.hostId)?.label ?? binding.hostId;
    state.pushToast({
      message: noWorkspaceGrantMessage(t, res.reason, pc) ?? t('remote.createWorkspaceFailed', { error: res.error }),
      level: 'error',
    });
    return;
  }
  // The workspace id is the one resolved ABOVE (before the round-trip): the
  // split belongs to the pane the user clicked, even if focus moved to another
  // workspace while the mint was in flight — splitPane's focus scoping (#236)
  // then keeps it a background split, exactly as a background split behaves.
  const newPaneId = state.splitPane(paneId, direction, ws.id);
  if (!newPaneId) {
    // Refused at the pane cap while the mint was in flight — nothing would
    // ever reap the session (#1129's orphan), so destroy it here.
    destroyRemoteSessions([{ hostId: binding.hostId, sessionId: res.sessionId }]);
    return;
  }
  // owned: true — this desktop minted the session, so closing the tab is what
  // destroys it (#1129). remoteWorkspaceId: the row the session lives in on
  // the host (#1329 — the sidebar roster and pane_list read /api/workspaces
  // by it), so the fresh pane carries its agent like every other remote tab.
  state.addRemoteSurface(newPaneId, binding.hostId, res.sessionId, undefined, undefined, ws.id, true, binding.remoteId);
  // splitPane seeded an inherited cwd for the fresh leaf; a remote leaf never
  // goes through the funnel, so the seed would sit until the pane closes and
  // replay a stale directory — the same guard handleRemoteCreated applies.
  state.clearSplitCwdSeed(newPaneId);
  // Refresh the host's list now: the row must carry the new session before any
  // reconcile runs, or prune would drop the fresh tab for a moment. Best-effort,
  // like every other refresh here — the poll tick lists the session anyway.
  const bridge = typeof window === 'undefined'
    ? undefined
    : (window.electronAPI as unknown as { pcRail?: PcRailBridge } | undefined)?.pcRail;
  void bridge?.refresh?.({ hostId: binding.hostId }).catch(() => undefined);
}

/**
 * The cwd a shadow split's new session starts in: the source pane's own, as
 * the host's row reports it (RemotePaneSummary.cwd — the host's truth for that
 * session; a local reader never guesses it from this disk), honouring
 * splitInheritsCwd the same way the local funnel does. Undefined when the
 * source pane holds no remote terminal, the row is not cached, or the setting
 * is off — the daemon then picks the workspace's own starting point.
 */
function shadowSplitCwd(
  state: SplitPaneShadowStoreApi,
  binding: { hostId: string; remoteId: string },
  ws: Workspace,
  paneId: string,
): string | undefined {
  if (!state.splitInheritsCwd) return undefined;
  const pane = findLeaf(ws.rootPane, paneId);
  const surface = pane?.surfaces.find((s) => s.id === pane.activeSurfaceId);
  if (!surface || surface.surfaceType !== 'remote-terminal' || !surface.remoteSessionId) return undefined;
  const row = state.pcRailFeeds?.[binding.hostId]?.workspaces.find((r) => r.id === binding.remoteId);
  return row?.panes.find((p) => p.sessionId === surface.remoteSessionId)?.cwd;
}