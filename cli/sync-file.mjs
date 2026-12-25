#!/usr/bin/env node
/**
 * MarkBridge Direct Native Bookmark File Sync CLI
 *
 * Directly reads, backs up, and atomically replaces Chromium's native `Bookmarks` JSON file
 * (Chrome, Edge, Brave, Chromium, Vivaldi, Arc) so bookmarks load straight into the browser bar.
 *
 * Safety: the target file is never guessed (an unmatched --browser fails hard),
 * the server response is validated and counted before anything is written,
 * a running browser (SingletonLock/SingletonSocket) blocks replacement,
 * pull/restore require interactive confirmation unless --yes, writes are
 * tmp-file + fsync + rename with a timestamped .bak (newest 10 kept).
 *
 * Usage:
 *   node cli/sync-file.mjs detect
 *   node cli/sync-file.mjs push    --profile <id> [--browser chrome | --file /path/to/Bookmarks]
 *   node cli/sync-file.mjs pull    --profile <id> [--browser chrome | --file /path/to/Bookmarks] [--dry-run] [--yes]
 *   node cli/sync-file.mjs restore [backupPath]   [--browser chrome | --file /path/to/Bookmarks] [--dry-run] [--yes]
 *
 * Auth: --token <token> or the MARKBRIDGE_TOKEN environment variable.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { randomBytes } from 'node:crypto';

const BOOLEAN_FLAGS = new Set(['dry-run', 'yes', 'force', 'force-file', 'help']);
const VALUE_FLAGS = new Set([
  'server', 'profile', 'file', 'browser', 'token', 'expected-version', 'restore',
]);
const MAX_BACKUPS = 10;

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1);
      if (BOOLEAN_FLAGS.has(key)) {
        if (inlineValue !== undefined) throw new Error(`Flag --${key} does not take a value.`);
        flags[key] = true;
      } else if (VALUE_FLAGS.has(key)) {
        if (inlineValue !== undefined) {
          flags[key] = inlineValue;
        } else if (key === 'restore') {
          // --restore [backupPath]: value optional.
          const next = argv[i + 1];
          if (next && !next.startsWith('--')) { flags[key] = next; i++; }
          else flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (!next || next.startsWith('--')) throw new Error(`Flag --${key} requires a value.`);
          flags[key] = next;
          i++;
        }
      } else {
        throw new Error(`Unknown flag --${key}. Run with --help for usage.`);
      }
    } else {
      positionals.push(arg);
    }
  }
  let cmd = positionals[0] || 'help';
  // `pull --restore [path]` / bare `--restore [path]` mean the restore command.
  if (flags.restore !== undefined && cmd !== 'restore') {
    if (cmd !== 'help' && cmd !== 'pull') {
      throw new Error(`--restore cannot be combined with the "${cmd}" command.`);
    }
    cmd = 'restore';
    if (typeof flags.restore === 'string') positionals.splice(1, 0, flags.restore);
  }
  return { cmd, flags, positionals };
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

function describeDetected(detected) {
  if (!detected.length) return '  (none detected in default locations)';
  return detected.map((d) => `  [${d.browser}] ${d.file}`).join('\n');
}

/**
 * Resolve the target Bookmarks file. NEVER falls back to a different
 * browser than the one requested.
 */
function resolveTargetFile(flags) {
  if (flags.file) {
    const filePath = path.resolve(String(flags.file));
    if (path.basename(filePath) !== 'Bookmarks' && !flags['force-file']) {
      throw new Error(
        `Refusing to use --file ${filePath}: the file name is not "Bookmarks". ` +
        'Pass the real Chromium Bookmarks file, or add --force-file if you really mean it.'
      );
    }
    if (flags.browser) {
      console.error(`Warning: both --file and --browser given; using --file ${filePath} and ignoring --browser ${flags.browser}.`);
    }
    return filePath;
  }
  const detected = detectExistingFiles();
  if (flags.browser) {
    const wanted = String(flags.browser).toLowerCase();
    const match = detected.find((d) => d.browser === wanted);
    if (!match) {
      throw new Error(
        `No Bookmarks file detected for --browser ${wanted}. Detected:\n${describeDetected(detected)}\n` +
        'Refusing to fall back to a different browser. Pass --file /path/to/Bookmarks explicitly.'
      );
    }
    return match.file;
  }
  if (detected.length === 1) return detected[0].file;
  if (detected.length === 0) {
    throw new Error(
      'No local Chromium Bookmarks files detected in default locations. ' +
      'Pass --file /path/to/Bookmarks explicitly.'
    );
  }
  throw new Error(
    `Multiple Bookmarks files detected; refusing to guess which browser to modify:\n${describeDetected(detected)}\n` +
    'Pass --browser <name> or --file /path/to/Bookmarks.'
  );
}

