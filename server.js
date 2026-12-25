import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addBookmarksToFolder,
  createProfile,
  createSnapshot,
  deleteBookmarkFromProfile,
  deleteProfile,
  getAllBookmarks,
  getDb,
  getProfile,
  listProfiles,
  listSnapshots,
  listSyncEvents,
  logEvent,
  recordPull,
  restoreSnapshot,
  saveProfileTree,
  updateBookmarkAcrossProfile,
  updateProfileMeta,
} from './src/db.js';
import {
  parseImportedBookmarks,
  toChromiumJson,
  toFirefoxJson,
  toNetscapeHtml,
} from './src/formats.js';
import { CATEGORIES } from './src/categorizer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3847);
const HOST = process.env.HOST || '0.0.0.0';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...corsHeaders(),
  });
  res.end(body);
}

function sendText(res, statusCode, content, contentType, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...corsHeaders(),
    ...extraHeaders,
  });
  res.end(content);
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-MarkBridge-Source',
  };
}

function readBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request payload too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function safeSlug(str) {
  return String(str || 'bookmarks')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'bookmarks';
}

function matchPath(pattern, pathname) {
  const pParts = pattern.split('/').filter(Boolean);
  const uParts = pathname.split('/').filter(Boolean);
  if (pParts.length !== uParts.length) return null;
  const params = {};
  for (let i = 0; i < pParts.length; i++) {
    if (pParts[i].startsWith(':')) {
      params[pParts[i].slice(1)] = decodeURIComponent(uParts[i]);
    } else if (pParts[i] !== uParts[i]) {
      return null;
    }
  }
  return params;
}

