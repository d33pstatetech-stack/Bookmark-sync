#!/usr/bin/env node
/**
 * MarkBridge Direct Native Bookmark File Sync CLI
 *
 * Directly reads, backs up, and atomically replaces Chromium's native `Bookmarks` JSON file
 * (Chrome, Edge, Brave, Chromium, Vivaldi, Arc) so bookmarks load straight into the browser bar.
 *
 * Usage:
 *   node cli/sync-file.mjs detect
 *   node cli/sync-file.mjs push --server http://localhost:3847 --profile <id> [--file /path/to/Bookmarks]
 *   node cli/sync-file.mjs pull --server http://localhost:3847 --profile <id> [--file /path/to/Bookmarks] [--dry-run]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function parseArgs(argv) {
  const cmd = argv[2] || 'help';
  const flags = {};
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return { cmd, flags };
}

function candidateBookmarkPaths() {
  const home = os.homedir();
  const platform = os.platform();
  const candidates = [];

  if (platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support');
    candidates.push(
      { browser: 'chrome', file: path.join(base, 'Google', 'Chrome', 'Default', 'Bookmarks') },
      { browser: 'edge', file: path.join(base, 'Microsoft Edge', 'Default', 'Bookmarks') },
      { browser: 'brave', file: path.join(base, 'BraveSoftware', 'Brave-Browser', 'Default', 'Bookmarks') },
      { browser: 'vivaldi', file: path.join(base, 'Vivaldi', 'Default', 'Bookmarks') },
      { browser: 'arc', file: path.join(base, 'Arc', 'User Data', 'Default', 'Bookmarks') },
      { browser: 'chromium', file: path.join(base, 'Chromium', 'Default', 'Bookmarks') }
    );
  } else if (platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    candidates.push(
      { browser: 'chrome', file: path.join(local, 'Google', 'Chrome', 'User Data', 'Default', 'Bookmarks') },
      { browser: 'edge', file: path.join(local, 'Microsoft', 'Edge', 'User Data', 'Default', 'Bookmarks') },
      { browser: 'brave', file: path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default', 'Bookmarks') },
      { browser: 'vivaldi', file: path.join(local, 'Vivaldi', 'User Data', 'Default', 'Bookmarks') },
      { browser: 'chromium', file: path.join(local, 'Chromium', 'User Data', 'Default', 'Bookmarks') }
    );
  } else {
    const cfg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    candidates.push(
      { browser: 'chrome', file: path.join(cfg, 'google-chrome', 'Default', 'Bookmarks') },
      { browser: 'edge', file: path.join(cfg, 'microsoft-edge', 'Default', 'Bookmarks') },
      { browser: 'brave', file: path.join(cfg, 'BraveSoftware', 'Brave-Browser', 'Default', 'Bookmarks') },
      { browser: 'vivaldi', file: path.join(cfg, 'vivaldi', 'Default', 'Bookmarks') },
      { browser: 'chromium', file: path.join(cfg, 'chromium', 'Default', 'Bookmarks') }
    );
  }

  return candidates;
}

function detectExistingFiles() {
  return candidateBookmarkPaths().filter((c) => fs.existsSync(c.file));
}

function resolveTargetFile(flags) {
  if (flags.file) return path.resolve(String(flags.file));
  const detected = detectExistingFiles();
  if (flags.browser) {
    const match = detected.find((d) => d.browser === String(flags.browser).toLowerCase());
    if (match) return match.file;
  }
  return detected[0]?.file || null;
}

function backupFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${filePath}.${stamp}.markbridge.bak`;
  fs.copyFileSync(filePath, backupPath);
  return backupPath;
}

async function cmdDetect() {
  const found = detectExistingFiles();
  if (!found.length) {
    console.log('No local Chromium Bookmarks files detected in default locations.');
    console.log('Tip: pass --file /path/to/Bookmarks explicitly to push or pull.');
    return;
  }
  console.log('Detected native browser Bookmarks files:');
  for (const item of found) {
    const stat = fs.statSync(item.file);
    console.log(`  [${item.browser}] ${item.file} (${stat.size} bytes, modified ${stat.mtime.toISOString()})`);
  }
}

async function cmdPush(flags) {
  const server = String(flags.server || 'http://localhost:3847').replace(/\/+$/, '');
  const profileId = flags.profile;
  if (!profileId) throw new Error('Missing --profile <profileId>');

  const filePath = resolveTargetFile(flags);
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('Could not find Bookmarks file. Pass --file /path/to/Bookmarks.');
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const res = await fetch(`${server}/api/profiles/${encodeURIComponent(profileId)}/sync/push`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-MarkBridge-Source': 'cli',
    },
    body: JSON.stringify({ bookmarks: JSON.parse(raw), format: 'chromium', source: 'cli' }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);

  console.log(`Pushed ${filePath} -> "${data.profile.name}"`);
  console.log(`  Synced: ${data.profile.bookmarkCount} bookmarks, ${data.profile.folderCount} folders (v${data.profile.version})`);
}

async function cmdPull(flags) {
  const server = String(flags.server || 'http://localhost:3847').replace(/\/+$/, '');
  const profileId = flags.profile;
  if (!profileId) throw new Error('Missing --profile <profileId>');

  const filePath = resolveTargetFile(flags);
  if (!filePath) {
    throw new Error('Could not determine target Bookmarks file path. Pass --file /path/to/Bookmarks.');
  }

  const dryRun = Boolean(flags['dry-run']);
  const query = `format=chromium${dryRun ? '&dryRun=1' : ''}`;
  const res = await fetch(`${server}/api/profiles/${encodeURIComponent(profileId)}/sync/pull?${query}`, {
    headers: { 'X-MarkBridge-Source': 'cli' },
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Server returned HTTP ${res.status}: ${errText}`);
  }

  const chromiumJson = await res.json();
  const formatted = JSON.stringify(chromiumJson, null, 3) + '\n';

  if (dryRun) {
    console.log(`[dry-run] Would write ${formatted.length} bytes to ${filePath} (checksum: ${chromiumJson.checksum})`);
    return;
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const backupPath = backupFile(filePath);
  const tmpPath = `${filePath}.markbridge.tmp`;
  fs.writeFileSync(tmpPath, formatted, 'utf8');
  fs.renameSync(tmpPath, filePath);

  console.log(`Replaced native Bookmarks file: ${filePath}`);
  console.log(`  Checksum: ${chromiumJson.checksum}`);
  if (backupPath) console.log(`  Safety backup saved: ${backupPath}`);
  console.log('  Tip: Make sure the browser is fully closed before replacing so it loads the new file cleanly.');
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv);
  if (cmd === 'detect') return cmdDetect();
  if (cmd === 'push') return cmdPush(flags);
  if (cmd === 'pull') return cmdPull(flags);

  console.log(`MarkBridge Direct Native Bookmark File Sync CLI

Commands:
  detect                                             Find local Chromium Bookmarks files
  push --server <url> --profile <id> [--file <path>] Upload native file to its browser profile
  pull --server <url> --profile <id> [--file <path>] Back up & replace native file from bound profile
       [--dry-run]                                   Preview without modifying disk`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
