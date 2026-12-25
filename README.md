# MarkBridge — Cross-Browser Native Bookmark Sync

MarkBridge syncs, organizes, visualizes, and restores **native browser bookmarks** across Chrome, Firefox, Edge, Brave, Arc, and Vivaldi.

It updates your browser's **actual bookmarks bar** (not a separate plugin popup) using two complementary sync mechanisms:

1. **MarkBridge MV3 Browser Add-on (`extension/`)** — Uses the native `bookmarks` API to read, back up, and directly replace the real bookmarks bar & folders in Chrome, Edge, Brave, Arc, and Firefox while the browser is running.
2. **Direct Native Bookmark File CLI (`cli/sync-file.mjs`)** — Atomically backs up (`.bak`) and replaces Chromium's literal `Bookmarks` JSON file on disk (with exact MD5 checksum recomputation) when the browser is closed.

Both connect to the **MarkBridge Backend & Web UI (`server.js` + `public/`)** powered by built-in Node.js 22 `node:sqlite`. Zero `npm install` required.

---

## Quick Start

```bash
cd markbridge
node server.js
```

Open **http://localhost:3847** in your browser.

On first launch, MarkBridge seeds sample profiles (`Chrome — Work`, `Firefox — Personal`, `Edge — Research`, and a custom `Daily Driver` profile) with original backup snapshots so you can immediately explore every feature.

---

## Features

- **Profiles & Sync (`Profiles` tab)**
  - Dedicated profile per browser with immutable **Original Backup** snapshots so original bookmarks can always be restored.
  - **Sync Binding** selector: point any browser profile to pull either its own original backup OR any custom profile (or mirror another browser).
  - Native file **Import** & **Export** for Chromium `Bookmarks` JSON, Firefox JSON Backup, Netscape `bookmarks.html`, and MarkBridge JSON.
  - Live Sync Activity log.
- **Profile Builder (`Profile Builder` tab)**
  - Tri-state **checkmark picker** (with indeterminate folder checkboxes) to pull bookmarks from one or all browser profiles into a custom profile.
  - Create **folders and nested subfolders** at any depth, rename, edit, reorder, or drag & drop rows.
  - Undo/Redo stack + Save + Export + Push-to-Browser binding.
  - Toggle between **2-Pane Builder** and **Split + Live Mockup**.
- **Interactive Browser Mockup (`Browser Mockup` tab)**
  - Realistic chrome skins for **Chrome**, **Firefox**, **Edge**, and **Arc**.
  - Toggle **Bookmarks Bar**, **Sidebar**, or **Both**, plus Auto / Light / Dark chrome themes.
  - **Drag and drop** bookmarks and folders across the horizontal bar, click folders to open dropdown menus and drag items into/out of subfolders, or drag across nested sidebar trees.
  - Automatic overflow chevron (`»`) preview when items exceed the bar width.
- **Bookmark Browser (`All Bookmarks` tab)**
  - View all bookmarks across every browser profile with URL deduplication and source browser badges.
  - Automatic topic/category tagging (`Development`, `Design`, `AI & Data`, `Productivity`, `News & Reading`, `Reference`, `Media`, `Finance`, `Shopping`, `Social`, `General`) with inline editing.
  - Sort by **Category/Topic**, **Title A–Z / Z–A**, **Domain**, **Recently Added**, or **Most Browsers** with smooth animated reordering.
  - Group **By Topic**, **By Domain**, or **Flat**, and bulk-add checked bookmarks directly into any custom profile folder.

---

## Loading the Browser Add-on

### Chrome / Edge / Brave / Arc
1. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `markbridge/extension`.
4. Open the MarkBridge popup, enter your server URL (default `http://localhost:3847`), click **Connect**, select this browser's profile, and click **Push My Bookmarks** (saves your original backup) or **Pull & Replace Bookmarks Bar**.

### Firefox
1. Copy `extension/manifest.firefox.json` over `manifest.json` (or load via `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on**).

---

## Direct Native File Replacement CLI

```bash
# Detect local Chromium Bookmarks files
node cli/sync-file.mjs detect

# Push current browser file into its dedicated backup profile
node cli/sync-file.mjs push --server http://localhost:3847 --profile prof_chrome_work

# Preview replacement without modifying disk
node cli/sync-file.mjs pull --server http://localhost:3847 --profile prof_chrome_work --dry-run

# Atomically back up and replace the browser's Bookmarks file (close browser first!)
node cli/sync-file.mjs pull --server http://localhost:3847 --profile prof_chrome_work
```

> **Note:** While Chromium-based browsers are running, they keep bookmarks in memory and rewrite the `Bookmarks` file on exit. Use the **browser add-on** for live syncing while browsing, and the **CLI** when the browser is closed.
