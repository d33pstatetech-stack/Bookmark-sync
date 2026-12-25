# MarkBridge — Cross-Browser Native Bookmark Sync

MarkBridge syncs, organizes, visualizes, and restores **native browser bookmarks** across
Chrome, Firefox, Edge, Brave, Arc, and Vivaldi (Chromium-family browsers via the extension
or file CLI; Firefox via its add-on manifest).

It updates your browser's **actual bookmarks bar** (not a separate plugin popup) using two
complementary sync mechanisms:

1. **MarkBridge MV3 Browser Add-on (`extension/`)** — Uses the native `bookmarks` API to
   read, back up, and directly replace the real bookmarks bar & folders while the browser runs.
2. **Direct Native Bookmark File CLI (`cli/sync-file.mjs`)** — Backs up (timestamped
   `.markbridge.bak`) and replaces Chromium's literal `Bookmarks` JSON file on disk
   (with MD5 checksum recomputation) when the browser is closed.

Both connect to the **MarkBridge Backend & Web UI (`server.js` + `public/`)** powered by
built-in Node.js `node:sqlite`. Zero `npm install` required. Requires **Node >= 22.5**.

---

## Quick Start

```bash
cd markbridge
node server.js
```

The server binds **127.0.0.1 only** by default (override with `HOST=...` at your own risk)
and prints a pairing URL containing your access token:

```
MarkBridge server running at http://127.0.0.1:3847/?token=<your-token>
```

Open that URL once — the web UI stores the token and strips it from the address bar.
Every `/api/*` request requires `Authorization: Bearer <token>`. The token is generated on
first run and stored at `data/token` (mode `0600`); set `MARKBRIDGE_TOKEN` to choose your
own, and `MARKBRIDGE_DATA_DIR` to relocate the data directory. Treat the token like a
password: anyone with it (and network access to the server) can read and overwrite every
bookmark profile.

Sample profiles are **not** created by default. Set `MARKBRIDGE_SEED=1` on first run to
seed clearly-labeled `[Sample]` profiles for exploring the UI; they are never pre-bound
to a browser profile.

## Safety model

- **Original backup (write-once):** the first sanity-passing push from a browser profile
  snapshots its tree as the profile's Original Backup on the server; the extension likewise
  keeps a write-once `originalBackupTree` locally. Neither is ever overwritten by later
  syncs. Deleting a profile that has an original requires explicit confirmation.
- **Rolling backups:** the extension snapshots the current bar before every pull/restore
  (`prePullBackupTree`); the server keeps the original plus up to 15 rolling snapshots.
- **Auto-pull cannot destroy local edits:** it skips when the server version is unchanged
  and when your local bookmarks have diverged from the last pulled tree.
- **Staged replace:** pulls build the new tree in a staging folder, then swap; failures
  roll back from the pre-pull snapshot and report created/skipped counts honestly.
- **Empty/garbage protection:** pushes/imports that parse to zero bookmarks are rejected
  when the profile is non-empty, unless explicitly forced.
- **Bookmarklets & separators:** the server only stores `http:`/`https:`/`ftp:` URLs, so
  pulls are **refused** (with an explanation) if your browser contains bookmarklets or
  separators that would otherwise be silently deleted. Remove or export them first.
- **Roots:** Bar, Other, Mobile, and Menu are all synced. Chromium has no Menu root, so
  Menu bookmarks merge into Other in Chromium exports/pulls (with a warning); Firefox
  keeps Menu separate. Firefox's Tags root is never touched.

## Features

- **Profiles & Sync (`Profiles` tab)** — per-browser profiles, sync binding (pull own
  backup or any custom profile), native file Import/Export (Chromium `Bookmarks` JSON,
  Firefox JSON backup, Netscape `bookmarks.html`, MarkBridge JSON), sync activity log.
- **Profile Builder** — tri-state checkmark picker across profiles, nested folders,
  drag & drop, undo/redo with saved-state tracking, unsaved-changes guards.
- **Browser Mockup** — Chrome/Firefox/Edge/Arc skins, bar/sidebar layouts, drag & drop,
  overflow preview. (Other/Mobile/Menu show as sidebar sections and count chips;
  all roots are fully editable in the Builder.)
- **All Bookmarks** — cross-profile view with URL deduplication, topic tagging,
  grouping/sorting, bulk-add into profile folders. Editing/deleting a deduped card
  affects only the named profile's copy.

## Hosting (home network / Tailscale / VPS)

MarkBridge is designed to run on **your own always-on machine at home**, reached
over your LAN or — recommended — **Tailscale**, so your bookmarks never live on
someone else's server and nothing is exposed to the internet. A VPS works too,
but only behind a TLS reverse proxy (see below).

