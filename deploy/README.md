# Hosting MarkBridge at home

MarkBridge is a single zero-dependency Node (≥ 22.5) process: `node server.js`.
By default it binds **127.0.0.1:3847** (this machine only) and every `/api/*`
request needs the bearer token. This guide covers reaching it from your other
computers safely, keeping it running, backing it up, and updating it.

Assets in this folder:

| File | Use |
|---|---|
| [`markbridge.service`](markbridge.service) | Linux systemd unit (hardened) |
| [`start-markbridge.ps1`](start-markbridge.ps1) / [`start-markbridge.bat`](start-markbridge.bat) | Windows launchers (Task Scheduler / NSSM below) |
| [`com.markbridge.server.plist`](com.markbridge.server.plist) | macOS launchd agent |

## Configuration reference

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address. `0.0.0.0` = all interfaces, or one specific LAN/Tailscale IP. |
| `PORT` | `3847` | TCP port. |
| `MARKBRIDGE_ALLOWED_HOSTS` | *(empty)* | Comma-separated hostnames/IPs clients may connect with, merged into the Host-header and CORS allowlists. Loopback (`localhost`, `127.0.0.1`, `::1`) is always allowed. |
| `MARKBRIDGE_DATA_DIR` | `./data` | Database + token location. |
| `MARKBRIDGE_TOKEN` | *(generated)* | Pin the bearer token instead of the generated `data/token` file (mode `0600`). |
| `MARKBRIDGE_SEED` | *(unset)* | `1` seeds sample profiles on first run. Remove after first start. |

**The two settings that must agree:** to reach the server from another device
you must set **both** `HOST` (so it listens beyond loopback) **and**
`MARKBRIDGE_ALLOWED_HOSTS` (so it accepts the hostname/IP you connect with).
Setting only `HOST=0.0.0.0` leaves every non-loopback request rejected by the
Host check; setting only `MARKBRIDGE_ALLOWED_HOSTS` leaves nothing listening
off-loopback. List exactly the names/IPs clients will type — e.g. if the
extension's Backend URL is `http://myhost.tail1234.ts.net:3847`, then
`MARKBRIDGE_ALLOWED_HOSTS` must contain `myhost.tail1234.ts.net`.

## Choosing an access scope

### 1. This computer only (default)

No configuration. `node server.js`, open `http://localhost:3847`, point the
extension at `http://localhost:3847`. Nothing is reachable from the network.

### 2. Home LAN only

Bind to the LAN and allowlist the address clients use. Prefer a DHCP
reservation (or static IP) for the host so the address doesn't drift, and
allowlist both the LAN hostname and the IP if you might use either:

```sh
HOST=0.0.0.0 PORT=3847 \
MARKBRIDGE_ALLOWED_HOSTS=myhost.local,192.168.1.50 \
node server.js
```

(Or bind `HOST=192.168.1.50` to listen on the LAN interface only.) Clients
use `http://192.168.1.50:3847` (or the hostname). Do **not** port-forward
3847 on your router — that turns this into internet exposure (see below).

### 3. Tailscale (recommended for multi-device / away-from-home)

[Tailscale](https://tailscale.com) gives every device a private WireGuard
network and a stable MagicDNS name, with no router changes and nothing exposed
to the internet. Install Tailscale on the host and on each client, then:

```sh
HOST=0.0.0.0 PORT=3847 \
MARKBRIDGE_ALLOWED_HOSTS=myhost.tail1234.ts.net \
node server.js
```

Replace `myhost.tail1234.ts.net` with the host's MagicDNS name (shown in the
Tailscale admin console / `tailscale status`). Binding `0.0.0.0` is simplest;
to listen **only** on the tailnet, bind the host's Tailscale IP instead
(`HOST=100.x.y.z`, from `tailscale ip -4`) and add that IP to
`MARKBRIDGE_ALLOWED_HOSTS` too if clients might connect by IP. Clients use
`http://myhost.tail1234.ts.net:3847` from anywhere. Optionally restrict with
Tailscale ACLs so only your own devices can reach port 3847.

### 4. Internet / VPS — only behind a TLS reverse proxy

**Never expose plain HTTP MarkBridge to the internet.** The bearer token and
your bookmarks would cross the network in cleartext, and anyone who finds the
port can hammer the token check. If you must reach it over the internet, put
it behind a reverse proxy that terminates TLS, keep MarkBridge itself bound to
loopback, and allowlist the public hostname (the proxy must pass the original
`Host` header through):

