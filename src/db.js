import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {
  countTree,
  emptyTree,
  flattenTree,
  genId,
  normalizeTree,
} from './formats.js';
import { inferCategory } from './categorizer.js';

const DATA_DIR = path.resolve(process.env.MARKBRIDGE_DATA_DIR || path.join(process.cwd(), 'data'));
const DB_PATH = path.join(DATA_DIR, 'markbridge.db');

let db;

export function getDb() {
  if (db) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  initSchema(db);
  seedIfEmpty(db);
  return db;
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
  };

  const insertProfile = database.prepare(`
    INSERT INTO profiles (
      id, name, type, browser_kind, description, source_path,
      sync_target_profile_id, tree_json, version, last_synced_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertSnap = database.prepare(`
    INSERT INTO snapshots (
      id, profile_id, label, reason, is_original, tree_json, bookmark_count, folder_count, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertEvent = database.prepare(`
    INSERT INTO sync_events (id, profile_id, profile_name, action, source, summary, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const profiles = [
    {
      id: 'prof_chrome_work',
      name: 'Chrome — Work',
      type: 'browser',
      browser_kind: 'chrome',
      description: 'Primary workstation browser synced via MV3 extension.',
      source_path: '~/.config/google-chrome/Default/Bookmarks',
      sync_target_profile_id: 'prof_custom_daily',
      tree: chromeTree,
      version: 3,
      last_synced_at: now - 14 * 60000,
    },
    {
      id: 'prof_firefox_personal',
      name: 'Firefox — Personal',
      type: 'browser',
      browser_kind: 'firefox',
      description: 'Home browsing profile with reading list and media links.',
      source_path: '~/.mozilla/firefox/*.default-release/places.sqlite',
      sync_target_profile_id: null,
      tree: firefoxTree,
      version: 2,
      last_synced_at: now - 2 * 3600000,
    },
    {
      id: 'prof_edge_research',
      name: 'Edge — Research',
      type: 'browser',
      browser_kind: 'edge',
      description: 'Research & standards reading profile synced from laptop.',
      source_path: '~/.config/microsoft-edge/Default/Bookmarks',
      sync_target_profile_id: null,
      tree: edgeTree,
      version: 1,
      last_synced_at: now - 26 * 3600000,
    },
    {
      id: 'prof_custom_daily',
      name: 'Daily Driver',
      type: 'custom',
      browser_kind: 'custom',
      description: 'Curated cross-browser toolbar combining work, design, and AI tools.',
      source_path: '',
      sync_target_profile_id: null,
      tree: customDailyTree,
      version: 4,
      last_synced_at: now - 10 * 60000,
    },
  ];

  for (const p of profiles) {
    const json = JSON.stringify(p.tree);
    insertProfile.run(
      p.id, p.name, p.type, p.browser_kind, p.description, p.source_path,
      p.sync_target_profile_id, json, p.version, p.last_synced_at, now - 7 * 86400000, p.last_synced_at
    );

    const counts = countTree(p.tree);
    insertSnap.run(
      genId('snap'),
      p.id,
      p.type === 'browser' ? 'Original Backup' : 'Initial Custom Save',
      p.type === 'browser' ? 'original_sync' : 'manual',
      p.type === 'browser' ? 1 : 0,
      json,
      counts.bookmarks,
      counts.folders,
      p.type === 'browser' ? now - 7 * 86400000 : now - 2 * 86400000
    );
  }

  insertEvent.run(genId('evt'), 'prof_chrome_work', 'Chrome — Work', 'push', 'extension', 'Initial backup captured (14 bookmarks, 3 folders).', now - 7 * 86400000);
  insertEvent.run(genId('evt'), 'prof_firefox_personal', 'Firefox — Personal', 'push', 'extension', 'Initial backup captured (15 bookmarks, 2 folders).', now - 5 * 86400000);
  insertEvent.run(genId('evt'), 'prof_edge_research', 'Edge — Research', 'import', 'cli', 'Imported Chromium Bookmarks file (12 bookmarks, 2 folders).', now - 26 * 3600000);
  insertEvent.run(genId('evt'), 'prof_custom_daily', 'Daily Driver', 'save', 'webui', 'Built custom profile from Chrome, Firefox, and Edge selections.', now - 25 * 60000);
  insertEvent.run(genId('evt'), 'prof_chrome_work', 'Chrome — Work', 'bind', 'webui', 'Bound Chrome — Work to pull "Daily Driver" on next sync.', now - 14 * 60000);
}

function rowToProfileSummary(row, snapCount = 0, originalSnapId = null, targetName = null) {
  const tree = JSON.parse(row.tree_json || '{"bar":[],"other":[],"mobile":[]}');
  const counts = countTree(tree);
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    browserKind: row.browser_kind,
    description: row.description,
    sourcePath: row.source_path,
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
}

export function listProfiles() {
  const database = getDb();
  const rows = database.prepare('SELECT * FROM profiles ORDER BY CASE type WHEN \'browser\' THEN 0 ELSE 1 END, created_at ASC').all();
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
  const tree = normalizeTree(JSON.parse(row.tree_json || '{"bar":[],"other":[],"mobile":[]}'));
  return {
    ...rowToProfileSummary(row, stat?.cnt || 0, stat?.orig_id || null, targetName),
    tree,
  };
}

export function createProfile({ name, type = 'custom', browserKind = 'custom', description = '', sourcePath = '', tree = null }) {
  const database = getDb();
  const now = Date.now();
  const id = genId(type === 'browser' ? 'prof_b' : 'prof_c');
  const normTree = tree ? normalizeTree(tree) : emptyTree();
  const treeJson = JSON.stringify(normTree);

  database.prepare(`
    INSERT INTO profiles (
      id, name, type, browser_kind, description, source_path,
      sync_target_profile_id, tree_json, version, last_synced_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 1, NULL, ?, ?)
  `).run(
    id,
    String(name || 'Untitled Profile').trim(),
    type === 'browser' ? 'browser' : 'custom',
    String(browserKind || (type === 'browser' ? 'chrome' : 'custom')).toLowerCase(),
    String(description || '').trim(),
    String(sourcePath || '').trim(),
    treeJson,
    now,
    now
  );

  logEvent(id, name, 'create', 'webui', `Created ${type} profile "${name}".`);
  return getProfile(id);
}

export function updateProfileMeta(id, patch) {
  const database = getDb();
  const existing = database.prepare('SELECT * FROM profiles WHERE id = ?').get(id);
  if (!existing) return null;

  const name = patch.name !== undefined ? String(patch.name).trim() || existing.name : existing.name;
  const browserKind = patch.browserKind !== undefined ? String(patch.browserKind).toLowerCase() : existing.browser_kind;
  const description = patch.description !== undefined ? String(patch.description).trim() : existing.description;
  const sourcePath = patch.sourcePath !== undefined ? String(patch.sourcePath).trim() : existing.source_path;
  let syncTargetId = existing.sync_target_profile_id;
  if (patch.syncTargetProfileId !== undefined) {
    syncTargetId = patch.syncTargetProfileId || null;
    if (syncTargetId) {
      const target = database.prepare('SELECT id, name FROM profiles WHERE id = ?').get(syncTargetId);
      if (!target) throw new Error('Target sync profile not found.');
      if (syncTargetId === id) syncTargetId = null; // own profile = null
    }
  }

  const now = Date.now();
  const versionBump = patch.syncTargetProfileId !== undefined && syncTargetId !== existing.sync_target_profile_id ? 1 : 0;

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
}

export function saveProfileTree(id, incomingTree, { source = 'webui', createSnapshotLabel = null, isPush = false } = {}) {
  const database = getDb();
  const existing = database.prepare('SELECT * FROM profiles WHERE id = ?').get(id);
  if (!existing) return null;

  const normTree = normalizeTree(incomingTree);
  const newJson = JSON.stringify(normTree);
  const now = Date.now();

  // If pushing from a browser, automatically create an immutable original backup if none exists yet
  if (isPush) {
    const hasOriginal = database.prepare('SELECT id FROM snapshots WHERE profile_id = ? AND is_original = 1').get(id);
    if (!hasOriginal) {
      const prevCounts = countTree(normTree);
      database.prepare(`
        INSERT INTO snapshots (
          id, profile_id, label, reason, is_original, tree_json, bookmark_count, folder_count, created_at
        ) VALUES (?, ?, ?, 'original_sync', 1, ?, ?, ?, ?)
      `).run(genId('snap'), id, 'Original Backup (First Sync)', newJson, prevCounts.bookmarks, prevCounts.folders, now);
    } else if (existing.tree_json !== newJson) {
      const prevTree = JSON.parse(existing.tree_json || '{"bar":[],"other":[],"mobile":[]}');
      const prevCounts = countTree(prevTree);
      if (prevCounts.bookmarks > 0 || prevCounts.folders > 0) {
        database.prepare(`
          INSERT INTO snapshots (
            id, profile_id, label, reason, is_original, tree_json, bookmark_count, folder_count, created_at
          ) VALUES (?, ?, ?, 'pre_push', 0, ?, ?, ?, ?)
        `).run(genId('snap'), id, 'Before Sync Push', existing.tree_json, prevCounts.bookmarks, prevCounts.folders, now);
        pruneRollingSnapshots(database, id, 15);
      }
    }
  } else if (createSnapshotLabel) {
    const prevTree = JSON.parse(existing.tree_json || '{"bar":[],"other":[],"mobile":[]}');
    const prevCounts = countTree(prevTree);
    database.prepare(`
      INSERT INTO snapshots (
        id, profile_id, label, reason, is_original, tree_json, bookmark_count, folder_count, created_at
      ) VALUES (?, ?, ?, 'pre_change', 0, ?, ?, ?, ?)
    `).run(genId('snap'), id, createSnapshotLabel, existing.tree_json, prevCounts.bookmarks, prevCounts.folders, now);
    pruneRollingSnapshots(database, id, 15);
  }

  database.prepare(`
    UPDATE profiles
    SET tree_json = ?, version = version + 1,
        last_synced_at = CASE WHEN ? = 1 THEN ? ELSE last_synced_at END,
        updated_at = ?
    WHERE id = ?
  `).run(newJson, isPush ? 1 : 0, now, now, id);

  const counts = countTree(normTree);
  logEvent(
    id,
    existing.name,
    isPush ? 'push' : 'save',
    source,
    isPush
      ? `Synced ${counts.bookmarks} bookmarks (${counts.folders} folders) into "${existing.name}".`
      : `Saved ${counts.bookmarks} bookmarks (${counts.folders} folders) in "${existing.name}".`
  );

  return getProfile(id);
}

function pruneRollingSnapshots(database, profileId, keepCount = 15) {
  const rows = database.prepare(`
    SELECT id FROM snapshots
    WHERE profile_id = ? AND is_original = 0
    ORDER BY created_at DESC
    LIMIT -1 OFFSET ?
  `).all(profileId, keepCount);
  const del = database.prepare('DELETE FROM snapshots WHERE id = ?');
  for (const r of rows) del.run(r.id);
}

export function deleteProfile(id) {
  const database = getDb();
  const existing = database.prepare('SELECT id, name FROM profiles WHERE id = ?').get(id);
  if (!existing) return false;
  // Clear references in sync_target_profile_id
  database.prepare('UPDATE profiles SET sync_target_profile_id = NULL WHERE sync_target_profile_id = ?').run(id);
  database.prepare('DELETE FROM profiles WHERE id = ?').run(id);
  logEvent(id, existing.name, 'delete', 'webui', `Deleted profile "${existing.name}".`);
  return true;
}

export function listSnapshots(profileId) {
  const database = getDb();
  return database.prepare(`
    SELECT id, profile_id, label, reason, is_original, bookmark_count, folder_count, created_at
    FROM snapshots
    WHERE profile_id = ?
    ORDER BY is_original DESC, created_at DESC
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

export function createSnapshot(profileId, label = 'Manual Snapshot', isOriginal = false) {
  const database = getDb();
  const row = database.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
  if (!row) return null;
  const tree = JSON.parse(row.tree_json || '{"bar":[],"other":[],"mobile":[]}');
  const counts = countTree(tree);
  const id = genId('snap');
  const now = Date.now();
  database.prepare(`
    INSERT INTO snapshots (
      id, profile_id, label, reason, is_original, tree_json, bookmark_count, folder_count, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, profileId, String(label).trim() || 'Manual Snapshot', isOriginal ? 'original_manual' : 'manual', isOriginal ? 1 : 0, row.tree_json, counts.bookmarks, counts.folders, now);

  logEvent(profileId, row.name, 'snapshot', 'webui', `Created snapshot "${label}" (${counts.bookmarks} bookmarks).`);
  return {
    id,
    profileId,
    label,
    reason: isOriginal ? 'original_manual' : 'manual',
    isOriginal: Boolean(isOriginal),
    bookmarkCount: counts.bookmarks,
    folderCount: counts.folders,
    createdAt: now,
  };
}

export function restoreSnapshot(profileId, snapshotId) {
  const database = getDb();
  const snap = database.prepare('SELECT * FROM snapshots WHERE id = ? AND profile_id = ?').get(snapshotId, profileId);
  if (!snap) return null;
  const profile = database.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
  if (!profile) return null;

  const now = Date.now();
  // Keep a safety snapshot before restoring
  const prevCounts = countTree(JSON.parse(profile.tree_json || '{"bar":[],"other":[],"mobile":[]}'));
  database.prepare(`
    INSERT INTO snapshots (
      id, profile_id, label, reason, is_original, tree_json, bookmark_count, folder_count, created_at
    ) VALUES (?, ?, ?, 'pre_restore', 0, ?, ?, ?, ?)
  `).run(genId('snap'), profileId, `Before Restore (${snap.label})`, profile.tree_json, prevCounts.bookmarks, prevCounts.folders, now);

  // Restore profile tree AND clear sync_target_profile_id so next browser pull receives the restored original
  database.prepare(`
    UPDATE profiles
    SET tree_json = ?, sync_target_profile_id = NULL, version = version + 1, updated_at = ?
    WHERE id = ?
  `).run(snap.tree_json, now, profileId);

  logEvent(profileId, profile.name, 'restore', 'webui', `Restored "${profile.name}" from snapshot "${snap.label}" (${snap.bookmark_count} bookmarks).`);
  return getProfile(profileId);
}

export function recordPull(profileId, source = 'extension', servedProfileName = '') {
  const database = getDb();
  const row = database.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
  if (!row) return;
  const now = Date.now();
  database.prepare('UPDATE profiles SET last_synced_at = ? WHERE id = ?').run(now, profileId);
  logEvent(
    profileId,
    row.name,
    'pull',
    source,
    servedProfileName && servedProfileName !== row.name
      ? `Pulled custom profile "${servedProfileName}" into "${row.name}".`
      : `Pulled "${row.name}" bookmarks to browser.`
  );
}

export function getAllBookmarks({ deduplicate = false, profileId = null } = {}) {
  const database = getDb();
  const rows = profileId
    ? database.prepare('SELECT * FROM profiles WHERE id = ?').all(profileId)
    : database.prepare('SELECT * FROM profiles ORDER BY CASE type WHEN \'browser\' THEN 0 ELSE 1 END, created_at ASC').all();

  const all = [];
  for (const row of rows) {
    const tree = normalizeTree(JSON.parse(row.tree_json || '{"bar":[],"other":[],"mobile":[]}'));
    const flat = flattenTree(tree, {
      id: row.id,
      name: row.name,
      browserKind: row.browser_kind,
      type: row.type,
    });
    all.push(...flat);
  }

  if (!deduplicate) {
    return all.map((item) => ({
      ...item,
      sources: [{
        profileId: item.profileId,
        profileName: item.profileName,
        browserKind: item.browserKind,
        profileType: item.profileType,
        folderPath: item.folderPath,
        bookmarkId: item.id,
      }],
    }));
  }

  const byUrl = new Map();
  for (const item of all) {
    const key = item.url.replace(/\/+$/, '').toLowerCase();
    const existing = byUrl.get(key);
    if (!existing) {
      byUrl.set(key, {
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

export function updateBookmarkAcrossProfile(profileId, bookmarkId, patch) {
  const database = getDb();
  const row = database.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
  if (!row) return null;
  const tree = normalizeTree(JSON.parse(row.tree_json || '{"bar":[],"other":[],"mobile":[]}'));
  let updated = null;

  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (node.type === 'folder') {
        walk(node.children);
      } else if (node.id === bookmarkId) {
        if (patch.title !== undefined) node.title = String(patch.title).trim() || node.title;
        if (patch.url !== undefined) node.url = String(patch.url).trim() || node.url;
        if (patch.category !== undefined) node.category = String(patch.category).trim() || 'General';
        if (patch.tags !== undefined) {
          node.tags = Array.isArray(patch.tags)
            ? [...new Set(patch.tags.map((t) => String(t).trim()).filter(Boolean))]
            : String(patch.tags).split(',').map((t) => t.trim()).filter(Boolean);
        }
        updated = node;
      }
    }
  };
  walk(tree.bar);
  walk(tree.other);
  walk(tree.mobile);

  if (!updated) return null;
  const now = Date.now();
  database.prepare('UPDATE profiles SET tree_json = ?, version = version + 1, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(tree), now, profileId);
  return updated;
}

export function deleteBookmarkFromProfile(profileId, bookmarkId) {
  const database = getDb();
  const row = database.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
  if (!row) return false;
  const tree = normalizeTree(JSON.parse(row.tree_json || '{"bar":[],"other":[],"mobile":[]}'));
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
  tree.bar = prune(tree.bar);
  tree.other = prune(tree.other);
  tree.mobile = prune(tree.mobile);
  if (!removed) return false;

  database.prepare('UPDATE profiles SET tree_json = ?, version = version + 1, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(tree), Date.now(), profileId);
  return true;
}

export function addBookmarksToFolder(targetProfileId, { root = 'bar', folderId = null, items = [] }) {
  const database = getDb();
  const row = database.prepare('SELECT * FROM profiles WHERE id = ?').get(targetProfileId);
  if (!row) return null;
  const tree = normalizeTree(JSON.parse(row.tree_json || '{"bar":[],"other":[],"mobile":[]}'));

  const targetRoot = tree[root] || tree.bar;
  let targetArr = targetRoot;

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
    const folder = findFolder(tree.bar) || findFolder(tree.other) || findFolder(tree.mobile);
    if (folder) targetArr = folder.children;
  }

  const existingUrls = new Set(targetArr.filter((n) => n.type === 'bookmark').map((n) => n.url.toLowerCase()));
  let added = 0;
  for (const item of items) {
    if (!item?.url) continue;
    const url = String(item.url).trim();
    if (existingUrls.has(url.toLowerCase())) continue;
    existingUrls.add(url.toLowerCase());
    targetArr.push({
      id: genId('b'),
      type: 'bookmark',
      title: String(item.title || url).trim(),
      url,
      category: item.category || inferCategory(url, item.title || ''),
      tags: Array.isArray(item.tags) ? item.tags : [],
      dateAdded: Date.now(),
    });
    added++;
  }

  if (added > 0) {
    database.prepare('UPDATE profiles SET tree_json = ?, version = version + 1, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(tree), Date.now(), targetProfileId);
    logEvent(targetProfileId, row.name, 'add', 'webui', `Added ${added} bookmark${added === 1 ? '' : 's'} into "${row.name}".`);
  }
  return { added, profile: getProfile(targetProfileId) };
}

export function listSyncEvents(limit = 40) {
  const database = getDb();
  return database.prepare('SELECT * FROM sync_events ORDER BY created_at DESC LIMIT ?').all(Math.min(200, Math.max(1, limit))).map((e) => ({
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
  `).run(genId('evt'), profileId || null, profileName || null, action, source || 'webui', summary, Date.now());
}
