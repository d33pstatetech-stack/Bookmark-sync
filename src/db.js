import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_DESCRIPTION,
  MAX_TITLE,
  ROOTS,
  countTree,
  emptyTree,
  flattenTree,
  genId,
  isPlainObject,
  isValidGuid,
  normalizeTree,
  sanitizeTags,
  sanitizeUrl,
} from './formats.js';
import { inferCategory } from './categorizer.js';

export const DATA_DIR = path.resolve(process.env.MARKBRIDGE_DATA_DIR || path.join(process.cwd(), 'data'));
const DB_PATH = path.join(DATA_DIR, 'markbridge.db');
const TOKEN_PATH = path.join(DATA_DIR, 'token');

export const MAX_PROFILES = 200;
export const MAX_ROLLING_SNAPSHOTS = 15;
export const MAX_SYNC_EVENTS = 500;

export class DbError extends Error {
  constructor(message, code, status = 400, extra = {}) {
    super(message);
    this.name = 'DbError';
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

let db;

export function ensureDataDir() {
  const existed = fs.existsSync(DATA_DIR);
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  if (!existed) {
    try { fs.chmodSync(DATA_DIR, 0o700); } catch { /* best effort */ }
  }
  return DATA_DIR;
}

function chmodBestEffort(file, mode) {
  try { fs.chmodSync(file, mode); } catch { /* best effort */ }
}

/**
 * Auth token: MARKBRIDGE_TOKEN env wins; otherwise a generated 32-byte hex
 * token persisted at <dataDir>/token with mode 0600.
 */
export function getOrCreateAuthToken() {
  const fromEnv = process.env.MARKBRIDGE_TOKEN;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  ensureDataDir();
  try {
    const existing = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(existing)) {
      chmodBestEffort(TOKEN_PATH, 0o600);
      return existing;
    }
  } catch { /* no token file yet */ }
  const token = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(TOKEN_PATH, `${token}\n`, { mode: 0o600, flag: 'wx' });
    chmodBestEffort(TOKEN_PATH, 0o600);
    return token;
  } catch {
    // Lost a race with another process, or file held garbage: re-read,
    // and only overwrite if it still is not a valid token.
    try {
      const existing = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(existing)) return existing;
    } catch { /* fall through */ }
    fs.writeFileSync(TOKEN_PATH, `${token}\n`, { mode: 0o600 });
    chmodBestEffort(TOKEN_PATH, 0o600);
    return token;
  }
}

export function getDb() {
  if (db) return db;
  ensureDataDir();
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  initSchema(db);
  seedIfEmpty(db);
  for (const suffix of ['', '-wal', '-shm']) chmodBestEffort(DB_PATH + suffix, 0o600);
  return db;
}

function withTransaction(database, fn) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    database.exec('COMMIT');
    return result;
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

function initSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('browser', 'custom')),
      browser_kind TEXT NOT NULL DEFAULT 'chrome',
      description TEXT NOT NULL DEFAULT '',
      source_path TEXT NOT NULL DEFAULT '',
      sync_target_profile_id TEXT,
      tree_json TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      last_synced_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT 'manual',
      is_original INTEGER NOT NULL DEFAULT 0,
      tree_json TEXT NOT NULL,
      bookmark_count INTEGER NOT NULL DEFAULT 0,
      folder_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_events (
      id TEXT PRIMARY KEY,
      profile_id TEXT,
      profile_name TEXT,
      action TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'webui',
      summary TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_snapshots_profile ON snapshots(profile_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sync_events_time ON sync_events(created_at DESC);
  `);

  // Cached counts so list/health never parse trees.
  const columns = database.prepare('PRAGMA table_info(profiles)').all().map((c) => c.name);
  if (!columns.includes('bookmark_count')) database.exec('ALTER TABLE profiles ADD COLUMN bookmark_count INTEGER');
  if (!columns.includes('folder_count')) database.exec('ALTER TABLE profiles ADD COLUMN folder_count INTEGER');
  const uncounted = database.prepare(
    'SELECT id, tree_json FROM profiles WHERE bookmark_count IS NULL OR folder_count IS NULL'
  ).all();
  const setCounts = database.prepare('UPDATE profiles SET bookmark_count = ?, folder_count = ? WHERE id = ?');
  for (const row of uncounted) {
    let counts = { bookmarks: 0, folders: 0 };
    try { counts = countTree(JSON.parse(row.tree_json || '{}')); } catch { /* keep zeros */ }
    setCounts.run(counts.bookmarks, counts.folders, row.id);
  }

  // At most one original snapshot per profile: demote extras (keeping the
  // earliest) from legacy DBs, then enforce with a partial unique index.
  database.exec(`
    UPDATE snapshots SET is_original = 0
    WHERE is_original = 1 AND id NOT IN (
      SELECT id FROM snapshots s
      WHERE s.is_original = 1
        AND NOT EXISTS (
          SELECT 1 FROM snapshots earlier
          WHERE earlier.profile_id = s.profile_id AND earlier.is_original = 1
            AND (earlier.created_at < s.created_at
              OR (earlier.created_at = s.created_at AND earlier.id < s.id))
        )
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_snapshots_one_original
      ON snapshots(profile_id) WHERE is_original = 1;
  `);
}

function makeBookmark(id, title, url, category, tags = [], daysAgo = 5) {
  return {
    id,
    type: 'bookmark',
    title,
    url,
    category: category || inferCategory(url, title),
    tags,
    dateAdded: Date.now() - daysAgo * 86400000,
  };
}

function makeFolder(id, title, children = [], daysAgo = 10) {
  return {
    id,
    type: 'folder',
    title,
    children,
    dateAdded: Date.now() - daysAgo * 86400000,
  };
}

function seedIfEmpty(database) {
  // Sample data is opt-in only, clearly labeled, and never pre-bound to a
  // sync target (a first pull must never replace a real bar with samples).
  if (process.env.MARKBRIDGE_SEED !== '1') return;
  const row = database.prepare('SELECT COUNT(*) AS cnt FROM profiles').get();
  if (row.cnt > 0) return;

  const now = Date.now();
  const chromeTree = {
    bar: [
      makeFolder('ch_f_dev', 'Engineering', [
        makeBookmark('ch_b_gh', 'GitHub', 'https://github.com', 'Development', ['code', 'git'], 30),
        makeBookmark('ch_b_mdn', 'MDN Web Docs', 'https://developer.mozilla.org/en-US/', 'Development', ['docs', 'web'], 28),
        makeBookmark('ch_b_caniuse', 'Can I Use', 'https://caniuse.com', 'Development', ['css', 'compat'], 24),
        makeFolder('ch_f_cloud', 'Cloud & Infra', [
          makeBookmark('ch_b_cf', 'Cloudflare Dashboard', 'https://dash.cloudflare.com', 'Development', ['dns', 'edge'], 20),
          makeBookmark('ch_b_vercel', 'Vercel Deployments', 'https://vercel.com/dashboard', 'Development', ['hosting'], 19),
          makeBookmark('ch_b_supa', 'Supabase Studio', 'https://supabase.com/dashboard', 'Development', ['db', 'postgres'], 14),
        ], 21),
        makeBookmark('ch_b_chrome', 'Chrome Extensions Docs', 'https://developer.chrome.com/docs/extensions/', 'Development', ['mv3'], 12),
      ], 35),
      makeFolder('ch_f_work', 'Work Suite', [
        makeBookmark('ch_b_linear', 'Linear Issues', 'https://linear.app', 'Productivity', ['sprint'], 18),
        makeBookmark('ch_b_notion', 'Notion Wiki', 'https://www.notion.so', 'Productivity', ['docs'], 17),
        makeBookmark('ch_b_cal', 'Google Calendar', 'https://calendar.google.com', 'Productivity', ['schedule'], 15),
        makeBookmark('ch_b_slack', 'Slack Web', 'https://app.slack.com', 'Productivity', ['chat'], 10),
      ], 32),
      makeBookmark('ch_b_mail', 'Gmail', 'https://mail.google.com', 'Productivity', ['email'], 40),
      makeBookmark('ch_b_figma', 'Figma', 'https://www.figma.com', 'Design', ['ui', 'collab'], 11),
      makeBookmark('ch_b_stripe', 'Stripe Dashboard', 'https://dashboard.stripe.com', 'Finance', ['billing'], 7),
    ],
    other: [
      makeBookmark('ch_b_hn', 'Hacker News', 'https://news.ycombinator.com', 'News & Reading', ['tech'], 6),
      makeBookmark('ch_b_sqlite', 'SQLite Documentation', 'https://www.sqlite.org/docs.html', 'Development', ['db'], 9),
    ],
    mobile: [],
    menu: [],
  };

  const firefoxTree = {
    bar: [
      makeFolder('ff_f_read', 'Reading List', [
        makeBookmark('ff_b_verge', 'The Verge', 'https://www.theverge.com', 'News & Reading', ['tech'], 22),
        makeBookmark('ff_b_ars', 'Ars Technica', 'https://arstechnica.com', 'News & Reading', ['science'], 16),
        makeBookmark('ff_b_hn', 'Hacker News', 'https://news.ycombinator.com', 'News & Reading', ['tech'], 13),
        makeBookmark('ff_b_lobsters', 'Lobsters', 'https://lobste.rs', 'News & Reading', ['systems'], 8),
        makeBookmark('ff_b_smashing', 'Smashing Magazine', 'https://www.smashingmagazine.com', 'News & Reading', ['web'], 5),
      ], 26),
      makeFolder('ff_f_design', 'Design Lab', [
        makeBookmark('ff_b_oklch', 'OKLCH Color Picker', 'https://oklch.com', 'Design', ['color'], 14),
        makeBookmark('ff_b_lucide', 'Lucide Icons', 'https://lucide.dev', 'Design', ['icons', 'svg'], 12),
        makeBookmark('ff_b_fonts', 'Google Fonts', 'https://fonts.google.com', 'Design', ['typography'], 10),
        makeBookmark('ff_b_mobbin', 'Mobbin Patterns', 'https://mobbin.com', 'Design', ['ux', 'inspiration'], 4),
      ], 19),
      makeBookmark('ff_b_yt', 'YouTube', 'https://www.youtube.com', 'Media', ['video'], 29),
      makeBookmark('ff_b_spotify', 'Spotify Web', 'https://open.spotify.com', 'Media', ['music'], 21),
      makeBookmark('ff_b_reddit', 'Reddit', 'https://www.reddit.com', 'Social', ['forums'], 15),
    ],
    other: [
      makeBookmark('ff_b_wiki', 'Wikipedia', 'https://en.wikipedia.org', 'Reference', ['encyclopedia'], 45),
      makeBookmark('ff_b_bw', 'Bitwarden Vault', 'https://vault.bitwarden.com', 'Productivity', ['security'], 18),
      makeBookmark('ff_b_pat', 'Patagonia', 'https://www.patagonia.com', 'Shopping', ['outdoor'], 3),
    ],
    mobile: [],
    menu: [],
  };

  const edgeTree = {
    bar: [
      makeFolder('ed_f_ai', 'AI & Research', [
        makeBookmark('ed_b_arxiv', 'arXiv cs.LG', 'https://arxiv.org/list/cs.LG/recent', 'AI & Data', ['papers'], 14),
        makeBookmark('ed_b_hf', 'Hugging Face Hub', 'https://huggingface.co', 'AI & Data', ['models'], 12),
        makeBookmark('ed_b_aistudio', 'Google AI Studio', 'https://aistudio.google.com', 'AI & Data', ['gemini'], 6),
        makeBookmark('ed_b_kaggle', 'Kaggle Datasets', 'https://www.kaggle.com/datasets', 'AI & Data', ['data'], 9),
        makeFolder('ed_f_specs', 'Web Standards', [
          makeBookmark('ed_b_whatwg', 'HTML Living Standard', 'https://html.spec.whatwg.org', 'Reference', ['spec'], 33),
          makeBookmark('ed_b_w3c', 'W3C Specifications', 'https://www.w3.org/TR/', 'Reference', ['spec'], 30),
          makeBookmark('ed_b_webdev', 'web.dev', 'https://web.dev', 'Development', ['perf', 'cwv'], 7),
        ], 25),
      ], 20),
      makeBookmark('ed_b_gh', 'GitHub', 'https://github.com', 'Development', ['code'], 18),
      makeBookmark('ed_b_excal', 'Excalidraw', 'https://excalidraw.com', 'Productivity', ['diagram'], 8),
      makeBookmark('ed_b_archive', 'Internet Archive', 'https://archive.org', 'Reference', ['archive'], 42),
    ],
    other: [
      makeBookmark('ed_b_wise', 'Wise Transfers', 'https://wise.com', 'Finance', ['banking'], 11),
      makeBookmark('ed_b_wire', 'Wirecutter Reviews', 'https://www.nytimes.com/wirecutter/', 'Shopping', ['reviews'], 4),
    ],
    mobile: [],
    menu: [],
  };

  const customDailyTree = {
    bar: [
      makeFolder('cu_f_build', 'Build', [
        makeBookmark('cu_b_gh', 'GitHub', 'https://github.com', 'Development', ['code', 'git'], 3),
        makeBookmark('cu_b_mdn', 'MDN Web Docs', 'https://developer.mozilla.org/en-US/', 'Development', ['docs'], 3),
        makeBookmark('cu_b_webdev', 'web.dev', 'https://web.dev', 'Development', ['perf'], 2),
        makeFolder('cu_f_ai', 'AI Tools', [
          makeBookmark('cu_b_aistudio', 'Google AI Studio', 'https://aistudio.google.com', 'AI & Data', ['gemini'], 1),
          makeBookmark('cu_b_hf', 'Hugging Face Hub', 'https://huggingface.co', 'AI & Data', ['models'], 1),
        ], 2),
      ], 4),
      makeFolder('cu_f_design', 'Design', [
        makeBookmark('cu_b_figma', 'Figma', 'https://www.figma.com', 'Design', ['ui'], 3),
        makeBookmark('cu_b_oklch', 'OKLCH Color Picker', 'https://oklch.com', 'Design', ['color'], 2),
        makeBookmark('cu_b_lucide', 'Lucide Icons', 'https://lucide.dev', 'Design', ['icons'], 2),
      ], 4),
      makeBookmark('cu_b_linear', 'Linear Issues', 'https://linear.app', 'Productivity', ['sprint'], 3),
      makeBookmark('cu_b_mail', 'Gmail', 'https://mail.google.com', 'Productivity', ['email'], 3),
      makeBookmark('cu_b_hn', 'Hacker News', 'https://news.ycombinator.com', 'News & Reading', ['tech'], 2),
      makeBookmark('cu_b_excal', 'Excalidraw', 'https://excalidraw.com', 'Productivity', ['diagram'], 1),
    ],
    other: [
      makeBookmark('cu_b_wiki', 'Wikipedia', 'https://en.wikipedia.org', 'Reference', ['encyclopedia'], 2),
    ],
    mobile: [],
    menu: [],
  };
  const profiles = [
    {
      id: 'prof_chrome_work',
      name: '[Sample] Chrome — Work',
      type: 'browser',
      browser_kind: 'chrome',
      description: 'Sample profile. Primary workstation browser synced via MV3 extension.',
      tree: chromeTree,
    },
    {
      id: 'prof_firefox_personal',
      name: '[Sample] Firefox — Personal',
      type: 'browser',
      browser_kind: 'firefox',
      description: 'Sample profile. Home browsing profile with reading list and media links.',
      tree: firefoxTree,
    },
    {
      id: 'prof_edge_research',
      name: '[Sample] Edge — Research',
      type: 'browser',
      browser_kind: 'edge',
      description: 'Sample profile. Research & standards reading profile synced from laptop.',
      tree: edgeTree,
    },
    {
      id: 'prof_custom_daily',
      name: '[Sample] Daily Driver',
      type: 'custom',
      browser_kind: 'custom',
      description: 'Sample profile. Curated cross-browser toolbar combining work, design, and AI tools.',
      tree: customDailyTree,
    },
  ];

  withTransaction(database, () => {
    const insertProfile = database.prepare(`
      INSERT INTO profiles (
        id, name, type, browser_kind, description, source_path,
        sync_target_profile_id, tree_json, version, last_synced_at, created_at, updated_at,
        bookmark_count, folder_count
      ) VALUES (?, ?, ?, ?, ?, '', NULL, ?, 1, NULL, ?, ?, ?, ?)
    `);
    const insertSnap = database.prepare(`
      INSERT INTO snapshots (
        id, profile_id, label, reason, is_original, tree_json, bookmark_count, folder_count, created_at
      ) VALUES (?, ?, 'Initial Sample Save', 'manual', 0, ?, ?, ?, ?)
    `);
    for (const p of profiles) {
      const json = JSON.stringify(p.tree);
      const counts = countTree(p.tree);
      insertProfile.run(p.id, p.name, p.type, p.browser_kind, p.description, json, now, now,
        counts.bookmarks, counts.folders);
      insertSnap.run(genId('snap'), p.id, json, counts.bookmarks, counts.folders, now);
    }
    logEvent(null, null, 'seed', 'webui', 'Seeded sample profiles (MARKBRIDGE_SEED=1).');
  });
}

function parseStoredTree(row) {
  try {
    return normalizeTree(JSON.parse(row.tree_json || '{"bar":[],"other":[],"mobile":[],"menu":[]}'));
  } catch {
    return emptyTree();
  }
}

function rowCounts(row) {
  if (Number.isFinite(row.bookmark_count) && Number.isFinite(row.folder_count)) {
    return { bookmarks: row.bookmark_count, folders: row.folder_count };
  }
  try {
    return countTree(JSON.parse(row.tree_json || '{}'));
  } catch {
    return { bookmarks: 0, folders: 0 };
  }
}

function rowToProfileSummary(row, snapCount = 0, originalSnapId = null, targetName = null, includeSourcePath = false) {
  const counts = rowCounts(row);
  const summary = {
    id: row.id,
    name: row.name,
    type: row.type,
    browserKind: row.browser_kind,
    description: row.description,
    syncTargetProfileId: row.sync_target_profile_id || null,
    syncTargetProfileName: targetName,
    version: row.version,
    bookmarkCount: counts.bookmarks,
    folderCount: counts.folders,
    snapshotCount: snapCount,
    originalSnapshotId: originalSnapId,
    lastSyncedAt: row.last_synced_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  // sourcePath is a local filesystem path: only the single-profile GET
  // exposes it, never list/summary responses.
  if (includeSourcePath) summary.sourcePath = row.source_path;
  return summary;
}

export function listProfiles() {
  const database = getDb();
  const rows = database.prepare(
    "SELECT * FROM profiles ORDER BY CASE type WHEN 'browser' THEN 0 ELSE 1 END, created_at ASC"
  ).all();
  const nameMap = new Map(rows.map((r) => [r.id, r.name]));
  const snapStats = database.prepare(`
    SELECT profile_id, COUNT(*) AS cnt,
           MAX(CASE WHEN is_original = 1 THEN id ELSE NULL END) AS orig_id
    FROM snapshots GROUP BY profile_id
  `).all();
  const snapMap = new Map(snapStats.map((s) => [s.profile_id, s]));

  return rows.map((row) => {
    const stat = snapMap.get(row.id);
    const targetName = row.sync_target_profile_id ? nameMap.get(row.sync_target_profile_id) || null : null;
    return rowToProfileSummary(row, stat?.cnt || 0, stat?.orig_id || null, targetName);
  });
}

export function profileExists(id) {
  return Boolean(getDb().prepare('SELECT id FROM profiles WHERE id = ?').get(id));
}

export function getProfile(id) {
  const database = getDb();
  const row = database.prepare('SELECT * FROM profiles WHERE id = ?').get(id);
  if (!row) return null;
  const stat = database.prepare(`
    SELECT COUNT(*) AS cnt,
           MAX(CASE WHEN is_original = 1 THEN id ELSE NULL END) AS orig_id
    FROM snapshots WHERE profile_id = ?
  `).get(id);
  let targetName = null;
  if (row.sync_target_profile_id) {
    const t = database.prepare('SELECT name FROM profiles WHERE id = ?').get(row.sync_target_profile_id);
    targetName = t?.name || null;
  }
  return {
    ...rowToProfileSummary(row, stat?.cnt || 0, stat?.orig_id || null, targetName, true),
    tree: parseStoredTree(row),
  };
}

export function getHealthStats() {
  const database = getDb();
  const row = database.prepare(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN type = 'browser' THEN 1 ELSE 0 END) AS browsers,
           SUM(CASE WHEN type = 'custom' THEN 1 ELSE 0 END) AS customs,
           COALESCE(SUM(bookmark_count), 0) AS bookmarks
    FROM profiles
  `).get();
  return {
    profileCount: row.total || 0,
    browserProfileCount: row.browsers || 0,
    customProfileCount: row.customs || 0,
    totalBookmarkCount: row.bookmarks || 0,
  };
}

function cleanProfileName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new DbError('Profile name is required.', 'INVALID_NAME');
  }
  if (name.length > MAX_TITLE) throw new DbError(`Profile name exceeds ${MAX_TITLE} characters.`, 'INVALID_NAME');
  return name.trim();
}

