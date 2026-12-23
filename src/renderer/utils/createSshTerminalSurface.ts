import { createTerminalSurface, type CreateTerminalSurfaceDeps } from './createTerminalSurface';

const OSC7_RC = [
  '# wmux ssh file-tree follow (bash-only, no remote wmux needed)',
  'if [ -f ~/.bashrc ]; then . ~/.bashrc; fi',
  `export PROMPT_COMMAND='printf "\\033]7;file://%s%s\\033\\\\" "\${HOSTNAME:-$(hostname)}" "\${PWD}"'`,
].join('\n');

/** Build the ssh command line (run by the local shell). */
function buildSshCommand(target: string): string {
  // Escape for a POSIX-ish single-quoted arg passed to local shell; Windows
  // default shells (PowerShell/cmd) also accept ssh args directly. We keep it
  // simple: target is validated to contain no quotes/spaces.
  const t = target.replace(/'/g, '');
  // Install a tiny rcfile on the remote (one ssh exec) then start an
  // interactive bash that sources it so OSC 7 cwd is reported.
  // Use a here-doc over ssh; the command is executed by the local shell.
  const payload = OSC7_RC.replace(/'/g, "'\\''");
  return `ssh -tt ${t} "cat > ~/.wmux-ssh-rc.sh << 'WMUXRC'\n${OSC7_RC}\nWMUXRC\nexec bash --rcfile ~/.wmux-ssh-rc.sh -i"`;
}

export interface CreateSshTerminalSurfaceDeps extends Omit<CreateTerminalSurfaceDeps, 'addSurface'> {
  addSurface: CreateTerminalSurfaceDeps['addSurface'];
  sshTarget: string;
}

export async function createSshTerminalSurface(
  deps: CreateSshTerminalSurfaceDeps,
): Promise<void> {
  const command = buildSshCommand(deps.sshTarget);
  // Route through the normal terminal creation but with an initial command.
  await createTerminalSurface({
    ...deps,
    // initialCommand is carried via ptyCreate options by the caller below; see
    // createTerminalSurface extension.
    ...( { initialCommand: command, sshTarget: deps.sshTarget, title: deps.sshTarget } as any ),
  });
}