async function handleApi(req, res, url) {
  const method = req.method || 'GET';
  const pathname = url.pathname;
  const sourceHeader = req.headers['x-markbridge-source'] || 'webui';

  if (method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return true;
  }

  // Health & meta
  if (method === 'GET' && pathname === '/api/health') {
    const profiles = listProfiles();
    const bookmarks = getAllBookmarks({ deduplicate: true });
    sendJson(res, 200, {
      ok: true,
      name: 'MarkBridge',
      version: '1.0.0',
      profileCount: profiles.length,
      browserProfileCount: profiles.filter((p) => p.type === 'browser').length,
      customProfileCount: profiles.filter((p) => p.type === 'custom').length,
      uniqueBookmarkCount: bookmarks.length,
      categories: CATEGORIES,
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/categories') {
    sendJson(res, 200, { categories: CATEGORIES });
    return true;
  }

  // Profiles list / create
  if (pathname === '/api/profiles') {
    if (method === 'GET') {
      sendJson(res, 200, { profiles: listProfiles() });
      return true;
    }
    if (method === 'POST') {
      const body = await readJson(req);
      if (!body.name || !String(body.name).trim()) {
        sendJson(res, 400, { error: 'Profile name is required.' });
        return true;
      }
      const created = createProfile({
        name: body.name,
        type: body.type || 'custom',
        browserKind: body.browserKind || (body.type === 'browser' ? 'chrome' : 'custom'),
        description: body.description || '',
        sourcePath: body.sourcePath || '',
        tree: body.tree || null,
      });
      sendJson(res, 201, { profile: created });
      return true;
    }
  }

  // Profile by ID
  let params = matchPath('/api/profiles/:id', pathname);
  if (params) {
    if (method === 'GET') {
      const profile = getProfile(params.id);
      if (!profile) return sendJson(res, 404, { error: 'Profile not found.' }), true;
      sendJson(res, 200, { profile });
      return true;
    }
    if (method === 'PATCH') {
      const body = await readJson(req);
      const updated = updateProfileMeta(params.id, body);
      if (!updated) return sendJson(res, 404, { error: 'Profile not found.' }), true;
      sendJson(res, 200, { profile: updated });
      return true;
    }
    if (method === 'DELETE') {
      const ok = deleteProfile(params.id);
      if (!ok) return sendJson(res, 404, { error: 'Profile not found.' }), true;
      sendJson(res, 200, { deleted: true });
      return true;
    }
  }

  // Save full profile tree
  params = matchPath('/api/profiles/:id/tree', pathname);
  if (params && method === 'PUT') {
    const body = await readJson(req);
    const tree = body.tree || body;
    const saved = saveProfileTree(params.id, tree, {
      source: body.source || String(sourceHeader),
      createSnapshotLabel: body.snapshotLabel || null,
      isPush: false,
    });
    if (!saved) return sendJson(res, 404, { error: 'Profile not found.' }), true;
    sendJson(res, 200, { profile: saved });
    return true;
  }

  // Sync Push (browser extension or CLI pushes real bookmarks into browser profile)
  params = matchPath('/api/profiles/:id/sync/push', pathname);
  if (params && method === 'POST') {
    const body = await readJson(req);
    const profile = getProfile(params.id);
    if (!profile) return sendJson(res, 404, { error: 'Profile not found.' }), true;
    const incoming = body.tree || body.bookmarks || body;
    const parsed = parseImportedBookmarks(incoming, body.format || 'auto');
    const saved = saveProfileTree(params.id, parsed.tree, {
      source: body.source || String(sourceHeader || 'extension'),
      isPush: true,
    });
    sendJson(res, 200, {
      ok: true,
      formatDetected: parsed.formatDetected,
      profile: saved,
    });
    return true;
  }

  // Sync Pull (browser extension or CLI pulls bound profile to replace native bookmarks bar / file)
  params = matchPath('/api/profiles/:id/sync/pull', pathname);
  if (params && method === 'GET') {
    const browserProfile = getProfile(params.id);
    if (!browserProfile) return sendJson(res, 404, { error: 'Profile not found.' }), true;

    const overrideId = url.searchParams.get('useProfile');
    const targetId = overrideId || browserProfile.syncTargetProfileId || browserProfile.id;
    const servedProfile = getProfile(targetId) || browserProfile;
    const format = (url.searchParams.get('format') || 'json').toLowerCase();
    const record = url.searchParams.get('dryRun') !== '1';
    if (record) {
      recordPull(browserProfile.id, String(sourceHeader || 'extension'), servedProfile.name);
    }

    if (format === 'chromium') {
      sendJson(res, 200, toChromiumJson(servedProfile.tree));
      return true;
    }
    if (format === 'firefox') {
      sendJson(res, 200, toFirefoxJson(servedProfile.tree));
      return true;
    }
    if (format === 'netscape' || format === 'html') {
      sendText(res, 200, toNetscapeHtml(servedProfile.tree, servedProfile.name), 'text/html; charset=utf-8');
      return true;
    }

    sendJson(res, 200, {
      ok: true,
      browserProfileId: browserProfile.id,
      browserProfileName: browserProfile.name,
      servedProfileId: servedProfile.id,
      servedProfileName: servedProfile.name,
      servedProfileType: servedProfile.type,
      version: servedProfile.version,
      tree: servedProfile.tree,
      pulledAt: Date.now(),
    });
    return true;
  }

  // Export profile as downloadable native bookmark file
  params = matchPath('/api/profiles/:id/export', pathname);
  if (params && method === 'GET') {
    const profile = getProfile(params.id);
    if (!profile) return sendJson(res, 404, { error: 'Profile not found.' }), true;
    const format = (url.searchParams.get('format') || 'chromium').toLowerCase();
    const slug = safeSlug(profile.name);

    logEvent(profile.id, profile.name, 'export', 'webui', `Exported "${profile.name}" as ${format}.`);

    if (format === 'chromium') {
      const payload = JSON.stringify(toChromiumJson(profile.tree), null, 3);
      sendText(res, 200, payload, 'application/json; charset=utf-8', {
        'Content-Disposition': `attachment; filename="Bookmarks-${slug}"`,
      });
      return true;
    }
    if (format === 'firefox') {
      const payload = JSON.stringify(toFirefoxJson(profile.tree), null, 2);
      sendText(res, 200, payload, 'application/json; charset=utf-8', {
        'Content-Disposition': `attachment; filename="${slug}-firefox-bookmarks.json"`,
      });
      return true;
    }
    if (format === 'netscape' || format === 'html') {
      const html = toNetscapeHtml(profile.tree, profile.name);
      sendText(res, 200, html, 'text/html; charset=utf-8', {
        'Content-Disposition': `attachment; filename="${slug}-bookmarks.html"`,
      });
      return true;
    }

    const payload = JSON.stringify({ profile: { name: profile.name, type: profile.type, browserKind: profile.browserKind }, tree: profile.tree }, null, 2);
    sendText(res, 200, payload, 'application/json; charset=utf-8', {
      'Content-Disposition': `attachment; filename="${slug}-markbridge.json"`,
    });
    return true;
  }

  // Import native bookmark file into profile
  params = matchPath('/api/profiles/:id/import', pathname);
  if (params && method === 'POST') {
    const body = await readJson(req);
    const profile = getProfile(params.id);
    if (!profile) return sendJson(res, 404, { error: 'Profile not found.' }), true;
    if (!body.content) return sendJson(res, 400, { error: 'File content is required.' }), true;
    const parsed = parseImportedBookmarks(body.content, body.format || 'auto');
    const saved = saveProfileTree(params.id, parsed.tree, {
      source: body.source || 'webui',
      createSnapshotLabel: body.backupLabel || `Before Import (${parsed.formatDetected})`,
      isPush: body.treatAsPush === true,
    });
    logEvent(profile.id, profile.name, 'import', 'webui', `Imported ${parsed.formatDetected} bookmark file (${saved.bookmarkCount} bookmarks) into "${profile.name}".`);
    sendJson(res, 200, { ok: true, formatDetected: parsed.formatDetected, profile: saved });
    return true;
  }

  // Snapshots list / create
  params = matchPath('/api/profiles/:id/snapshots', pathname);
  if (params) {
    if (method === 'GET') {
      sendJson(res, 200, { snapshots: listSnapshots(params.id) });
      return true;
    }
    if (method === 'POST') {
      const body = await readJson(req);
      const snap = createSnapshot(params.id, body.label || 'Manual Snapshot', Boolean(body.isOriginal));
      if (!snap) return sendJson(res, 404, { error: 'Profile not found.' }), true;
      sendJson(res, 201, { snapshot: snap });
      return true;
    }
  }

  // Restore snapshot
  params = matchPath('/api/profiles/:id/snapshots/:snapId/restore', pathname);
  if (params && method === 'POST') {
    const restored = restoreSnapshot(params.id, params.snapId);
    if (!restored) return sendJson(res, 404, { error: 'Snapshot or profile not found.' }), true;
    sendJson(res, 200, { ok: true, profile: restored });
    return true;
  }

  // Bulk add bookmarks (checkmark system -> custom profile)
  params = matchPath('/api/profiles/:id/bookmarks/bulk-add', pathname);
  if (params && method === 'POST') {
    const body = await readJson(req);
    const result = addBookmarksToFolder(params.id, {
      root: body.root || 'bar',
      folderId: body.folderId || null,
      items: Array.isArray(body.items) ? body.items : [],
    });
    if (!result) return sendJson(res, 404, { error: 'Target profile not found.' }), true;
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  // Global bookmarks browser
  if (method === 'GET' && pathname === '/api/bookmarks') {
    const dedupe = url.searchParams.get('dedupe') !== '0';
    const profileId = url.searchParams.get('profileId') || null;
    const items = getAllBookmarks({ deduplicate: dedupe, profileId });
    sendJson(res, 200, { bookmarks: items, categories: CATEGORIES });
    return true;
  }

  // Update bookmark inside a profile
  params = matchPath('/api/profiles/:id/bookmarks/:bookmarkId', pathname);
  if (params) {
    if (method === 'PATCH') {
      const body = await readJson(req);
      const updated = updateBookmarkAcrossProfile(params.id, params.bookmarkId, body);
      if (!updated) return sendJson(res, 404, { error: 'Bookmark not found.' }), true;
      sendJson(res, 200, { bookmark: updated });
      return true;
    }
    if (method === 'DELETE') {
      const ok = deleteBookmarkFromProfile(params.id, params.bookmarkId);
      if (!ok) return sendJson(res, 404, { error: 'Bookmark not found.' }), true;
      sendJson(res, 200, { deleted: true });
      return true;
    }
  }

  // Sync events log
  if (method === 'GET' && pathname === '/api/sync-events') {
    const limit = Number(url.searchParams.get('limit') || 40);
    sendJson(res, 200, { events: listSyncEvents(limit) });
    return true;
  }

  sendJson(res, 404, { error: `API route not found: ${method} ${pathname}` });
  return true;
}

function serveStatic(req, res, url) {
  let reqPath = decodeURIComponent(url.pathname);
  if (reqPath === '/') reqPath = '/index.html';

  const resolved = path.normalize(path.join(PUBLIC_DIR, reqPath));
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    fs.createReadStream(resolved).pipe(res);
    return;
  }

  // SPA fallback
  const indexFile = path.join(PUBLIC_DIR, 'index.html');
  if (fs.existsSync(indexFile)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    fs.createReadStream(indexFile).pipe(res);
    return;
  }

  res.writeHead(404);
  res.end('Not found');
}

getDb();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    serveStatic(req, res, url);
  } catch (err) {
    console.error('[MarkBridge Server Error]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || 'Internal server error' });
    } else {
      res.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`MarkBridge server running at http://localhost:${PORT}`);
  console.log(`REST API ready at http://localhost:${PORT}/api/health`);
});
