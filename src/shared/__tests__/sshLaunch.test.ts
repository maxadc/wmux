import { describe, expect, it } from 'vitest';
import { withReverseTunnel } from '../sshLaunch';

const PORT = 53653;

describe('withReverseTunnel', () => {
  it('appends -R to the app-built ssh line (root target)', () => {
    expect(
      withReverseTunnel('ssh -tt root@192.168.1.250 bash --rcfile ~/.wmux-ssh-rc.sh -i', PORT),
    ).toBe(
      'ssh -o StreamLocalBindUnlink=yes -R /root/.wmux.sock:127.0.0.1:53653 -tt root@192.168.1.250 bash --rcfile ~/.wmux-ssh-rc.sh -i',
    );
  });

  it('handles the WMUX_DIR_B64 env-wrapped shape', () => {
    const line = 'ssh -tt root@host env WMUX_DIR_B64=abcd1234 bash --rcfile ~/.wmux-ssh-rc.sh -i';
    const tuned = withReverseTunnel(line, PORT);
    expect(tuned).toContain('-R /root/.wmux.sock:127.0.0.1:53653');
    expect(tuned).toContain('env WMUX_DIR_B64=abcd1234');
  });

  it('maps a non-root user to /home/<user>', () => {
    expect(withReverseTunnel('ssh -tt bob@host bash --rcfile ~/.wmux-ssh-rc.sh -i', PORT)).toContain(
      '-R /home/bob/.wmux.sock:127.0.0.1:53653',
    );
  });

  it('fails open: a target without a user', () => {
    const line = 'ssh -tt 192.168.1.250 bash --rcfile ~/.wmux-ssh-rc.sh -i';
    expect(withReverseTunnel(line, PORT)).toBe(line);
  });

  it('fails open: a missing or out-of-range port', () => {
    const line = 'ssh -tt root@host bash --rcfile ~/.wmux-ssh-rc.sh -i';
    expect(withReverseTunnel(line, undefined)).toBe(line);
    expect(withReverseTunnel(line, 0)).toBe(line);
    expect(withReverseTunnel(line, 70000)).toBe(line);
  });

  it('is idempotent: a line already carrying -R is untouched', () => {
    const line =
      'ssh -o StreamLocalBindUnlink=yes -R /root/.wmux.sock:127.0.0.1:1 -tt root@host bash --rcfile ~/.wmux-ssh-rc.sh -i';
    expect(withReverseTunnel(line, PORT)).toBe(line);
  });

  it('fails open: a non-ssh line', () => {
    expect(withReverseTunnel('claude --continue', PORT)).toBe('claude --continue');
    expect(withReverseTunnel(undefined, PORT)).toBeUndefined();
  });
});