function cleanOptionalString(value, max, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new DbError(`${field} must be a string.`, 'INVALID_FIELD');
  if (value.length > max) throw new DbError(`${field} exceeds ${max} characters.`, 'INVALID_FIELD');
  return value;
}

export function createProfile({ name, type = 'custom', browserKind = 'custom', description = '', sourcePath = '', tree = null } = {}) {
  const database = getDb();
  const cleanName = cleanProfileName(name);
  if (type !== 'browser' && type !== 'custom') {
    throw new DbError('Profile type must be "browser" or "custom".', 'INVALID_FIELD');
  }
  const cleanKind = cleanOptionalString(browserKind, 50, 'browserKind').toLowerCase()
    || (type === 'browser' ? 'chrome' : 'custom');
  const cleanDescription = cleanOptionalString(description, MAX_DESCRIPTION, 'description').trim();
  const cleanSourcePath = cleanOptionalString(sourcePath, 1000, 'sourcePath').trim();
  const normTree = tree ? normalizeTree(tree) : emptyTree();
  const counts = countTree(normTree);
  const now = Date.now();
  const id = genId(type === 'browser' ? 'prof_b' : 'prof_c');

  return withTransaction(database, () => {
    const { cnt } = database.prepare('SELECT COUNT(*) AS cnt FROM profiles').get();
    if (cnt >= MAX_PROFILES) {
      throw new DbError(`Profile limit of ${MAX_PROFILES} reached.`, 'PROFILE_LIMIT', 409);
    }
    database.prepare(`
      INSERT INTO profiles (
        id, name, type, browser_kind, description, source_path,
        sync_target_profile_id, tree_json, version, last_synced_at, created_at, updated_at,
        bookmark_count, folder_count
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 1, NULL, ?, ?, ?, ?)
    `).run(id, cleanName, type, cleanKind, cleanDescription, cleanSourcePath,
      JSON.stringify(normTree), now, now, counts.bookmarks, counts.folders);
    logEvent(id, cleanName, 'create', 'webui', `Created ${type} profile "${cleanName}".`);
    return getProfile(id);
  });
}