// ---------------------------------------------------------------------------
// Chromium Bookmarks file validation + counting
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function countChromiumNode(node, counts) {
  if (!isPlainObject(node)) return;
  if (node.type === 'url' || typeof node.url === 'string') {
    counts.bookmarks++;
    return;
  }
  if (Array.isArray(node.children)) {
    counts.folders++;
    for (const child of node.children) countChromiumNode(child, counts);
  }
}

/** Returns { total: {bookmarks,folders}, perRoot: {rootName: counts} }. */
function countChromiumFile(data) {
  const perRoot = {};
  const total = { bookmarks: 0, folders: 0 };
  for (const [rootName, rootNode] of Object.entries(data?.roots || {})) {
    const counts = { bookmarks: 0, folders: 0 };
    for (const child of rootNode?.children || []) countChromiumNode(child, counts);
    perRoot[rootName] = counts;
    total.bookmarks += counts.bookmarks;
    total.folders += counts.folders;
  }
  return { total, perRoot };
}

function validateChromiumShape(data, { requireChecksum = true, what = 'Bookmarks data' } = {}) {
  if (!isPlainObject(data)) throw new Error(`${what} is not a JSON object.`);
  if (!isPlainObject(data.roots)) throw new Error(`${what} has no "roots" object; refusing to use it.`);
  if (!isPlainObject(data.roots.bookmark_bar)) {
    throw new Error(`${what} has no roots.bookmark_bar object; refusing to use it.`);
  }
  for (const [rootName, rootNode] of Object.entries(data.roots)) {
    if (!isPlainObject(rootNode)) throw new Error(`${what}: roots.${rootName} is not an object.`);
  }
  if (requireChecksum && (typeof data.checksum !== 'string' || !data.checksum)) {
    throw new Error(`${what} has no checksum string; refusing to write a file Chromium may distrust.`);
  }
}

function formatCounts(counts) {
  const roots = Object.entries(counts.perRoot)
    .map(([name, c]) => `${name}: ${c.bookmarks}`)
    .join(', ');
  return `${counts.total.bookmarks} bookmarks, ${counts.total.folders} folders (${roots})`;
}

function readLocalCounts(filePath) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    validateChromiumShape(data, { requireChecksum: false, what: `Existing file ${filePath}` });
    return countChromiumFile(data);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Running-browser check + confirmation
// ---------------------------------------------------------------------------

function pathExistsLstat(p) {
  try {
    fs.lstatSync(p); // lstat: a dangling SingletonLock symlink still counts
    return true;
  } catch {
    return false;
  }
}

/**
 * Chromium keeps SingletonLock/SingletonSocket in the user-data dir (the
 * parent of the profile dir containing Bookmarks); check both levels.
 */
function findBrowserLocks(filePath) {
  const profileDir = path.dirname(filePath);
  const dirs = [profileDir, path.dirname(profileDir)];
  const found = [];
  for (const dir of dirs) {
    for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile']) {
      const candidate = path.join(dir, name);
      if (pathExistsLstat(candidate)) found.push(candidate);
    }
  }
  return found;
}

