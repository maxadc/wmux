// @vitest-environment jsdom
//
// PC rail, "This computer only": with another computer selected, the pane's
// new-browser action says the browser opens on this computer.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import SurfaceTabs from '../SurfaceTabs';
import { useStore } from '../../../stores';
import { DEFAULT_PC_RAIL_PERSISTED } from '../../../../shared/pcRail';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function mount(workspaceId?: string): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const s = useStore.getState();
  const found = s.workspaces.find((w) => w.id === s.activeWorkspaceId)!;
  const ws = workspaceId ? { ...found, id: workspaceId } : found;
  act(() => {
    root.render(React.createElement(SurfaceTabs, {
      surfaces: [],
      activeSurfaceId: '',
      workspace: ws,
      paneId: ws.rootPane.id,
      paneActive: true,
      onSelect: () => undefined,
      onClose: () => undefined,
      onSplitHorizontal: () => undefined,
      onSplitVertical: () => undefined,
      onAddTerminal: () => undefined,
      onAddBrowser: () => undefined,
    }));
  });
}

const browserTitle = () => container.querySelector('[data-pane-action="new-browser"]')?.getAttribute('title');

beforeEach(() => {
  const state = useStore.getState();
  for (const w of [...state.workspaces]) state.removeWorkspace(w.id);
  state.addWorkspace();
  state.setPaneActionsVisible(true);
  useStore.setState({ pcRail: { ...DEFAULT_PC_RAIL_PERSISTED } });
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  useStore.setState({ pcRail: { ...DEFAULT_PC_RAIL_PERSISTED } });
});

describe('SurfaceTabs new browser label (PC rail)', () => {
  it('reads as today on this computer', () => {
    mount();
    expect(browserTitle()).toBe('New browser');
  });

  it('says "(this computer)" while another computer is selected', () => {
    mount();
    act(() => {
      useStore.setState({ pcRail: { ...DEFAULT_PC_RAIL_PERSISTED, activePcId: 'host-1' } });
    });
    expect(browserTitle()).toBe('Browser (this computer)');
  });
});

describe('SurfaceTabs on a shadow workspace (PC rail)', () => {
  it('keeps split (host-minted) in the header and menu on a shadow; new browser and snap stay menu-side', () => {
    mount('shadow:h1:w1');
    // Split works on a shadow: the new pane's session is minted on the host
    // (split-pane-shadow), so the header cluster keeps it (owner call
    // 2026-12-15, same ruling as the move verbs).
    for (const action of ['split-right', 'split-down']) {
      expect(container.querySelector(`[data-pane-action="${action}"]`), action).not.toBeNull();
    }
    // A new browser opens on THIS computer: menu-only on a shadow.
    expect(container.querySelector('[data-pane-action="new-browser"]')).toBeNull();
    expect(container.querySelector('[data-pane-action="stash"]')).not.toBeNull();
    act(() => {
      container.firstElementChild!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const keys = [...document.querySelectorAll('[data-pane-menu-action]')].map((el) => el.getAttribute('data-pane-menu-action'));
    expect(keys.some((k) => k?.startsWith('snap-'))).toBe(false);
    expect(document.querySelector('[data-pane-menu-action="new-browser"]')?.textContent).toContain('Browser (this computer)');
  });

  it('keeps every action on this computer', () => {
    mount();
    for (const action of ['split-right', 'split-down', 'new-browser']) {
      expect(container.querySelector(`[data-pane-action="${action}"]`), action).not.toBeNull();
    }
  });
});

describe('SurfaceTabs share item on a shadow workspace (PC rail)', () => {
  const menuKeys = (): Array<string | null> => {
    act(() => {
      container.firstElementChild!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    return [...document.querySelectorAll('[data-pane-menu-action]')].map((el) => el.getAttribute('data-pane-menu-action'));
  };
  beforeEach(() => {
    (window as unknown as { electronAPI?: unknown }).electronAPI = { a2aRemote: { offersCreate: () => undefined } };
    useStore.setState((s) => ({ a2aRemote: { ...s.a2aRemote, peers: [{ v: 1, peerId: 'p', hostId: '11111111-1111-4111-8111-111111111111', name: 'LAPTOP', createdAt: '' }] } }));
  });
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    useStore.setState((s) => ({ a2aRemote: { ...s.a2aRemote, peers: [] } }));
  });

  it('offers sharing only for this computer’s own panes', () => {
    mount();
    expect(menuKeys()).toContain('share-remote-pane');
    act(() => { root.unmount(); });
    container.remove();
    document.body.innerHTML = '';
    mount('shadow:h1:w1');
    expect(menuKeys()).not.toContain('share-remote-pane');
  });
});