export function updateProfileMeta(id, patch) {
  const database = getDb();
  if (!isPlainObject(patch)) throw new DbError('Profile patch must be an object.', 'INVALID_FIELD');
  return withTransaction(database, () => {
    const existing = database.prepare('SELECT * FROM profiles WHERE id = ?').get(id);
    if (!existing) return null;

    const name = patch.name !== undefined ? cleanProfileName(patch.name) : existing.name;
    const browserKind = patch.browserKind !== undefined
      ? (cleanOptionalString(patch.browserKind, 50, 'browserKind').toLowerCase() || existing.browser_kind)
      : existing.browser_kind;
    const description = patch.description !== undefined
      ? cleanOptionalString(patch.description, MAX_DESCRIPTION, 'description').trim()
      : existing.description;
    const sourcePath = patch.sourcePath !== undefined
      ? cleanOptionalString(patch.sourcePath, 1000, 'sourcePath').trim()
      : existing.source_path;
    let syncTargetId = existing.sync_target_profile_id;
    if (patch.syncTargetProfileId !== undefined) {
      if (patch.syncTargetProfileId !== null && typeof patch.syncTargetProfileId !== 'string') {
        throw new DbError('syncTargetProfileId must be a string or null.', 'INVALID_FIELD');
      }
      syncTargetId = patch.syncTargetProfileId || null;
      if (syncTargetId) {
        const target = database.prepare('SELECT id FROM profiles WHERE id = ?').get(syncTargetId);
        if (!target) throw new DbError('Target sync profile not found.', 'INVALID_SYNC_TARGET');
        if (syncTargetId === id) syncTargetId = null; // own profile = null
      }
    }

    const now = Date.now();
    const versionBump = syncTargetId !== existing.sync_target_profile_id ? 1 : 0;
    database.prepare(`
      UPDATE profiles
      SET name = ?, browser_kind = ?, description = ?, source_path = ?,
          sync_target_profile_id = ?, version = version + ?, updated_at = ?
      WHERE id = ?
    `).run(name, browserKind, description, sourcePath, syncTargetId, versionBump, now, id);

    if (versionBump) {
      const targetLabel = syncTargetId
        ? (database.prepare('SELECT name FROM profiles WHERE id = ?').get(syncTargetId)?.name || syncTargetId)
        : 'its own original bookmarks';
      logEvent(id, name, 'bind', 'webui', `Set sync source for "${name}" to ${targetLabel}.`);
    }
    return getProfile(id);
  });
}