function assertBrowserClosed(filePath, flags, action) {
  const locks = findBrowserLocks(filePath);
  if (!locks.length) return;
  const detail = `Browser appears to be running (found ${locks.join(', ')}). ` +
    `Replacing the Bookmarks file while the browser is open usually gets overwritten on exit.`;
  if (!flags.force) {
    throw new Error(`${detail} Fully close the browser first, then re-run ${action} (or pass --force to override).`);
  }
  console.error(`Warning: ${detail} Proceeding anyway because --force was given.`);
}

async function confirmOrAbort(flags, question) {
  if (flags.yes) return;
  if (!process.stdin.isTTY) {
    throw new Error(
      'Refusing to continue without confirmation: stdin is not a terminal. ' +
      'Re-run interactively, or pass --yes if you have verified the target above.'
    );
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    if (!/^(y|yes)$/i.test(answer.trim())) {
      throw new Error('Aborted by user; nothing was written.');
    }
  } finally {
    rl.close();
  }
}

// ---------------------------------------------------------------------------
// Atomic write + backup rotation
// ---------------------------------------------------------------------------

function backupPattern(filePath) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const prefix = `${base}.`;
  const suffix = '.markbridge.bak';
  return { dir, prefix, suffix };
}

function listBackups(filePath) {
  const { dir, prefix, suffix } = backupPattern(filePath);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(prefix) && n.endsWith(suffix))
    .map((n) => {
      const full = path.join(dir, n);
      let mtime = 0;
      try { mtime = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
      return { path: full, name: n, mtime };
    })
    // Timestamped names sort chronologically; mtime breaks ties.
    .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : b.mtime - a.mtime));
}

function rotateBackups(filePath, { keepPath = null } = {}) {
  const backups = listBackups(filePath);
  let kept = 0;
  for (const backup of backups) {
    if (keepPath && path.resolve(backup.path) === path.resolve(keepPath)) {
      kept++;
      continue;
    }
    kept++;
    if (kept > MAX_BACKUPS) {
      try { fs.unlinkSync(backup.path); } catch { /* best effort */ }
    }
  }
}

function createBackup(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let backupPath = `${filePath}.${stamp}.markbridge.bak`;
  // Avoid clobbering a backup from the same millisecond.
  for (let i = 1; fs.existsSync(backupPath); i++) {
    backupPath = `${filePath}.${stamp}-${i}.markbridge.bak`;
  }
  fs.copyFileSync(filePath, backupPath);
  const fd = fs.openSync(backupPath, 'r');
  try { fs.fsyncSync(fd); } catch { /* best effort */ } finally { fs.closeSync(fd); }
  return backupPath;
}