By default the server binds `127.0.0.1` and only accepts `localhost` /
`127.0.0.1` / `[::1]` in the `Host` header (DNS-rebinding protection). For
LAN/Tailscale access you must set **both**:

```bash
HOST=0.0.0.0 \
MARKBRIDGE_ALLOWED_HOSTS=myserver.tail1234.ts.net,192.168.1.50 \
node server.js
```

- `HOST=0.0.0.0` listens on all interfaces (or bind one specific LAN/Tailscale IP).
- `MARKBRIDGE_ALLOWED_HOSTS` is a comma-separated allowlist of the exact
  hostnames/IPs clients will use (your Tailscale MagicDNS name and/or LAN IP).
  It extends both the `Host` check and the CORS origin allowlist. No wildcards;
  anything not listed gets `403`.
- The bearer token is still required on every `/api/*` request. On non-loopback
  binds the token is **not** printed to the log — read it from `data/token`.
- Plain HTTP + token is the accepted model on a trusted LAN or inside Tailscale
  (Tailscale encrypts transport itself). **Never expose the port directly to
  the internet**: the token and your bookmarks would cross it in cleartext.
  Internet/VPS hosting requires a TLS reverse proxy (e.g. Caddy) in front, with
  the public hostname in `MARKBRIDGE_ALLOWED_HOSTS`.

Full guides: **[deploy/README.md](deploy/README.md)** (systemd / Windows /
launchd autostart, Tailscale, Caddy/TLS, firewall, backup, updating) and
**[AGENT-SETUP.md](AGENT-SETUP.md)** (end-to-end setup instructions written for
an AI agent, with all decisions front-loaded as a Q&A).

## Loading the Browser Add-on

Full per-browser walkthrough (including popup configuration and the
push-first sequence): [AGENT-SETUP.md](AGENT-SETUP.md#d-browser-add-on-per-browser).

### Chrome / Edge / Brave / Arc / Vivaldi
1. Open `chrome://extensions` (or the equivalent), enable **Developer mode**.
2. Click **Load unpacked** and select `markbridge/extension`.
3. Open the MarkBridge popup, enter the server URL (default `http://localhost:3847`;
   for LAN/Tailscale use e.g. `http://myserver.tail1234.ts.net:3847`) **and the
   access token** (printed at startup for loopback binds; otherwise in
   `data/token` on the server), click **Connect** — for non-localhost URLs the
   browser will prompt to grant the extension access to that host; approve it —
   select this browser's profile, then **Push My Bookmarks** first (captures
   your original backup) before ever pulling. Auto-pull is **off** by default.

> Note: the extension icon PNGs (`extension/icons/`) are binary files; if you
> obtained this repo through a text-only channel they may be missing, and the
> browser will refuse to load the extension without them. Regenerate with
> `npm run icons` (zero-dependency; writes `icon-16/48/128.png`).

### Firefox
Load via `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** →
select `extension/manifest.firefox.json`. Temporary add-ons are removed when
Firefox restarts; a permanent install requires Mozilla (AMO) signing — see
[AGENT-SETUP.md](AGENT-SETUP.md#d-browser-add-on-per-browser).

## Direct Native File Replacement CLI

```bash
export MARKBRIDGE_TOKEN=<token from server startup>

# Detect local Chromium Bookmarks files
node cli/sync-file.mjs detect

# Push current browser file into its dedicated backup profile
node cli/sync-file.mjs push --server http://localhost:3847 --profile prof_chrome_work

# Preview replacement without modifying disk (shows counts + target path)
node cli/sync-file.mjs pull --server http://localhost:3847 --profile prof_chrome_work --dry-run

# Back up and replace the browser's Bookmarks file (close the browser first!)
node cli/sync-file.mjs pull --server http://localhost:3847 --profile prof_chrome_work

# Restore the newest .markbridge.bak (or a specific backup path)
node cli/sync-file.mjs restore --browser chrome
```

The CLI fails hard on an unmatched `--browser` (no guessing), shows profile/counts/path
and asks for confirmation before writing (`--yes` to skip), refuses while the browser
appears to be running (SingletonLock check; `--force` overrides), writes via a unique
temp file + fsync + rename preserving file mode, and rotates backups (newest 10 kept).

> **Note:** While Chromium-based browsers are running, they keep bookmarks in memory and
> rewrite the `Bookmarks` file on exit. Use the **browser add-on** for live syncing while
> browsing, and the **CLI** when the browser is closed.

## Tests

```bash
npm test   # node:test — formats round-trips, checksum vector, URL allowlist,
           # tree moves, and a live server auth/CORS/empty/version-conflict suite
```
