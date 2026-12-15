# Pair a desktop to a remote PC over LAN HTTPS

The desktop connects to a remote PC's wmux web server. Over a LAN you can
reach it directly with native HTTPS and a self-signed CA — no SSH tunnel,
no per-command port forwards. This doc covers the one-time setup and the
re-pair path when the link drops.

## 1. Remote PC: CA + server certificate (once)

On the remote, in `~/.wmux/tls/`:

```bash
mkdir -p ~/.wmux/tls && cd ~/.wmux/tls
# CA (10 years)
openssl req -x509 -newkey rsa:2048 -keyout ca.key -out ca.pem -days 3650 \
  -subj "/CN=wmux-LAN-CA" -addext "basicConstraints=critical,CA:TRUE"
# Server cert, signed by that CA, with the addresses you will connect to
openssl req -newkey rsa:2048 -keyout server.key -out server.csr -subj "/CN=server254"
printf 'subjectAltName=IP:192.168.1.254,IP:127.0.0.1,DNS:server254,DNS:server254.example.com\n' > ext.cnf
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
  -out server.pem -days 825 -extfile ext.cnf
```

Put every address you might use in `subjectAltName` (LAN IP, loopback,
hostname, and any public hostname/IP you will dial through). A SAN miss
shows up as a certificate error in the desktop.

## 2. Remote PC: start the web server with TLS

```bash
wmux web --host 0.0.0.0 --port 7681 \
  --tls-cert ~/.wmux/tls/server.pem --tls-key ~/.wmux/tls/server.key \
  --allow-input --show-token
```

The settings persist in `~/.wmux/web-state.json` across daemon restarts.
Note the token it prints — the registration URL carries it. To reprint the
current token later without touching anything: `wmux web --show-token`.

## 2b. Remote PC: boot autostart (once)

The web server runs inside the daemon, so boot autostart is a systemd user
service plus linger — both one-time:

```bash
# ~/.config/systemd/user/wmux-daemon.service
[Unit]
Description=wmux daemon (terminal sessions for remote wmux clients)

[Service]
Type=simple
ExecStart="/root/.wmux/runtime/current/node/bin/node" \
  "/root/.wmux/runtime/current/resources/cli-bundle/index.js" "daemon" "run"
Restart=on-failure
RestartSec=2
RestartPreventExitStatus=75
KillMode=mixed
TimeoutStopSec=30

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now wmux-daemon
loginctl enable-linger root        # start the service without a login session
```

The web settings (port, TLS cert paths, token) live in `~/.wmux/web-state.json`
and survive reboots, so after boot the HTTPS listener on 7681 comes back by
itself with the same URL and token. Verify after a reboot with
`ss -tlnp | grep 7681` and `systemctl --user status wmux-daemon`.

## 3. Desktop: trust the CA

Copy `ca.pem` from the remote to the desktop, then:

```powershell
# Browser/OS trust (user + machine root stores)
certutil -user -addroot C:\path\to\ca.pem
certutil -addroot C:\path\to\ca.pem   # admin shell, for machine-wide
# The desktop's own main-process trust: Electron ignores the OS store,
# so the app also reads this file at startup.
copy C:\path\to\ca.pem %USERPROFILE%\.wmux\tls-ca.pem
```

Both copies are needed: `certutil` makes the browser/Edge trust it, and
`%USERPROFILE%\.wmux\tls-ca.pem` is what the desktop's remote fetches trust
(see `src/main/remote/caFetch.ts`).

## 4. Pair

Either paste the URL in the desktop's remote dialog:

```
https://192.168.1.254:7681/?token=<token>
```

…or run the helper script (needs a wmux build with CDP enabled):

```powershell
scripts/remote-add.ps1 -Url 'https://192.168.1.254:7681/?token=<token>' -Label '192.168.1.254'
```

The desktop probes the URL before storing it; a wrong token or an
unreachable host never lands in the list.

## When the link drops

- **Remote PC rebooted**: the daemon re-reads `web-state.json`, so the web
  server should come back by itself. If port 7681 is not listening, re-run
  step 2.
- **Registration gone** (`remote-hosts.json` empty on the desktop): re-run
  step 4 with the same URL+token. The token only rotates if you re-run the
  web command in a way that revokes credentials (`--stop`, `--no-tls`).
- **"could not reach that host"**: check `%USERPROFILE%\.wmux\tls-ca.pem`
  exists and matches the remote's current `ca.pem` (a regenerated CA breaks
  this), and that the SAN in `server.pem` covers the address you dial.
- **Token lost**: on the remote, `wmux web --show-token` reprints the
  current one without touching anything else.