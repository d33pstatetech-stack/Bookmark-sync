# MarkBridge setup — instructions for an AI agent

You are an AI agent with shell access, setting up MarkBridge (v1.1.0) for a
human. MarkBridge is a zero-dependency Node (≥ 22.5) bookmark sync server
(default `127.0.0.1:3847`, bearer token required on all `/api/*`) plus a
Manifest V3 browser extension (`extension/`) and a file-sync CLI
(`cli/sync-file.mjs`). It syncs each browser's **native** bookmarks to a
server-side profile and can pull a profile back, replacing the browser's
bookmarks (with backups — see §g).

**How to use this document:** ask the §a questionnaire **all at once, before
touching anything**, then execute §b–§f end to end without further questions.
Every decision you need is in §a; everything else has a stated default. If a
step fails, stop, report the exact error and what you already changed, and do
not improvise around the safety rules in §g.

Reference facts (do not invent features beyond these):

- Server: `node server.js`. Env: `HOST` (default `127.0.0.1`), `PORT`
  (default `3847`), `MARKBRIDGE_ALLOWED_HOSTS` (comma-separated hostnames/IPs
  merged into the Host-header + CORS allowlists; loopback always allowed),
  `MARKBRIDGE_DATA_DIR` (default `./data`), `MARKBRIDGE_TOKEN` (pin the token;
  otherwise generated at `data/token`, mode `0600`), `MARKBRIDGE_SEED=1`
  (sample profiles on first run). All `/api/*` routes require
  `Authorization: Bearer <token>` — including `GET /api/health`.
- Extension: MV3, in `extension/`. Chromium browsers use `manifest.json`;
  Firefox uses `manifest.firefox.json` (gecko id `markbridge@local.dev`,
  min Firefox 121). Popup: Backend URL + Server Token + **Connect** (requests
  the optional host permission when the URL is a non-localhost origin),
  profile select filtered by browser kind, **Push My Bookmarks (Backup)**,
  **Pull & Replace Bookmarks** (with confirm), auto-pull **off by default**
  (15-minute interval when on), a write-once original backup plus a rolling
  pre-pull backup, and pull is **refused if bookmarklets or separators are
  present**.
- CLI: `node cli/sync-file.mjs detect|push|pull|restore` with `--dry-run`,
  `--server`, `--profile`, `--browser`, `--yes`, `--force`; token via
  `MARKBRIDGE_TOKEN` (or `--token`).
- Icons: `npm run icons` regenerates `extension/icons/icon-{16,48,128}.png`
  (via `scripts/generate-icons.mjs`).
- Deployment assets: `deploy/README.md`, `deploy/markbridge.service`
  (systemd), `deploy/start-markbridge.ps1` / `.bat` (Windows),
  `deploy/com.markbridge.server.plist` (macOS launchd).

---

## (a) FRONT-LOADED DECISIONS — ask all of these at once, before touching anything

Present the numbered questions below to the human **in one message**, with the
options and the recommended default for each, plus the answer template at the
end of this section. Do not run any commands until they answer. If they say
"use defaults" for some or all, apply the recommended defaults and note which
ones you applied.

1. **Host machine & OS** — which computer runs the server, and its OS?
   Options: this computer / another named machine (always-on desktop, home
   server, Raspberry Pi, VPS…); Linux / macOS / Windows.
   *Recommended: an always-on machine the human controls; this computer if
   it's the only one or it's usually on.*
   (If the host is not the machine you have shell access to, get its
   SSH/remote access details now — you need shell on the host.)

2. **Access scope** — who can reach the server?
   Options: (i) this computer only; (ii) home LAN; (iii) Tailscale (private
   tailnet, works away from home); (iv) internet via VPS + TLS reverse proxy.
   *Recommended: Tailscale if more than one computer or any laptop/phone-adjacent
   use; this-computer-only if a single machine; LAN if Tailscale is unwanted.
   Internet only if they explicitly choose it — it requires TLS (§c.4).*

3. **Server hostname/IP for the allowlist** — the exact name/IP clients will
   put in the Backend URL (this goes into `MARKBRIDGE_ALLOWED_HOSTS`).
   Options: MagicDNS name (Tailscale, e.g. `myhost.tail1234.ts.net`), LAN
   hostname (e.g. `myhost.local`), LAN/Tailscale IP, public domain (internet
   scope), or none (loopback-only).
   *Recommended: the Tailscale MagicDNS name for Tailscale scope; a DHCP-reserved
   LAN IP or LAN hostname for LAN scope; ask them to confirm the exact string —
   a mismatch here is the #1 cause of "server rejects my browser".*