```sh
HOST=127.0.0.1 PORT=3847 \
MARKBRIDGE_ALLOWED_HOSTS=bookmarks.example.com \
node server.js
```

[Caddy](https://caddyserver.com) example (`Caddyfile`) — automatic HTTPS via
Let's Encrypt; `reverse_proxy` passes `Host` by default:

```caddyfile
bookmarks.example.com {
	reverse_proxy 127.0.0.1:3847
}
```

Clients then use `https://bookmarks.example.com` (no port). The same shape
works with nginx/Traefik/Apache — the requirements are: TLS in front,
MarkBridge on loopback (or otherwise firewalled so only the proxy can reach
3847), original `Host` preserved, and that hostname in
`MARKBRIDGE_ALLOWED_HOSTS`. A long random `MARKBRIDGE_TOKEN` (or the generated
one) is still required — TLS protects it in transit, it doesn't replace it.

## Is plain HTTP + token OK on LAN / Tailscale?

Yes, with eyes open:

- **Tailscale:** traffic is already encrypted end-to-end by WireGuard, so
  HTTP inside the tunnel doesn't leak the token or bookmarks. This is the
  recommended setup.
- **Home LAN:** HTTP is cleartext on your local network. On a trusted home
  network (your devices, WPA2/WPA3 Wi-Fi, no port forwarding) the bearer
  token still gates all API access, and the residual risk is someone already
  inside your LAN sniffing traffic. If your LAN has untrusted devices/IoT
  gear, prefer Tailscale even at home, or bind the Tailscale IP only.
- **Internet:** not acceptable — see the TLS reverse proxy section above.

## Firewall notes

- Allow inbound TCP **3847** (or your `PORT`) **only** from your LAN subnet
  and/or tailnet — never from `0.0.0.0/0`.
  - Linux (ufw): `sudo ufw allow from 192.168.1.0/24 to any port 3847 proto tcp`
    and/or `sudo ufw allow in on tailscale0 to any port 3847 proto tcp`.
  - Windows: the first run may prompt in Windows Defender Firewall — allow
    **Private** networks only, not Public. To scope it further, edit the
    inbound rule's remote address to your LAN subnet / `100.64.0.0/10`
    (Tailscale CGNAT range).
  - macOS: if the application firewall prompts, allow incoming connections
    for `node`; scope further with your router/Tailscale ACLs if needed.
- Behind a TLS reverse proxy, 3847 should not be reachable from outside at
  all — only the proxy's 443 is public.

## Autostart

### Linux (systemd)

Use [`markbridge.service`](markbridge.service): edit the `EDIT` lines
(`User`, `WorkingDirectory`, node path, `HOST`/`PORT`/
`MARKBRIDGE_ALLOWED_HOSTS`/`MARKBRIDGE_DATA_DIR`), then:

```sh
sudo cp deploy/markbridge.service /etc/systemd/system/markbridge.service
sudo systemctl daemon-reload
sudo systemctl enable --now markbridge
systemctl status markbridge
journalctl -u markbridge -f
```

The unit restarts on failure and is hardened (`NoNewPrivileges`,
`PrivateTmp`, `ProtectSystem=strict` with `ReadWritePaths` for the data dir).
Note the `ProtectHome` guidance in the unit: `ProtectHome=true` suits the
`/opt` + `/var/lib` layout but breaks a checkout under `/home` — use
`ProtectHome=read-only` there.

### Windows (Task Scheduler, or NSSM)

Edit the `EDIT` variables in
[`start-markbridge.ps1`](start-markbridge.ps1) (or
[`start-markbridge.bat`](start-markbridge.bat)), test it once by running it,
then schedule it:

1. Open **Task Scheduler** → **Create Task…** (not "Create Basic Task", so
   you get the restart options).
2. **General:** name it `MarkBridge`. Choose "Run whether user is logged on
   or not" if you want it up before login (you'll be asked for your Windows
   password), or "Run only when user is logged on" for a simpler at-logon
   start.
3. **Triggers → New…:** "At log on" (your user) and/or "At startup".
4. **Actions → New…:** Start a program —
   - Program: `powershell.exe`
   - Arguments: `-ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\path\to\markbridge\deploy\start-markbridge.ps1"`
   - (Or point it straight at `start-markbridge.bat` instead.)
