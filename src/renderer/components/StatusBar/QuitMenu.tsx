import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import Popover from '../ui/Popover';
import { FOCUS_RING } from '../focusRing';

/**
 * The status bar's quit entry (owner request 2026-12-15): the tray icon can
 * sit in the Windows overflow flyout and the native menu bar hides behind Alt,
 * so an always-visible exit lives here instead. Two exits, the same pair the
 * tray menu offers: detach (the daemon keeps every live session running) or
 * full teardown (shutdown closes all sessions and stops the daemon).
 */
export default function QuitMenu() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) requestAnimationFrame(() => buttonRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('button')?.focus();
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      close(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') close(true);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, close]);

  const quit = (mode: 'detach' | 'shutdown') => {
    close(true);
    void window.electronAPI?.app?.quit(mode);
  };

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        className={`ui-icon-btn h-7 w-7 ${FOCUS_RING}`}
        onClick={() => (open ? close(false) : setOpen(true))}
        title={t('statusBar.quit')}
        aria-label={t('statusBar.quit')}
        aria-haspopup="menu"
        aria-expanded={open}
        data-statusbar-quit-toggle
      >
        <svg width="15" height="15" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
          <path d="M7 1.5v5" />
          <path d="M3.6 3.4a5 5 0 1 0 6.8 0" />
        </svg>
      </button>
      {open && (
        <Popover
          ref={menuRef}
          role="menu"
          aria-label={t('statusBar.quit')}
          className="absolute top-full right-0 mt-1 w-56 z-[var(--z-popover-top)]"
          data-statusbar-quit-menu
        >
          <button type="button" role="menuitem" className="wmux-ws-filter-option w-full text-left" onClick={() => quit('detach')} data-quit-mode="detach">
            {t('statusBar.quit.keep')}
          </button>
          <button type="button" role="menuitem" className="wmux-ws-filter-option w-full text-left" onClick={() => quit('shutdown')} data-quit-mode="shutdown">
            {t('statusBar.quit.shutdown')}
          </button>
        </Popover>
      )}
    </div>
  );
}