function fsyncDirBestEffort(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Directory fsync is unsupported on some platforms (e.g. Windows).
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

/**
 * Back up the current file (timestamped .bak), then replace it atomically:
 * unique tmp file opened O_EXCL, fsync, rename, fsync directory.
 * Preserves the original file's permission mode.
 */
function atomicReplace(filePath, content, { keepBackupPath = null } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  let mode = 0o600;
  try {
    mode = fs.statSync(filePath).mode & 0o7777;
  } catch { /* new file: default 0600 */ }

  const backupPath = createBackup(filePath);

  let tmpPath = null;
  let fd = null;
  for (let attempt = 0; attempt < 10 && fd === null; attempt++) {
    tmpPath = `${filePath}.markbridge.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fd = fs.openSync(tmpPath, 'wx', mode); // O_EXCL: never reuse a tmp name
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  if (fd === null) throw new Error(`Could not create a unique temp file next to ${filePath}.`);

  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    try { fs.chmodSync(tmpPath, mode); } catch { /* mode from open is enough */ }
    fs.renameSync(tmpPath, filePath);
    tmpPath = null;
    fsyncDirBestEffort(dir);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (tmpPath) { try { fs.unlinkSync(tmpPath); } catch { /* ignore */ } }
  }

  rotateBackups(filePath, { keepPath: keepBackupPath });
  return { backupPath };
}

// ---------------------------------------------------------------------------
// Server API (bearer token on every call)
// ---------------------------------------------------------------------------

function serverBase(flags) {
  const raw = String(flags.server || 'http://localhost:3847').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid --server URL "${flags.server}". Use http://localhost:3847 or similar.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`--server URL must start with http:// or https:// (got ${parsed.protocol}//).`);
  }
  return raw;
}

function authToken(flags) {
  return String(flags.token || process.env.MARKBRIDGE_TOKEN || '').trim();
}

async function apiFetch(flags, pathAndQuery, { method = 'GET', body } = {}) {
  const server = serverBase(flags);
  const token = authToken(flags);
  const headers = { 'X-MarkBridge-Source': 'cli' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(`${server}${pathAndQuery}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new Error(`Could not reach MarkBridge server at ${server}: ${err?.message || err}`);
  }

  const text = await res.text().catch(() => '');
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { /* non-JSON body */ }
  }

  if (!res.ok) {
    const serverError = data?.error || text.slice(0, 200) || `HTTP ${res.status}`;
    if (res.status === 401) {
      throw new Error(
        `Unauthorized (401) — check token: pass --token <token> or set the MARKBRIDGE_TOKEN ` +
        `environment variable to the token printed by the MarkBridge server. (${serverError})`
      );
    }
    if (res.status === 409 && data?.code === 'VERSION_CONFLICT') {
      throw new Error(
        `Version conflict: the server profile is at version ${data.currentVersion ?? '?'}, ` +
        `not the expected version. Re-pull/re-check, or pass --force to overwrite. (${serverError})`
      );
    }
    if (res.status === 422 && data?.code === 'EMPTY_TREE') {
      throw new Error(
        `Server refused an empty bookmark tree (${serverError}). Pass --force only if you really mean to empty the profile.`
      );
    }
    throw new Error(`Server returned HTTP ${res.status}: ${serverError}`);
  }
  if (!isPlainObject(data)) {
    throw new Error(`Server returned a non-JSON or non-object response for ${pathAndQuery}.`);
  }
  // Surface MarkBridge meta headers (served profile/version for raw-format pulls,
  // whose body is the native file and carries no profile metadata of its own).
  data._meta = {
    version: res.headers.get('x-markbridge-version'),
    servedProfileId: res.headers.get('x-markbridge-served-profile-id'),
    servedProfileName: res.headers.get('x-markbridge-served-profile-name'),
  };
  return data;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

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
    const locks = findBrowserLocks(item.file);
    console.log(
      `  [${item.browser}] ${item.file} (${stat.size} bytes, modified ${stat.mtime.toISOString()})` +
      (locks.length ? '  [browser appears to be RUNNING]' : '')
    );
  }
}

async function cmdPush(flags) {
  const profileId = flags.profile;
  if (!profileId) throw new Error('Missing --profile <profileId>');

  const filePath = resolveTargetFile(flags);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Bookmarks file not found: ${filePath}. Pass --file /path/to/Bookmarks.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`Could not parse ${filePath} as JSON: ${err.message}`);
  }
  validateChromiumShape(parsed, { requireChecksum: false, what: `Bookmarks file ${filePath}` });
  const counts = countChromiumFile(parsed);
  if (counts.total.bookmarks === 0 && !flags.force) {
    throw new Error(
      `${filePath} contains 0 bookmarks; refusing to push an empty tree over the server profile. ` +
      'Pass --force only if you really mean to empty it.'
    );
  }

  let expectedVersion;
  if (flags['expected-version'] !== undefined) {
    expectedVersion = Number(flags['expected-version']);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      throw new Error(`--expected-version must be a non-negative integer (got "${flags['expected-version']}").`);
    }
  }

  console.log(`Push: ${filePath}`);
  console.log(`  Local: ${formatCounts(counts)}`);
  console.log(`  To profile: ${profileId} on ${serverBase(flags)}`);
  if (flags['dry-run']) {
    console.log('[dry-run] Nothing uploaded.');
    return;
  }

  const body = { bookmarks: parsed, format: 'chromium', source: 'cli' };
  if (expectedVersion !== undefined && !flags.force) body.expectedVersion = expectedVersion;
  if (flags.force) body.force = true;

  const data = await apiFetch(flags, `/api/profiles/${encodeURIComponent(profileId)}/sync/push`, {
    method: 'POST',
    body,
  });

  const profile = data.profile || {};
  console.log(`Pushed ${filePath} -> "${profile.name || profileId}"`);
  const bookmarkCount = profile.bookmarkCount ?? profile.counts?.total ?? counts.total.bookmarks;
  const folderCount = profile.folderCount ?? profile.counts?.folders ?? counts.total.folders;
  const version = data.version ?? profile.version;
  console.log(`  Synced: ${bookmarkCount} bookmarks, ${folderCount} folders${version != null ? ` (v${version})` : ''}`);
}

async function cmdPull(flags) {
  const profileId = flags.profile;
  if (!profileId) throw new Error('Missing --profile <profileId>');

  const filePath = resolveTargetFile(flags);
  const dryRun = Boolean(flags['dry-run']);

  // Fetch and validate BEFORE touching disk or asking for confirmation.
  const data = await apiFetch(
    flags,
    `/api/profiles/${encodeURIComponent(profileId)}/sync/pull?format=chromium`
  );
  // Accept either the raw Chromium file or a wrapper carrying it.
  const chromiumJson = isPlainObject(data.roots)
    ? data
    : (data.chromium || data.bookmarks || data.file || data.data || null);
  if (!isPlainObject(chromiumJson)) {
    throw new Error(
      'Server pull response did not contain a Chromium Bookmarks file (no roots object). ' +
      'Nothing was written. Check that the server supports ?format=chromium.'
    );
  }
  validateChromiumShape(chromiumJson, { requireChecksum: true, what: 'Server pull response' });
  const counts = countChromiumFile(chromiumJson);
  if (counts.total.bookmarks === 0 && !flags.force) {
    throw new Error(
      'Server profile contains 0 bookmarks; refusing to replace the local Bookmarks file with an empty tree. ' +
      'Pass --force only if you really mean to empty this browser.'
    );
  }

  const version = data._meta?.version ?? data.servedVersion ?? null; // not chromiumJson.version (file format)
  let servedName = data.servedProfileName || data.profile?.name || null;
  if (!servedName && data._meta?.servedProfileName) {
    try { servedName = decodeURIComponent(data._meta.servedProfileName); } catch { servedName = data._meta.servedProfileName; }
  }
  const existingCounts = fs.existsSync(filePath) ? readLocalCounts(filePath) : null;

  console.log(`Pull: profile ${profileId}${servedName ? ` (served: "${servedName}")` : ''} from ${serverBase(flags)}`);
  if (version != null) console.log(`  Server version: ${version}`);
  console.log(`  Incoming: ${formatCounts(counts)} (checksum: ${chromiumJson.checksum})`);
  console.log(`  Target file: ${filePath}`);
  console.log(existingCounts
    ? `  Current file: ${formatCounts(existingCounts)} (will be backed up to a timestamped .bak first)`
    : '  Current file: does not exist yet or is unreadable (will be created)');

  if (dryRun) {
    const locks = findBrowserLocks(filePath);
    if (locks.length) {
      console.log(`  Warning: browser appears to be running (${locks.join(', ')}); a real pull would refuse unless --force.`);
    }
    console.log('[dry-run] Nothing written.');
    return;
  }

  assertBrowserClosed(filePath, flags, 'pull');
  await confirmOrAbort(
    flags,
    `Replace ${filePath} with ${counts.total.bookmarks} bookmarks from "${servedName || profileId}"?`
  );

  const formatted = JSON.stringify(chromiumJson, null, 3) + '\n';
  const { backupPath } = atomicReplace(filePath, formatted);

  console.log(`Replaced native Bookmarks file: ${filePath}`);
  console.log(`  ${formatCounts(counts)} (checksum: ${chromiumJson.checksum})`);
  if (backupPath) console.log(`  Safety backup saved: ${backupPath} (newest ${MAX_BACKUPS} kept)`);

  // Best-effort completion report; the replace already succeeded.
  try {
    await apiFetch(flags, `/api/profiles/${encodeURIComponent(profileId)}/sync/pull-complete`, {
      method: 'POST',
      body: { version, created: counts.total.bookmarks, skipped: 0 },
    });
  } catch (err) {
    console.error(`Warning: pull-complete report failed (ignored): ${err.message}`);
  }
}

async function cmdRestore(flags, positionals) {
  const filePath = resolveTargetFile(flags);
  const dryRun = Boolean(flags['dry-run']);

  let backupPath = positionals[1] ? path.resolve(positionals[1]) : null;
  if (!backupPath) {
    const backups = listBackups(filePath);
    if (!backups.length) {
      throw new Error(
        `No .markbridge.bak backups found next to ${filePath}. ` +
        'Pass a backup path explicitly: restore /path/to/Bookmarks.<timestamp>.markbridge.bak'
      );
    }
    backupPath = backups[0].path;
  }
  if (!fs.existsSync(backupPath)) {
    throw new Error(`Backup file not found: ${backupPath}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  } catch (err) {
    throw new Error(`Could not parse backup ${backupPath} as JSON: ${err.message}`);
  }
  validateChromiumShape(parsed, {
    requireChecksum: !flags.force,
    what: `Backup ${backupPath}`,
  });
  const counts = countChromiumFile(parsed);
  const existingCounts = fs.existsSync(filePath) ? readLocalCounts(filePath) : null;

  console.log(`Restore: ${backupPath}`);
  console.log(`  Backup contents: ${formatCounts(counts)}`);
  console.log(`  Target file: ${filePath}`);
  console.log(existingCounts
    ? `  Current file: ${formatCounts(existingCounts)} (will be backed up to a timestamped .bak first)`
    : '  Current file: does not exist yet or is unreadable (will be created)');

  if (dryRun) {
    console.log('[dry-run] Nothing written.');
    return;
  }

  assertBrowserClosed(filePath, flags, 'restore');
  await confirmOrAbort(
    flags,
    `Restore ${counts.total.bookmarks} bookmarks from ${backupPath} over ${filePath}?`
  );

  const content = fs.readFileSync(backupPath, 'utf8');
  const { backupPath: safetyBackup } = atomicReplace(filePath, content, { keepBackupPath: backupPath });

  console.log(`Restored Bookmarks file: ${filePath}`);
  console.log(`  From backup: ${backupPath} (${formatCounts(counts)})`);
  if (safetyBackup) console.log(`  Previous file backed up to: ${safetyBackup} (newest ${MAX_BACKUPS} kept)`);
}

function printHelp() {
  console.log(`MarkBridge Direct Native Bookmark File Sync CLI

Commands:
  detect                                             Find local Chromium Bookmarks files
  push --profile <id> [options]                      Upload native file to its browser profile
  pull --profile <id> [options]                      Back up & replace native file from bound profile
  restore [backupPath] [options]                     Restore newest .markbridge.bak (or the given backup)

Options:
  --server <url>           MarkBridge server (default http://localhost:3847)
  --token <token>          Server bearer token (or set MARKBRIDGE_TOKEN)
  --browser <name>         chrome|edge|brave|vivaldi|arc|chromium (must match a detected file)
  --file <path>            Explicit Bookmarks file (basename must be "Bookmarks")
  --force-file             Allow --file whose basename is not "Bookmarks"
  --dry-run                Show counts and target path; write/upload nothing
  --yes                    Skip the interactive confirmation (pull/restore)
  --force                  Override empty-tree and running-browser refusals
  --expected-version <n>   Push only if the server profile is at version n

Examples:
  MARKBRIDGE_TOKEN=... node cli/sync-file.mjs pull --profile abc123 --browser chrome --dry-run
  node cli/sync-file.mjs restore --browser chrome --yes`);
}

async function main() {
  const { cmd, flags, positionals } = parseArgs(process.argv);
  if (flags.help || cmd === 'help') return printHelp();
  if (cmd === 'detect') return cmdDetect();
  if (cmd === 'push') return cmdPush(flags);
  if (cmd === 'pull') return cmdPull(flags);
  if (cmd === 'restore') return cmdRestore(flags, positionals);
  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
