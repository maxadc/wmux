// @vitest-environment jsdom
//
// Tab close asks nothing: the close-tab shortcut (Ctrl+W) and the tab-strip X
// both close the tab straight away — PTY disposed, surface dropped, pane
// collapsed when it was the last tab. A held Ctrl+W auto-repeats; the repeats
// must not close more than one tab per press.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useKeyboard } from '../useKeyboard';
import { terminalRegistry } from '../useTerminal';
import { useStore } from '../../stores';
import type { Surface, Workspace } from '../../../shared/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let dispose: ReturnType<typeof vi.fn>;

function pressCloseTab(repeat = false): void {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ctrlKey: true, key: 'w', code: 'KeyW', repeat }));
  });
}

function surfaceIds(): string[] {
  const ws = useStore.getState().workspaces.find((w) => w.id === 'ws-c');
  return ws && ws.rootPane.type === 'leaf' ? ws.rootPane.surfaces.map((s) => s.id) : [];
}

function confirmOpen(): boolean {
  return document.querySelector('[data-testid="close-tab-confirm"]') !== null;
}

beforeEach(() => {
  dispose = vi.fn();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'win32',
    window: { hide: vi.fn() },
    pty: { dispose, create: vi.fn(), write: vi.fn() },
  };
  const ws: Workspace = {
    id: 'ws-c',
    name: 'close',
    activePaneId: 'p-c',
    rootPane: {
      id: 'p-c',
      type: 'leaf',
      activeSurfaceId: 's-2',
      surfaces: [
        { id: 's-1', ptyId: 'pty-1', title: 'one', shell: 'zsh', cwd: '/tmp', surfaceType: 'terminal' },
        { id: 's-2', ptyId: 'pty-2', title: 'two', shell: 'zsh', cwd: '/tmp', surfaceType: 'terminal' },
      ],
    },
  };
  act(() => {
    useStore.setState({ workspaces: [ws], activeWorkspaceId: 'ws-c' });
    useStore.getState().setPrefixMode(false);
    useStore.getState().setAppRoute('workspaces');
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  function Harness() {
    useKeyboard();
    return null;
  }
  act(() => root.render(React.createElement(Harness)));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  act(() => useStore.getState().dismissCloseTab());
  terminalRegistry.delete('pty-1');
  terminalRegistry.delete('pty-2');
});

describe('close-tab shortcut', () => {
  it('closes the active tab at once, with no confirm dialog', () => {
    pressCloseTab();
    expect(confirmOpen()).toBe(false);
    expect(useStore.getState().closeTabConfirm).toBeNull();
    expect(dispose).toHaveBeenCalledWith('pty-2');
    expect(surfaceIds()).toEqual(['s-1']);
  });

  it('ignores auto-repeat keydowns of a held Ctrl+W', () => {
    pressCloseTab();
    // Still held after the first press: the OS keeps sending repeats, and
    // each must not close another tab.
    pressCloseTab(true);
    pressCloseTab(true);
    expect(surfaceIds()).toEqual(['s-1']);
  });
});