4. **Port** — options: `3847` (default) or a custom port.
   *Recommended: 3847 unless something already uses it.*

5. **Browsers per computer** — list every computer and the browsers on it
   that should sync. Supported extension browsers: Chrome, Edge, Brave, Arc,
   Vivaldi (Chromium, load-unpacked) and Firefox ≥ 121 (see signing caveat in
   §d). CLI file sync supports Chromium-family browsers only.
   *Recommended: every browser they actually use bookmarks in; note which
   computer/browser is the "source of truth" whose bookmarks seed each
   profile first.*

6. **Profile per browser + sharing** — MarkBridge stores one profile per
   browser kind by default, and the popup's profile select is filtered by
   browser kind. Ask: one profile per browser kind (e.g. all Chromes share
   the Chrome profile), or custom profiles (e.g. Work vs Personal, per-
   computer profiles)? Should any profile be shared/bound across browsers or
   computers, and if so which?
   *Recommended: one profile per browser kind, shared across computers — that
   is the normal "same bookmarks everywhere" setup. Custom profiles only if
   they name a concrete need.*

7. **Auto-sync** — auto-pull in the extension: on or off, and interval?
   *Recommended: OFF (the default) until the first manual push/pull cycle is
   verified on every browser; then optionally on at the default 15-minute
   interval. Note: auto-pull replaces local bookmarks on a timer — only
   enable it where the profile is the source of truth.*

8. **Seed sample profiles** — `MARKBRIDGE_SEED=1` on first run?
   *Recommended: No for a real setup (they'll push real bookmarks); Yes only
   for a throwaway evaluation.*

9. **Token** — generate (server creates `data/token`, mode `0600`) or supply
   their own via `MARKBRIDGE_TOKEN`?
   *Recommended: generate. Supply their own only if they already manage
   secrets somewhere and will hand you the value through a local file/env,
   never pasted into shared chat/logs.*

10. **Autostart method** — how should the server start and stay up?
    Options by OS: Linux systemd unit (`deploy/markbridge.service`);
    Windows Task Scheduler at logon/startup with restart-on-failure, or NSSM
    service (`deploy/start-markbridge.ps1`/`.bat`); macOS launchd agent
    (`deploy/com.markbridge.server.plist`); or manual start only.
    *Recommended: systemd on Linux; Task Scheduler on Windows (NSSM if it must
    run before logon); launchd agent on macOS. Manual only for evaluation.*

11. **Backup location & schedule** — where do copies of the data dir
    (database + `token`) go, and how often? Options: existing backup system
    covering the data dir / a named folder + cron/Task Scheduler copy / none.
    *Recommended: include the data dir in whatever backup already exists;
    at minimum, one manual copy after setup completes.*

12. **Bookmarklets / separators** — do any of the browsers have bookmarklets
    (`javascript:` bookmarks) or bookmark separators?
    *Why it matters: the extension refuses to pull into a browser that has
    them, to avoid destroying them. Recommended: if yes, decide now — remove/
    relocate them before first pull, or keep that browser push-only. Check
    per browser in Q5's list.*

13. **Firefox menu / mobile expectations** — if Firefox is in scope: the
    extension syncs all four roots (toolbar/bar, other, mobile, menu) on
    desktop Firefox; the Tags root is never touched. Chromium has no menu
    root, so menu bookmarks merge into Other when pulled into a Chromium
    browser (with a warning). There is no Firefox-for-Android/iOS install
    path in this setup — mobile Firefox bookmarks only sync insofar as
    Firefox's own sync carries the mobile root to desktop.
    *Recommended: confirm desktop-only Firefox + menu-merges-in-Chromium is
    acceptable before you start.*

### Answer template (give this to the human to fill in and return)

```text
1. Host machine/OS:            <machine name, OS; always-on? yes/no>
2. Access scope:               <this computer only | home LAN | Tailscale | internet+VPS>
3. Server hostname/IP:         <exact name/IP clients will use, or "loopback">
4. Port:                       <3847 or custom>
5. Computers + browsers:       <e.g. Desktop: Chrome, Firefox; Laptop: Brave>
   Source of truth:            <which computer/browser seeds first>
6. Profiles:                   <one per browser kind | custom: describe; shared/bound: describe>
7. Auto-sync:                  <off | on, interval ___ min>
8. Seed samples:               <no | yes>
9. Token:                      <generate | supply via local file/env>
10. Autostart:                 <systemd | Task Scheduler | NSSM | launchd | manual>
11. Backup:                    <location + schedule, or "existing backup covers it">
12. Bookmarklets/separators:    <none | yes in: <browsers>; plan: remove / push-only>
13. Firefox expectations:       <n/a | desktop Firefox, menu merges in Chromium OK | other: describe>
```

Once answered, restate the plan in one short paragraph (host, scope, URL
clients will use, browsers, profiles, autostart) and proceed. Do not ask
further questions unless a step fails or an answer is self-contradictory
(e.g. internet scope with no domain).

---

## (b) Preflight

Run on the host machine. Fix failures before continuing; report, don't guess.

1. **Node ≥ 22.5:**
   ```sh
   node --version    # must print v22.5.0 or newer
   ```
   If missing/too old: install current Node LTS from https://nodejs.org (or
   the OS package manager / nvm / winget `OpenJS.NodeJS.LTS` / Homebrew
   `node`), then re-check. Note the absolute path (`command -v node`;
   Windows: `where node`) — autostart configs need it.