function insertSnapshot(database, profileId, label, reason, isOriginal, treeJson, counts, now) {
  database.prepare(`
    INSERT INTO snapshots (
      id, profile_id, label, reason, is_original, tree_json, bookmark_count, folder_count, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(genId('snap'), profileId, String(label).slice(0, MAX_TITLE), reason,
    isOriginal ? 1 : 0, treeJson, counts.bookmarks, counts.folders, now);
}

function pruneRollingSnapshots(database, profileId, keepCount = MAX_ROLLING_SNAPSHOTS) {
  const rows = database.prepare(`
    SELECT id FROM snapshots
    WHERE profile_id = ? AND is_original = 0
    ORDER BY created_at DESC, rowid DESC
    LIMIT -1 OFFSET ?
  `).all(profileId, keepCount);
  const del = database.prepare('DELETE FROM snapshots WHERE id = ?');
  for (const r of rows) del.run(r.id);
}

/**
 * Save a full tree. Guards (all inside one transaction):
 * - expectedVersion mismatch -> 409 VERSION_CONFLICT
 * - 0-bookmark tree over a non-empty profile -> 422 EMPTY_TREE unless force
 * - Original snapshot minted only on a sanity-passing (non-empty) first
 *   push; if the existing tree is non-empty, the EXISTING tree becomes the
 *   original before it is overwritten. Never minted from empty/garbage.
 */
export function saveProfileTree(id, incomingTree, {
  source = 'webui',
  createSnapshotLabel = null,
  isPush = false,
  expectedVersion = undefined,
  force = false,
} = {}) {
  const database = getDb();
  const normTree = normalizeTree(incomingTree);
  const newJson = JSON.stringify(normTree);
  const newCounts = countTree(normTree);
  const now = Date.now();

  return withTransaction(database, () => {
    const existing = database.prepare('SELECT * FROM profiles WHERE id = ?').get(id);
    if (!existing) return null;

    if (expectedVersion !== undefined && expectedVersion !== null
      && expectedVersion !== existing.version) {
      throw new DbError(
        `Profile was modified (current version ${existing.version}). Reload and retry.`,
        'VERSION_CONFLICT', 409, { currentVersion: existing.version });
    }

    const existingCounts = rowCounts(existing);
    if (newCounts.bookmarks === 0 && existingCounts.bookmarks > 0 && !force) {
      throw new DbError(
        'Refusing to replace a non-empty profile with an empty tree. Pass force to override.',
        'EMPTY_TREE', 422);
    }

    if (isPush) {
      const hasOriginal = database.prepare(
        'SELECT id FROM snapshots WHERE profile_id = ? AND is_original = 1'
      ).get(id);
      if (!hasOriginal) {
        if (existingCounts.bookmarks > 0) {
          // Existing tree predates the first push: it is the original.
          insertSnapshot(database, id, 'Original Backup (Pre-First-Sync)', 'original_sync', 1,
            existing.tree_json, existingCounts, now);
        } else if (newCounts.bookmarks > 0) {
          insertSnapshot(database, id, 'Original Backup (First Sync)', 'original_sync', 1,
            newJson, newCounts, now);
        }
        // Both empty: no original is minted from an empty tree.
      } else if (existing.tree_json !== newJson && existingCounts.bookmarks > 0) {
        insertSnapshot(database, id, 'Before Sync Push', 'pre_push', 0,
          existing.tree_json, existingCounts, now);
        pruneRollingSnapshots(database, id);
      }
    } else if (createSnapshotLabel && existingCounts.bookmarks > 0) {
      insertSnapshot(database, id, createSnapshotLabel, 'pre_change', 0,
        existing.tree_json, existingCounts, now);
      pruneRollingSnapshots(database, id);
    }

    database.prepare(`
      UPDATE profiles
      SET tree_json = ?, version = version + 1,
          bookmark_count = ?, folder_count = ?,
          last_synced_at = CASE WHEN ? = 1 THEN ? ELSE last_synced_at END,
          updated_at = ?
      WHERE id = ?
    `).run(newJson, newCounts.bookmarks, newCounts.folders, isPush ? 1 : 0, now, now, id);

    logEvent(
      id,
      existing.name,
      isPush ? 'push' : 'save',
      source,
      isPush
        ? `Synced ${newCounts.bookmarks} bookmarks (${newCounts.folders} folders) into "${existing.name}".`
        : `Saved ${newCounts.bookmarks} bookmarks (${newCounts.folders} folders) in "${existing.name}".`
    );
    return getProfile(id);
  });
}

export function deleteProfile(id, { force = false } = {}) {
  const database = getDb();
  return withTransaction(database, () => {
    const existing = database.prepare('SELECT * FROM profiles WHERE id = ?').get(id);
    if (!existing) return false;
    const hasOriginal = database.prepare(
      'SELECT id FROM snapshots WHERE profile_id = ? AND is_original = 1'
    ).get(id);
    if (hasOriginal && rowCounts(existing).bookmarks > 0 && !force) {
      throw new DbError(
        'Profile has an original backup snapshot. Pass force to delete it permanently.',
        'HAS_ORIGINAL', 409);
    }
    database.prepare('UPDATE profiles SET sync_target_profile_id = NULL WHERE sync_target_profile_id = ?').run(id);
    database.prepare('DELETE FROM snapshots WHERE profile_id = ?').run(id);
    database.prepare('DELETE FROM sync_events WHERE profile_id = ?').run(id);
    database.prepare('DELETE FROM profiles WHERE id = ?').run(id);
    return true;
  });
}

export function listSnapshots(profileId) {
  const database = getDb();
  return database.prepare(`
    SELECT id, profile_id, label, reason, is_original, bookmark_count, folder_count, created_at
    FROM snapshots
    WHERE profile_id = ?
    ORDER BY is_original DESC, created_at DESC, rowid DESC
  `).all(profileId).map((r) => ({
    id: r.id,
    profileId: r.profile_id,
    label: r.label,
    reason: r.reason,
    isOriginal: Boolean(r.is_original),
    bookmarkCount: r.bookmark_count,
    folderCount: r.folder_count,
    createdAt: r.created_at,
  }));
}

export function createSnapshot(profileId, label = 'Manual Snapshot') {
  // Clients cannot mint originals: any isOriginal field is ignored by the
  // server and not accepted here. Manual snapshots count toward the
  // rolling cap (original + 15).
  const database = getDb();
  const cleanLabel = (typeof label === 'string' && label.trim() ? label.trim() : 'Manual Snapshot')
    .slice(0, MAX_TITLE);
  return withTransaction(database, () => {
    const row = database.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!row) return null;
    const counts = rowCounts(row);
    const id = genId('snap');
    const now = Date.now();
    database.prepare(`
      INSERT INTO snapshots (
        id, profile_id, label, reason, is_original, tree_json, bookmark_count, folder_count, created_at
      ) VALUES (?, ?, ?, 'manual', 0, ?, ?, ?, ?)
    `).run(id, profileId, cleanLabel, row.tree_json, counts.bookmarks, counts.folders, now);
    pruneRollingSnapshots(database, profileId);
    logEvent(profileId, row.name, 'snapshot', 'webui',
      `Created snapshot "${cleanLabel}" (${counts.bookmarks} bookmarks).`);
    return {
      id,
      profileId,
      label: cleanLabel,
      reason: 'manual',
      isOriginal: false,
      bookmarkCount: counts.bookmarks,
      folderCount: counts.folders,
      createdAt: now,
    };
  });
}

export function restoreSnapshot(profileId, snapshotId) {
  const database = getDb();
  return withTransaction(database, () => {
    const snap = database.prepare('SELECT * FROM snapshots WHERE id = ? AND profile_id = ?')
      .get(snapshotId, profileId);
    if (!snap) return null;
    const profile = database.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!profile) return null;

    const now = Date.now();
    const prevCounts = rowCounts(profile);
    if (prevCounts.bookmarks > 0) {
      insertSnapshot(database, profileId, `Before Restore (${snap.label})`, 'pre_restore', 0,
        profile.tree_json, prevCounts, now);
      pruneRollingSnapshots(database, profileId);
    }

    // Restore tree AND clear sync target so the next pull serves this tree.
    database.prepare(`
      UPDATE profiles
      SET tree_json = ?, sync_target_profile_id = NULL, version = version + 1,
          bookmark_count = ?, folder_count = ?, updated_at = ?
      WHERE id = ?
    `).run(snap.tree_json, snap.bookmark_count, snap.folder_count, now, profileId);

    logEvent(profileId, profile.name, 'restore', 'webui',
      `Restored "${profile.name}" from snapshot "${snap.label}" (${snap.bookmark_count} bookmarks).`);
    return getProfile(profileId);
  });
}

/**
 * Record a completed pull (called by extension/CLI AFTER it successfully
 * replaced local bookmarks). GET pull itself is pure and writes nothing.
 */
export function recordPullComplete(profileId, {
  source = 'extension',
  servedProfileName = '',
  version = undefined,
  created = undefined,
  skipped = undefined,
} = {}) {
  const database = getDb();
  return withTransaction(database, () => {
    const row = database.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!row) return null;
    const now = Date.now();
    database.prepare('UPDATE profiles SET last_synced_at = ? WHERE id = ?').run(now, profileId);
    const details = [];
    if (Number.isFinite(created)) details.push(`${created} created`);
    if (Number.isFinite(skipped) && skipped > 0) details.push(`${skipped} skipped`);
    if (Number.isFinite(version)) details.push(`v${version}`);
    const suffix = details.length ? ` (${details.join(', ')})` : '';
    logEvent(
      profileId,
      row.name,
      'pull',
      source,
      servedProfileName && servedProfileName !== row.name
        ? `Pulled custom profile "${servedProfileName}" into "${row.name}"${suffix}.`
        : `Pulled "${row.name}" bookmarks to browser${suffix}.`
    );
    return { profileId, lastSyncedAt: now };
  });
}

export function recordPull(profileId, source = 'extension', servedProfileName = '') {
  return recordPullComplete(profileId, { source, servedProfileName });
}

export function getAllBookmarks({ deduplicate = false, profileId = null } = {}) {
  const database = getDb();
  const rows = profileId
    ? database.prepare('SELECT * FROM profiles WHERE id = ?').all(profileId)
    : database.prepare(
      "SELECT * FROM profiles ORDER BY CASE type WHEN 'browser' THEN 0 ELSE 1 END, created_at ASC"
    ).all();

  const all = [];
  for (const row of rows) {
    all.push(...flattenTree(parseStoredTree(row), {
      id: row.id,
      name: row.name,
      browserKind: row.browser_kind,
      type: row.type,
    }));
  }

  const withSource = (item) => ({
    ...item,
    sources: [{
      profileId: item.profileId,
      profileName: item.profileName,
      browserKind: item.browserKind,
      profileType: item.profileType,
      folderPath: item.folderPath,
      bookmarkId: item.id,
    }],
  });

  if (!deduplicate) return all.map(withSource);

  const byUrl = new Map();
  for (const item of all) {
    const key = item.url.replace(/\/+$/, '').toLowerCase();
    const existing = byUrl.get(key);
    if (!existing) {
      byUrl.set(key, withSource(item));
    } else {
      if (!existing.sources.some((s) => s.profileId === item.profileId)) {
        existing.sources.push({
          profileId: item.profileId,
          profileName: item.profileName,
          browserKind: item.browserKind,
          profileType: item.profileType,
          folderPath: item.folderPath,
          bookmarkId: item.id,
        });
      }
      if (item.tags?.length) {
        existing.tags = [...new Set([...(existing.tags || []), ...item.tags])];
      }
    }
  }
  return [...byUrl.values()];
}

function walkBookmarks(tree, fn) {
  for (const root of ROOTS) {
    const walk = (nodes) => {
      for (const node of nodes || []) {
        if (node.type === 'folder') walk(node.children);
        else fn(node);
      }
    };
    walk(tree[root]);
  }
}

function persistTree(database, profileId, tree) {
  const counts = countTree(tree);
  database.prepare(`
    UPDATE profiles
    SET tree_json = ?, version = version + 1, bookmark_count = ?, folder_count = ?, updated_at = ?
    WHERE id = ?
  `).run(JSON.stringify(tree), counts.bookmarks, counts.folders, Date.now(), profileId);
  return counts;
}

export function updateBookmarkAcrossProfile(profileId, bookmarkId, patch) {
  const database = getDb();
  if (!isPlainObject(patch)) throw new DbError('Bookmark patch must be an object.', 'INVALID_FIELD');
  return withTransaction(database, () => {
    const row = database.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!row) return null;
    const tree = parseStoredTree(row);
    let updated = null;

    walkBookmarks(tree, (node) => {
      if (node.id !== bookmarkId || updated) return;
      if (patch.title !== undefined) {
        if (typeof patch.title !== 'string') throw new DbError('title must be a string.', 'INVALID_FIELD');
        node.title = patch.title.slice(0, MAX_TITLE); // empty title preserved
      }
      if (patch.url !== undefined) {
        const url = sanitizeUrl(patch.url);
        if (!url) throw new DbError('URL must be a valid http, https, or ftp URL.', 'INVALID_URL');
        node.url = url;
      }
      if (patch.category !== undefined) {
        node.category = cleanOptionalString(patch.category, 100, 'category').trim() || 'General';
      }
      if (patch.tags !== undefined) node.tags = sanitizeTags(patch.tags);
      if (patch.description !== undefined) {
        node.description = cleanOptionalString(patch.description, MAX_DESCRIPTION, 'description');
      }
      updated = node;
    });

    if (!updated) return null;
    persistTree(database, profileId, tree);
    return updated;
  });
}

export function deleteBookmarkFromProfile(profileId, bookmarkId) {
  const database = getDb();
  return withTransaction(database, () => {
    const row = database.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!row) return false;
    const tree = parseStoredTree(row);
    let removed = false;
    const prune = (nodes) => {
      const out = [];
      for (const node of nodes || []) {
        if (node.type === 'folder') {
          node.children = prune(node.children);
          out.push(node);
        } else if (node.id === bookmarkId) {
          removed = true;
        } else {
          out.push(node);
        }
      }
      return out;
    };
    for (const root of ROOTS) tree[root] = prune(tree[root]);
    if (!removed) return false;
    persistTree(database, profileId, tree);
    return true;
  });
}

export function addBookmarksToFolder(targetProfileId, { root = 'bar', folderId = null, items = [] } = {}) {
  const database = getDb();
  if (!ROOTS.includes(root)) {
    throw new DbError(`root must be one of: ${ROOTS.join(', ')}.`, 'INVALID_FIELD');
  }
  if (!Array.isArray(items)) throw new DbError('items must be an array.', 'INVALID_FIELD');
  return withTransaction(database, () => {
    const row = database.prepare('SELECT * FROM profiles WHERE id = ?').get(targetProfileId);
    if (!row) return null;
    const tree = parseStoredTree(row);

    let targetArr = tree[root];
    if (folderId) {
      const findFolder = (nodes) => {
        for (const n of nodes || []) {
          if (n.type === 'folder') {
            if (n.id === folderId) return n;
            const found = findFolder(n.children);
            if (found) return found;
          }
        }
        return null;
      };
      let folder = null;
      for (const r of ROOTS) {
        folder = findFolder(tree[r]);
        if (folder) break;
      }
      if (!folder) throw new DbError('Target folder not found.', 'FOLDER_NOT_FOUND', 404);
      targetArr = folder.children;
    }

    const existingUrls = new Set(
      targetArr.filter((n) => n.type === 'bookmark').map((n) => n.url.toLowerCase())
    );
    let added = 0;
    let skipped = 0;
    for (const item of items) {
      const url = isPlainObject(item) ? sanitizeUrl(item.url || '') : '';
      if (!url || existingUrls.has(url.toLowerCase())) {
        skipped++;
        continue;
      }
      existingUrls.add(url.toLowerCase());
      const title = typeof item.title === 'string' ? item.title.slice(0, MAX_TITLE) : '';
      const node = {
        id: genId('b'),
        type: 'bookmark',
        title,
        url,
        category: (typeof item.category === 'string' && item.category.trim())
          ? item.category.trim().slice(0, 100)
          : inferCategory(url, title),
        tags: sanitizeTags(item.tags),
        dateAdded: Date.now(),
      };
      if (isValidGuid(item.guid)) node.guid = item.guid;
      if (typeof item.description === 'string') {
        node.description = item.description.slice(0, MAX_DESCRIPTION);
      }
      targetArr.push(node);
      added++;
    }

    if (added > 0) {
      persistTree(database, targetProfileId, tree);
      logEvent(targetProfileId, row.name, 'add', 'webui',
        `Added ${added} bookmark${added === 1 ? '' : 's'} into "${row.name}".`);
    }
    return { added, skipped, profile: getProfile(targetProfileId) };
  });
}

export function listSyncEvents(limit = 40) {
  const database = getDb();
  const parsed = Number(limit);
  const clamped = Number.isFinite(parsed)
    ? Math.min(500, Math.max(1, Math.floor(parsed)))
    : 40;
  return database.prepare(
    'SELECT * FROM sync_events ORDER BY created_at DESC, rowid DESC LIMIT ?'
  ).all(clamped).map((e) => ({
    id: e.id,
    profileId: e.profile_id,
    profileName: e.profile_name,
    action: e.action,
    source: e.source,
    summary: e.summary,
    createdAt: e.created_at,
  }));
}

export function logEvent(profileId, profileName, action, source, summary) {
  const database = getDb();
  database.prepare(`
    INSERT INTO sync_events (id, profile_id, profile_name, action, source, summary, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    genId('evt'),
    profileId || null,
    profileName ? String(profileName).slice(0, MAX_TITLE) : null,
    String(action).slice(0, 50),
    String(source || 'webui').slice(0, 100),
    String(summary).slice(0, 1000),
    Date.now()
  );
  database.prepare(`
    DELETE FROM sync_events
    WHERE id NOT IN (SELECT id FROM sync_events ORDER BY created_at DESC, rowid DESC LIMIT ?)
  `).run(MAX_SYNC_EVENTS);
}
