import { describe, it, expect, vi } from 'vitest';
import { PTYManager } from '../PTYManager';

// The cmd PROMPT injection expands the hostname in Node, not in cmd: cmd's
// prompt renderer eats `$COMPUTERNAME` (the `$C` token is "(") and expands no
// `%VAR%` inside PROMPT, so either shell-side form left the OSC 7 host broken.
describe('buildHookInjection — cmd PROMPT', () => {
  it.runIf(process.platform === 'win32')('expands the hostname in Node, not in cmd', () => {
    vi.stubEnv('COMPUTERNAME', 'TESTHOST');
    const manager = new PTYManager();
    try {
      const { env } = manager.buildHookInjection('cmd', {});
      expect(env.PROMPT).toBe('$E]7;file://TESTHOST/$P$E\\$P$G');
      expect(env.WMUX_SHELL_HOOK_ACTIVE).toBe('1');
    } finally {
      manager.disposeAll();
      vi.unstubAllEnvs();
    }
  });
});