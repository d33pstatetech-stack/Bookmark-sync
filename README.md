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

## Loading the Browser Add-on

### Chrome / Edge / Brave / Arc / Vivaldi
1. Open `chrome://extensions` (or the equivalent), enable **Developer mode**.
2. Click **Load unpacked** and select `markbridge/extension`.
3. Open the MarkBridge popup, enter the server URL (default `http://localhost:3847`)
   **and the access token** printed at server startup, click **Connect**, select this
   browser's profile, then **Push My Bookmarks** first (captures your original backup)
   before ever pulling.

> Note: the extension icon PNGs (`extension/icons/`) are binary files; if you obtained
> this repo through a text-only channel they may be missing — drop in any 16/48/128px
> PNGs with those names, or remove the `icons` block from the manifests.

### Firefox
Copy `extension/manifest.firefox.json` over `manifest.json`, or load via
`about:debugging#/runtime/this-firefox` → **Load Temporary Add-on**.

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