5. **Settings:** check "If the task fails, restart every: 1 minute",
   "Attempt to restart up to: 999 times" (or a number you're happy with),
   and uncheck "Stop the task if it runs longer than…" (the server is
   supposed to run forever). Also consider unchecking "Start the task only
   if the computer is on AC power" on a laptop host.
6. Save, then right-click the task → **Run** to verify, and browse to the
   server URL.

Alternative — **NSSM** ([nssm.cc](https://nssm.cc)) runs it as a real Windows
service: `nssm install MarkBridge "C:\Program Files\nodejs\node.exe" server.js`,
set the startup directory to the repo, add the environment variables under
the **Environment** tab (`HOST`, `PORT`, `MARKBRIDGE_ALLOWED_HOSTS`, …), set
stdout/stderr log files under **I/O**, and restart-on-exit under **Exit
actions**. Then `nssm start MarkBridge`. Prefer NSSM if you want it running
before logon with proper service restart/logging; prefer Task Scheduler if
you want zero extra software.

### macOS (launchd)

Use [`com.markbridge.server.plist`](com.markbridge.server.plist): edit the
`EDIT` values (node path, checkout path, env vars, log paths), then:

```sh
cp deploy/com.markbridge.server.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.markbridge.server.plist
tail -f ~/Library/Logs/markbridge.log
```

`RunAtLoad` starts it at login; `KeepAlive` restarts it after a crash.
Stop/remove: `launchctl bootout gui/$(id -u)/com.markbridge.server` and
delete the plist. (This is a per-user agent — it runs while you're logged
in. For a headless always-on Mac, install it as a LaunchDaemon in
`/Library/LaunchDaemons/` instead, adjusting paths/permissions.)

## Logs

| OS | Where |
|---|---|
| Linux (systemd) | `journalctl -u markbridge -f` |
| Windows (Task Scheduler) | The launcher's console window; add output redirection in the task action if you hide the window. Task Scheduler's **History** tab shows start/failure events. |
| Windows (NSSM) | The stdout/stderr files you set under **I/O**. |
| macOS (launchd) | `~/Library/Logs/markbridge.log` and `markbridge.err.log` (paths from the plist). |
| Foreground | Whatever terminal ran `node server.js`. |

The startup banner prints a pairing URL containing the token — treat logs as
sensitive and don't paste them into shared chats/issues.

## Token: retrieve and rotate

- **Retrieve:** read `data/token` in the data dir (`MARKBRIDGE_DATA_DIR`, or
  `./data` by default) on the host machine, or use the pairing URL in the
  startup banner. If you set `MARKBRIDGE_TOKEN`, that value is the token.
- **Rotate (generated token):** stop the server, delete `data/token`, start
  the server — a fresh token is generated. Then re-pair every client
  (extension popup + CLI `MARKBRIDGE_TOKEN`) with the new token; the old one
  stops working immediately.
- **Rotate (env token):** change `MARKBRIDGE_TOKEN` in the unit/plist/
  launcher, restart, re-pair clients the same way.

## Backing up data

Everything stateful lives in the data dir: the SQLite database and the
`token` file. Back up the whole directory, token included, so a restore
keeps clients paired.

- **Safest:** stop the server, copy the data dir, start it again.
- **Live copy:** SQLite runs in WAL mode, so a naive copy of just the `.db`
  file can miss recent writes sitting in the `-wal` file. If you must copy
  live, copy the `.db`, `.db-wal`, and `.db-shm` files together (plus
  `token`), or use SQLite's online backup (`.backup`) if you have the
  `sqlite3` CLI. Stopping first is simpler and always consistent.
- Schedule it like any other backup (cron / Task Scheduler / Time Machine
  covering the data dir), and test a restore once: point
  `MARKBRIDGE_DATA_DIR` at the copy and start the server.

## Updating

```sh
cd /path/to/markbridge
git pull
npm run icons        # regenerate extension/icons/icon-{16,48,128}.png if needed
```

Then restart the server your way:

- Linux: `sudo systemctl restart markbridge`
- Windows: end the scheduled task / `nssm restart MarkBridge`, or Ctrl+C the
  launcher and re-run it.
- macOS: `launchctl kickstart -k gui/$(id -u)/com.markbridge.server`

No dependency install step — MarkBridge has zero npm dependencies. After
updating, reload the unpacked extension in each browser (extensions page →
reload icon) so the new extension code is picked up; your popup settings and
backups are stored by the browser and survive the reload. Take a data-dir
backup before updating if the release notes mention data changes.