2. **Port free** (skip if you chose a custom port — substitute it):
   ```sh
   # Linux/macOS
   ss -ltnp | grep 3847 || netstat -an | grep 3847
   # Windows PowerShell
   Get-NetTCPConnection -LocalPort 3847 -ErrorAction SilentlyContinue
   ```
   No output = free. If something is listening, identify it; do not kill an
   unknown process — report to the human or use the alternate port from §a.4
   (re-ask only if no alternate was given).
3. **Get the code** (skip if already cloned; `cd` into it either way):
   ```sh
   git clone <repo-url> markbridge
   cd markbridge
   ```
   No `npm install` — zero dependencies.
4. **Icons present:**
   ```sh
   ls extension/icons/    # expect icon-16.png icon-48.png icon-128.png
   npm run icons          # regenerate if missing/stale
   ```
5. **Scope prerequisites:**
   - Tailscale scope: Tailscale installed and logged in on host **and** each
     client; confirm the MagicDNS name: `tailscale status`.
   - LAN scope: confirm the host's LAN IP/hostname; recommend a DHCP
     reservation so it doesn't change.
   - Internet scope: domain DNS pointing at the VPS, ports 80/443 reachable
     for the TLS proxy, and the human's explicit §a.2 choice on record.

---

## (c) Server setup, per access scope

Common rules for every scope:

- **Token hygiene:** never print the token into shared logs, chat, tickets,
  or screenshots. Read `data/token` locally on the host only when needed for
  verification, and hand it to the human via a local file on their machine
  or their clipboard — tell them the file path, don't paste the value. The
  startup banner prints a pairing URL containing the token; treat server
  logs as sensitive for the same reason. In commands below, `$(cat data/token)`
  keeps the value out of your transcript; keep it that way (don't `echo` it,
  don't put it in a URL you paste anywhere).
- **Verify after start, every time** (adjust host/port to the chosen URL):
  ```sh
  # 1. No token -> 401 (auth is on)
  curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3847/api/health
  # 2. With token -> 200
  curl -s -o /dev/null -w '%{http_code}\n' \
    -H "Authorization: Bearer $(cat data/token)" \
    http://localhost:3847/api/health
  # 3. Host-header check: a foreign Host must be rejected (not 200),
  #    the allowlisted Host must pass (401 without token is a pass here —
  #    it means the Host was accepted and auth then applied)
  curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: evil.example.com' \
    http://localhost:3847/api/health
  curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: <allowlisted-name>:3847' \
    http://localhost:3847/api/health
  ```
  Expected: `401`, `200`, `403` (foreign Host rejected — if it
  returns 401 the Host check is not rejecting; investigate before
  proceeding), `401`. For non-loopback scopes also repeat check 2 from a
  client machine against the real client URL.
- If `MARKBRIDGE_TOKEN` was supplied (§a.9), use that value from its local
  file/env in place of `$(cat data/token)`; there may be no `data/token`.
- If seed was chosen (§a.8), add `MARKBRIDGE_SEED=1` to the **first** start
  only, then remove it from the autostart config.

### c.1 This computer only

```sh
# Linux/macOS
cd /path/to/markbridge && node server.js
```
```powershell
# Windows
cd C:\path\to\markbridge; node server.js
```
Defaults already bind `127.0.0.1:3847`; no env needed. Verify (checks 1–2;
check 3's allowlisted Host is `localhost`). Client URL:
`http://localhost:3847`. Then wire autostart per §a.10 (below) with the
default env, or leave manual.

### c.2 Home LAN

Both `HOST` and `MARKBRIDGE_ALLOWED_HOSTS` must be set (see
`deploy/README.md`):

```sh
# Linux/macOS — substitute the §a.3 hostname/IP (comma-separate if several)
HOST=0.0.0.0 PORT=3847 \
MARKBRIDGE_ALLOWED_HOSTS=myhost.local,192.168.1.50 \
node server.js
```
```powershell
# Windows PowerShell
$env:HOST='0.0.0.0'; $env:PORT='3847'
$env:MARKBRIDGE_ALLOWED_HOSTS='myhost.local,192.168.1.50'
node server.js
```
Binding the specific LAN IP (`HOST=192.168.1.50`) instead of `0.0.0.0` is
fine and slightly tighter. Firewall: allow inbound TCP 3847 from the LAN
subnet only (Linux/ufw, Windows Private-network prompt, macOS prompt — exact
notes in `deploy/README.md`). **Do not port-forward on the router.** Verify
locally, then from another LAN device (check 2 against
`http://<name-or-ip>:3847/api/health`). Client URL: `http://<name-or-ip>:3847`.

### c.3 Tailscale (recommended)

Tailscale running and logged in on host + clients first (§b.5). Then:

```sh
# Linux/macOS — substitute the host's MagicDNS name from `tailscale status`
HOST=0.0.0.0 PORT=3847 \
MARKBRIDGE_ALLOWED_HOSTS=myhost.tail1234.ts.net \
node server.js
```
```powershell
# Windows PowerShell
$env:HOST='0.0.0.0'; $env:PORT='3847'
$env:MARKBRIDGE_ALLOWED_HOSTS='myhost.tail1234.ts.net'
node server.js
```
Tighter variant: bind only the tailnet interface — `HOST=$(tailscale ip -4)`
— and add that IP to `MARKBRIDGE_ALLOWED_HOSTS` if clients might use it.
Firewall: allow 3847 on the Tailscale interface / from `100.64.0.0/10` only;
do not open it to the LAN unless LAN scope was also chosen. Verify locally,
then from another tailnet device against
`http://myhost.tail1234.ts.net:3847/api/health`. Client URL:
`http://myhost.tail1234.ts.net:3847`. (Plain HTTP is fine here — WireGuard
encrypts the tunnel; see `deploy/README.md`.)

### c.4 Internet / VPS (TLS reverse proxy — only on explicit §a.2 choice)

MarkBridge stays on loopback; a TLS-terminating proxy faces the internet and
must pass the original `Host` header. The public hostname goes in
`MARKBRIDGE_ALLOWED_HOSTS`:

```sh
HOST=127.0.0.1 PORT=3847 \
MARKBRIDGE_ALLOWED_HOSTS=bookmarks.example.com \
node server.js
```
Caddy (`Caddyfile`; automatic HTTPS, passes `Host` by default):
```caddyfile
bookmarks.example.com {
	reverse_proxy 127.0.0.1:3847
}
```
Firewall: 443 (and 80 for ACME) public; 3847 **not** reachable from outside.
Verify: checks 1–3 locally, then from off-box:
`curl -s -o /dev/null -w '%{http_code}\n' https://bookmarks.example.com/api/health`
→ `401`, and with the token header → `200`. Client URL:
`https://bookmarks.example.com`. Never skip TLS, never bind `0.0.0.0` for
this scope, and stop if the human hasn't explicitly chosen internet scope.

### c.5 Autostart (per §a.10) + data dir + backup

Set the same env from the chosen scope into the autostart mechanism; full
instructions and EDIT-marked assets are in `deploy/`:

- **Linux/systemd:** edit `deploy/markbridge.service` (User,
  WorkingDirectory, node path, `HOST`/`PORT`/`MARKBRIDGE_ALLOWED_HOSTS`/
  `MARKBRIDGE_DATA_DIR`), install to `/etc/systemd/system/`,
  `sudo systemctl daemon-reload && sudo systemctl enable --now markbridge`.
  Heed the unit's `ProtectHome` note if the checkout is under `/home`.
  Logs: `journalctl -u markbridge -f`.
- **Windows/Task Scheduler:** edit env in `deploy/start-markbridge.ps1`
  (or `.bat`), test-run it, then create the task per `deploy/README.md`
  (at logon and/or startup, restart on failure every 1 minute, no
  run-duration limit). **NSSM** alternative is summarized there too.
- **macOS/launchd:** edit `deploy/com.markbridge.server.plist` (node path,
  checkout path, env, log paths), copy to `~/Library/LaunchAgents/`,
  `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.markbridge.server.plist`.
  Logs: `~/Library/Logs/markbridge.log`.
- **Manual:** give the human the exact start command for their scope and
  note the server must be running for sync to work.

If a custom data dir was chosen, set `MARKBRIDGE_DATA_DIR` everywhere
(server env + backup) and make sure the service user can write it. Then set
up the §a.11 backup: copy the **whole data dir including `token`** (stop the
server first, or copy `.db` + `.db-wal` + `.db-shm` + `token` together —
SQLite WAL; see `deploy/README.md`). After autostart is wired, restart the
service once and re-run the verification checks against the real client URL.

**Profiles:** if no profiles exist yet, create them in the web UI before
configuring extensions: open the client URL, pair with the token (startup
banner URL, on the host), and create the profile(s) from §a.6 (one per
browser kind, or the custom set). The popup can only select profiles that
already exist.

---

## (d) Browser add-on, per browser

Repeat this section for **every computer × browser** from §a.5. The human
may need to click through browser UI you can't drive — give them the exact
steps below, one browser at a time, and confirm each checkpoint before
moving on. Order matters: configure the §a.5 source-of-truth browser first,
push from it, then do the others.

You need on each computer: the MarkBridge checkout (at minimum the
`extension/` folder — copy/clone the repo there), the client URL from §c,
and the token (handed over locally per §c token hygiene — never via shared
chat/logs).

### d.1 Chromium browsers — load unpacked

Same flow everywhere: open the extensions page, enable **Developer mode**,
click **Load unpacked**, select the repo's `extension/` folder (the folder
containing `manifest.json` — not the repo root). Pin the MarkBridge toolbar
icon afterwards for easy access.

| Browser | Extensions page |
|---|---|
| Chrome | `chrome://extensions` |
| Edge | `edge://extensions` |
| Brave | `brave://extensions` |
| Arc | `arc://extensions` (or `chrome://extensions`) |
| Vivaldi | `vivaldi://extensions` |

Notes: developer-mode unpacked extensions persist across restarts but the
browser may periodically warn about developer-mode extensions — that's
expected, keep it enabled. After a MarkBridge update (`git pull`), click the
extension's reload icon on this page; popup settings/backups survive.

### d.2 Firefox (≥ 121) — temporary add-on + signing caveat

Firefox uses `extension/manifest.firefox.json` (gecko id
`markbridge@local.dev`). In a **copy** of the extension folder (keep the
Chromium original intact if both are used):

```sh
cp -r extension extension-firefox
cd extension-firefox
mv manifest.json manifest.chromium.json
mv manifest.firefox.json manifest.json
```

Then in Firefox: open `about:debugging#/runtime/this-firefox` → **Load
Temporary Add-on…** → select `extension-firefox/manifest.json`.

**Signing caveat — state this to the human plainly:** a temporary add-on is
removed when Firefox restarts; they'd reload it each launch. A permanent
install requires a Mozilla-signed build (submit to AMO, even as an unlisted/
self-distributed add-on) or Firefox ESR / Developer Edition / Nightly with
unsigned add-ons allowed (`xpinstall.signatures.required=false` in
`about:config` on those builds only — release Firefox ignores it). Default
to temporary for setup/evaluation; only pursue signing/ESR if the human
chose Firefox as a daily driver in §a.5/§a.13. Sync target is the Firefox
bookmarks **toolbar** (§a.13).

### d.3 Popup configuration sequence (every browser, in this order)

1. Click the MarkBridge toolbar icon.
2. **Backend URL:** enter the client URL from §c exactly (e.g.
   `http://localhost:3847`, `http://myhost.tail1234.ts.net:3847`,
   `https://bookmarks.example.com`).
3. **Server Token:** paste the token (from the local handoff, §c).
4. **Connect.** For non-localhost URLs the browser shows a host-permission
   prompt for that origin — the human must **grant/allow** it, or sync
   cannot reach the server. Localhost URLs need no extra grant. A connect
   failure here is almost always: server down, wrong URL, hostname missing
   from `MARKBRIDGE_ALLOWED_HOSTS`, or token mismatch — check in that order
   (re-run §c verification from that computer).
5. **This Browser's Profile:** select the §a.6 profile for this browser
   (list is filtered by browser kind; if it's empty, create profiles in the
   web UI first — §c.5 — then reopen the popup).
6. **PUSH FIRST:** click **Push My Bookmarks (Backup)** before any pull, on
   every browser, no exceptions (§g). This uploads this browser's current
   bookmarks to its profile and establishes the safety backups.
7. **Verify backups:** in the popup, confirm **Original backup** shows a
   timestamp/count (write-once — the pre-MarkBridge state) and the push
   succeeded (**Last action**). Also confirm a server-side snapshot exists:
   the profile in the web UI shows the pushed bookmark count/version.
8. Only now, if this browser should adopt another profile's bookmarks:
   bind/select that profile per §a.6 and click **Pull & Replace
   Bookmarks**, reading the confirm dialog before accepting. Pull is
   refused if bookmarklets/separators are present (§a.12) — if refused,
   stop and follow the §a.12 plan; do not work around it. After a pull,
   **Pre-pull backup** in the popup should show the just-replaced state.
9. **Auto-pull:** leave OFF unless §a.7 said on **and** steps 6–8 verified
   cleanly on this browser; then enable it (default 15-minute interval, or
   the §a.7 interval).

Repeat d.1/d.2 + d.3 per computer/browser. For shared profiles (§a.6), the
source-of-truth browser pushes first; other browsers push their own state to
their own profile first (step 6), then pull the shared profile (step 8).

---

## (e) CLI alternative (Chromium file sync, no extension)

For headless machines, scripted sync, or browsers where the extension isn't
wanted. Chromium-family only; Firefox is extension-only. Run from the repo:

```sh
export MARKBRIDGE_TOKEN="$(cat /path/to/data/token)"   # or the supplied token; never echo it

node cli/sync-file.mjs detect
# Lists detected Chromium Bookmarks files. If the target browser isn't
# detected, pass --file /path/to/Bookmarks explicitly — the CLI refuses to
# guess a different browser's file.

node cli/sync-file.mjs push --profile <id> --browser chrome \
  --server http://myhost.tail1234.ts.net:3847
node cli/sync-file.mjs pull --profile <id> --browser chrome \
  --server http://myhost.tail1234.ts.net:3847 --dry-run   # always dry-run first
node cli/sync-file.mjs pull --profile <id> --browser chrome \
  --server http://myhost.tail1234.ts.net:3847             # confirms interactively
node cli/sync-file.mjs restore --browser chrome           # restore a CLI backup
```

Flags: `--server <url>` (default `http://localhost:3847`), `--profile <id>`,
`--browser chrome|edge|brave|vivaldi|arc|chromium`, `--file <path>`,
`--dry-run` (show counts/target, write nothing), `--yes` (skip confirmation
— only after a dry-run you've verified), `--force` (override empty-tree and
running-browser refusals — §g: effectively never), `--token <token>`
(prefer the env var; a flag value lands in shell history/process lists).
`node cli/sync-file.mjs --help` is authoritative.

Rules: **fully close the browser before pull/restore** (the CLI refuses
while it's running, and editing a live Bookmarks file corrupts/loses data);
push before pull, same as the extension; dry-run before every real pull;
never `--force` an empty tree over a real profile.

---

## (f) Smoke-test checklist, rollback & uninstall

### Smoke test (all must pass; report results to the human)

- [ ] **Health:** `GET /api/health` → `401` without token, `200` with token,
      from the host **and** from each client computer via the real client
      URL; foreign `Host` header rejected (§c checks).
- [ ] **Push from browser A** (source of truth): popup shows Original backup
      set, Last action = push success; web UI profile count matches A's
      bookmark count.
- [ ] **Pull to browser B** (or a test profile/browser): B pushed first,
      then pulled A's/shared profile; B's bookmarks bar now matches the
      profile; popup Pre-pull backup is set.
- [ ] **Restore pre-pull:** on B, **Restore Pre-Pull Backup** brings back
      B's pre-pull bookmarks; then pull again to return to the synced state
      (or leave restored, per human's preference — say which).
- [ ] **Restart persistence:** restart the server (service restart or
      Ctrl+C + start command); health checks pass again and profiles/
      counts are unchanged. Reopen a popup and Connect — settings retained.
- [ ] **Autostart reboot test (optional but recommended):** reboot the host
      (or log out/in for launchd/Task-Scheduler-at-logon), confirm the
      server comes up unaided and health checks pass. Skip only if the
      human declines the reboot; note it as untested.
- [ ] **Backup taken:** one data-dir copy exists at the §a.11 location,
      token included.

### Rollback / uninstall

1. **Bookmarks back:** in each extension popup, **Restore Original Backup**
   returns that browser to its pre-MarkBridge bookmarks (or Restore
   Pre-Pull Backup for the last pull). CLI users: `restore` command (§e),
   browser closed. Do this **before** removing the extension — the backups
   live in extension storage.
2. **Remove extension:** extensions page → Remove (Chromium); Firefox
   temporary add-on vanishes on restart, or remove via `about:addons`.
3. **Stop the server / autostart:**
   - Linux: `sudo systemctl disable --now markbridge` (+ remove the unit).
   - Windows: delete/disable the Task Scheduler task, or
     `nssm stop MarkBridge && nssm remove MarkBridge confirm`.
   - macOS: `launchctl bootout gui/$(id -u)/com.markbridge.server` + delete
     the plist.
   - Manual: Ctrl+C.
4. **Data dir:** keep it by default (profiles, snapshots, token — deleting
   it is the only irreversible step). Delete only on the human's explicit
   instruction, after confirming backups of bookmarks exist elsewhere.
   Rotating the token instead of uninstalling: delete `data/token` (or
   change `MARKBRIDGE_TOKEN`), restart, re-pair clients (`deploy/README.md`).

---

## (g) Safety rules — non-negotiable

1. **Never pull before push.** Every browser pushes its current bookmarks
   first (extension step d.3.6 / CLI push), establishing the original backup
   and a server snapshot, before any pull replaces anything.
2. **Never force empty.** If a push/pull would empty a profile or a browser,
   stop and investigate. `--force` / confirm-through-empty is only for a
   human who explicitly says they want that profile/browser emptied.
3. **Confirm destructive actions** with the human before executing: first
   pull into a browser, restoring over current bookmarks, deleting the data
   dir, rotating the token (breaks all paired clients until re-paired).
4. **No internet exposure without TLS + explicit decision.** Plain HTTP is
   for loopback/LAN/Tailscale only. Internet scope requires the §c.4 reverse
   proxy, loopback bind, and the human's explicit §a.2 choice. Never
   port-forward 3847.
5. **Token hygiene.** Never print/paste the token (or the startup pairing
   URL) into shared logs, chat, or tickets. Read `data/token` locally,
   hand it over via local file/clipboard, prefer `MARKBRIDGE_TOKEN` env over
   `--token` flags. Treat server logs as containing the token.
6. **Don't edit a bookmarks file while its browser is running** (CLI pull/
   restore, manual edits). Fully close the browser first; heed the CLI's
   running-browser refusal instead of `--force`-ing past it.
7. **Respect pull refusals.** Bookmarklets/separators present ⇒ pull refused
   by design. Follow the §a.12 plan; don't delete the human's bookmarklets
   to make the error go away without their explicit say-so.
8. **Allowlist exactly.** `MARKBRIDGE_ALLOWED_HOSTS` gets the §a.3 names/IPs
   and nothing broader; if a client can't connect, fix the exact string —
   don't widen the allowlist or bind beyond the chosen scope to make it work.
9. **Backups before surgery.** Data-dir copy before updates, token rotation,
   or data-dir moves; extension Original backup verified before first pull.
10. **Report honestly.** State what you configured, what verified, and what
    you did not test (e.g. reboot test skipped, Firefox temporary-only).
    A failed check is a stop-and-report, not a workaround.
