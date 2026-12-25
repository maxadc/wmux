---
name: wmux-line
description: "Set up, verify, or tear down the zero-service line between a remote Linux device and the Windows wmux app: CLI bundle + auth token + launcher on the remote, plus an ssh -R reverse tunnel to the app's RPC pipe — so opencode, codex, or plain bash on the remote can drive the app's window (list-workspaces, list-panes, send, read-screen). Use when hooking up a new device, a remote box says \"wmux is not running\", or the line goes dead after an app restart."
---

# wmux-line — a remote device drives the Windows window, zero service

## What the line is

```
remote process (opencode / codex / bash / cron)
  └─ wmux CLI           /usr/local/bin/wmux  →  <runtime>  /root/.wmux-cli/index.js
       └─ /root/.wmux.sock       unix socket — the far sshd binds it (-R)
            └─ 127.0.0.1:<port> the app's RPC TCP listener (PipeServer)
```

Four things live on the remote device; nothing else — no daemon, no service,
no opened port:

| path | what |
|---|---|
| `/root/.wmux-cli/` | the CLI bundle — a copy of the repo's `dist/cli-bundle/` |
| `/root/.wmux-auth-token` | the RPC token — the app's own `~/.wmux-auth-token` |
| `/usr/local/bin/wmux` | launcher: `exec <runtime> /root/.wmux-cli/index.js "$@"` |
| `/root/.wmux.sock` | the tunnel endpoint — present only while a tunnel is up |

The remote CLI needs a JS runtime: **node** preferred, **bun** works. (Current
devices: 250 runs node v24, 254 runs bun 1.4.5 — both are live examples.)
Neither? `apt-get install -y nodejs`, or copy node from a peer device.

## One-time setup per device

From the Windows repo root (PowerShell):

```powershell
scp -r dist\cli-bundle <user>@<host>:/root/.wmux-cli
scp $env:USERPROFILE\.wmux-auth-token <user>@<host>:/root/.wmux-auth-token
```

Then the launcher (node shown; for bun swap in `/root/.bun/bin/bun`):

```bash
ssh <user>@<host> "printf '#!/bin/sh\nexec /usr/local/bin/node /root/.wmux-cli/index.js \"\$@\"\n' > /usr/local/bin/wmux && chmod +x /usr/local/bin/wmux"
```

Optional — the opencode lifecycle bridge (agent.stop signals reach the app):
the bundle already ships it as `wmux-opencode-plugin.js`; copy it to the
device's `~/.config/opencode/plugins/wmux.js`, or scp it from a peer device.

## Bring the line up — two modes

**Pane-carried** (the app injects it): `sshLaunch.withReverseTunnel` appends
`-o StreamLocalBindUnlink=yes -R <home>/.wmux.sock:127.0.0.1:<port>` to every
ssh launch line the app creates, and to the replayCommand the daemon re-types
after recovery — so an SSH pane to the device IS the line: open a pane, run
`wmux …` in it. Caveats: several panes to one device → the LAST binder wins
(same socket path); the socket dies with the last pane. Needs an app build
that includes `withReverseTunnel` (source-only until the next build).

**Standing tunnel** (headless: cron, pm2, no pane open):

```powershell
ssh -o ExitOnForwardFailure=yes -o StreamLocalBindUnlink=yes -R /root/.wmux.sock:127.0.0.1:<port> <user>@<host> -N
```

`<port>` = the current contents of the app's `~/.wmux-tcp-port` (random per
app start).

## Verify

```bash
ssh <user>@<host> 'wmux current-workspace && wmux list-workspaces | head -5'
```

End-to-end through opencode (when the device has one):

```bash
ssh <user>@<host> 'opencode run "run wmux list-workspaces and wmux list-panes with the bash tool; end your reply with VISIBLE or NOT-VISIBLE"'
```

## Failure modes

- **"wmux is not running. Start the app first."** — the socket is stale or
  absent. A dead tunnel leaves its socket file behind, and sshd may refuse to
  rebind over it (the client-side `StreamLocalBindUnlink` does not cover the
  `-R` remote bind): `rm -f /root/.wmux.sock` first, then re-establish
  (respawn the pane, or re-run the standing tunnel command).
- **App restarted → the port changed.** Pane-carried lines pick the new port
  on the next create/respawn; a standing tunnel keeps the dead port — re-run it.
- **Token rotated** (`PipeServer.rotateToken`) — re-copy `~/.wmux-auth-token`.
- **CLI drift after a repo update** — re-scp `dist/cli-bundle`; the remote CLI
  speaks the app's RPC dialect.
- **Target without a user** (`ssh 192.168.1.250`) — the injection fails open
  (ssh config decides the home); use `root@…` or a standing tunnel.
- **Remote `WMUX_DATA_SUFFIX` set** — the remote CLI derives
  `.wmux<suffix>.sock`; aim `-R` at that path instead.

## Teardown

```bash
ssh <user>@<host> 'rm -rf /root/.wmux-cli /root/.wmux-auth-token /usr/local/bin/wmux /root/.wmux.sock'
```