import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  addBookmarksToFolder,
  createProfile,
  createSnapshot,
  deleteBookmarkFromProfile,
  deleteProfile,
  getAllBookmarks,
  getDb,
  getHealthStats,
  getOrCreateAuthToken,
  getProfile,
  listProfiles,
  listSnapshots,
  listSyncEvents,
  logEvent,
  profileExists,
  recordPullComplete,
  restoreSnapshot,
  saveProfileTree,
  updateBookmarkAcrossProfile,
  updateProfileMeta,
} from './src/db.js';
import {
  MAX_DESCRIPTION,
  MAX_TITLE,
  MAX_URL,
  ROOTS,
  isPlainObject,
  parseImportedBookmarks,
  toChromiumJson,
  toFirefoxJson,
  toNetscapeHtml,
} from './src/formats.js';
import { CATEGORIES } from './src/categorizer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');
const parsedPort = Number(process.env.PORT || 3847);
const PORT = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 3847;
const HOST = process.env.HOST || '127.0.0.1';
const AUTH_TOKEN = getOrCreateAuthToken();
const AUTH_TOKEN_HASH = crypto.createHash('sha256').update(AUTH_TOKEN).digest();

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

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

class HttpError extends Error {
  constructor(status, message, code, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

function badRequest(message, code = 'BAD_REQUEST') {
  return new HttpError(400, message, code);
}

/* ------------------------------------------------------------------ */
/* Request guards: Host allowlist, CORS allowlist, auth, rate limit    */
/* ------------------------------------------------------------------ */

// Loopback is always allowed. MARKBRIDGE_ALLOWED_HOSTS adds hostnames/IPs
// for LAN/Tailscale access (comma-separated, e.g.
// "192.168.1.50,myserver.tail1234.ts.net"). Entries may include a scheme,
// port, or IPv6 brackets; they are normalized to bare lowercase hostnames.
// Anything that does not look like a hostname/IP is ignored with a warning —
// a typo must never silently widen the allowlist (no wildcards, ever).
function parseAllowedHosts(raw) {
  const hosts = new Set(['localhost', '127.0.0.1', '::1']);
  for (const entry of String(raw || '').split(',')) {
    let value = entry.trim().toLowerCase();
    if (!value) continue;
    value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); // strip scheme
    value = value.split('/')[0]; // strip any path
    if (value.startsWith('[')) {
      const end = value.indexOf(']');
      value = end === -1 ? '' : value.slice(1, end);
    } else if ((value.match(/:/g) || []).length === 1) {
      value = value.split(':')[0]; // strip :port (single colon only; bare IPv6 has many)
    }
    if (/^[a-z0-9._-]+$/.test(value) || /^[0-9a-f:]+$/.test(value)) {
      hosts.add(value);
    } else {
      console.warn(`Ignoring invalid MARKBRIDGE_ALLOWED_HOSTS entry: ${JSON.stringify(entry.trim())}`);
    }
  }
  return hosts;
}

const ALLOWED_HOSTS = parseAllowedHosts(process.env.MARKBRIDGE_ALLOWED_HOSTS);

function hostAllowed(req) {
  const host = req.headers.host;
  if (!host || typeof host !== 'string') return false;
  let hostname;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end === -1) return false;
    hostname = host.slice(1, end);
    const rest = host.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return false;
  } else {
    const parts = host.split(':');
    if (parts.length > 2) return false;
    if (parts.length === 2 && !/^\d+$/.test(parts[1])) return false;
    hostname = parts[0];
  }
  return ALLOWED_HOSTS.has(hostname.toLowerCase());
}

function originAllowed(origin) {
  if (!origin || typeof origin !== 'string') return false;
  if (/^chrome-extension:\/\/[a-z]+$/.test(origin)) return true;
  if (/^moz-extension:\/\/[a-z0-9-]+$/.test(origin)) return true;
  // Web UI origins: http/https on an allowlisted host (loopback by default,
  // plus MARKBRIDGE_ALLOWED_HOSTS for LAN/Tailscale/reverse-proxy names).
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return ALLOWED_HOSTS.has(hostname);
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!originAllowed(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-MarkBridge-Source',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function isAuthorized(req) {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  const presented = crypto.createHash('sha256').update(match[1]).digest();
  return crypto.timingSafeEqual(presented, AUTH_TOKEN_HASH);
}

// Generous per-IP token bucket: 600 requests/minute.
const rateBuckets = new Map();
function rateLimited(req) {
  const ip = req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket) {
    if (rateBuckets.size > 10000) rateBuckets.clear();
    bucket = { tokens: 600, last: now };
    rateBuckets.set(ip, bucket);
  }
  bucket.tokens = Math.min(600, bucket.tokens + ((now - bucket.last) / 1000) * 10);
  bucket.last = now;
  if (bucket.tokens < 1) return true;
  bucket.tokens -= 1;
  return false;
}

/* ------------------------------------------------------------------ */
/* Response helpers                                                    */
/* ------------------------------------------------------------------ */

function sendJson(req, res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...corsHeaders(req),
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function sendText(req, res, statusCode, content, contentType, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...corsHeaders(req),
    ...extraHeaders,
  });
  res.end(content);
}

function sendError(req, res, err) {
  const status = Number.isInteger(err?.status) ? err.status : 500;
  if (status >= 500) {
    console.error('[MarkBridge Server Error]', err);
    if (!res.headersSent) sendJson(req, res, 500, { error: 'Internal server error' });
    else res.end();
    return;
  }
  const payload = { error: err.message || 'Request failed' };
  if (err.code) payload.code = err.code;
  if (err.currentVersion !== undefined) payload.currentVersion = err.currentVersion;
  if (!res.headersSent) sendJson(req, res, status, payload);
  else res.end();
}

/* ------------------------------------------------------------------ */
/* Body / validation helpers                                           */
/* ------------------------------------------------------------------ */

function readBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new HttpError(413, 'Request payload too large.', 'PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!settled) reject(err);
    });
  });
}

async function readJsonBody(req, { required = true } = {}) {
  const raw = await readBody(req);
  if (!raw.trim()) {
    if (required) throw badRequest('JSON body is required.', 'INVALID_JSON');
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw badRequest('Request body is not valid JSON.', 'INVALID_JSON');
  }
  if (!isPlainObject(parsed)) throw badRequest('Request body must be a JSON object.', 'INVALID_BODY');
  return parsed;
}

function requireJsonContentType(req) {
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new HttpError(415, 'Content-Type must be application/json.', 'UNSUPPORTED_MEDIA_TYPE');
  }
}

function optString(body, field, max, { required = false } = {}) {
  const value = body[field];
  if (value === undefined || value === null) {
    if (required) throw badRequest(`${field} is required.`, 'INVALID_FIELD');
    return undefined;
  }
  if (typeof value !== 'string') throw badRequest(`${field} must be a string.`, 'INVALID_FIELD');
  if (value.length > max) throw badRequest(`${field} exceeds ${max} characters.`, 'INVALID_FIELD');
  return value;
}

function optExpectedVersion(body) {
  const value = body.expectedVersion;
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < 0) {
    throw badRequest('expectedVersion must be a non-negative integer.', 'INVALID_FIELD');
  }
  return value;
}

function optNonNegativeInt(body, field) {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < 0) {
    throw badRequest(`${field} must be a non-negative integer.`, 'INVALID_FIELD');
  }
  return value;
}

function isForce(body, url) {
  return body?.force === true || url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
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
      try {
        params[pParts[i].slice(1)] = decodeURIComponent(uParts[i]);
      } catch {
        throw badRequest('Malformed URL encoding.', 'INVALID_URL_ENCODING');
      }
    } else if (pParts[i] !== uParts[i]) {
      return null;
    }
  }
  return params;
}

function cleanSource(req, body) {
  const raw = (body && typeof body.source === 'string' && body.source)
    || req.headers['x-markbridge-source']
    || 'webui';
  return String(raw).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100) || 'webui';
}

const IMPORT_FORMATS = new Set(['auto', 'chromium', 'firefox', 'netscape', 'html', 'markbridge']);
function importFormat(body) {
  const format = body.format === undefined ? 'auto' : body.format;
  if (typeof format !== 'string' || !IMPORT_FORMATS.has(format.toLowerCase())) {
    throw badRequest('format must be one of: auto, chromium, firefox, netscape, markbridge.', 'INVALID_FORMAT');
  }
  return format.toLowerCase();
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

async function handleApi(req, res, url) {
  const method = req.method || 'GET';
  const pathname = url.pathname;

  // CORS preflight carries no credentials by design; it returns no data.
  if (method === 'OPTIONS') {
    if (req.headers.origin && !originAllowed(req.headers.origin)) {
      sendJson(req, res, 403, { error: 'Origin not allowed', code: 'FORBIDDEN_ORIGIN' });
      return;
    }
    res.writeHead(204, { ...SECURITY_HEADERS, ...corsHeaders(req) });
    res.end();
    return;
  }

  if (req.headers.origin && !originAllowed(req.headers.origin)) {
    sendJson(req, res, 403, { error: 'Origin not allowed', code: 'FORBIDDEN_ORIGIN' });
    return;
  }
  if (!isAuthorized(req)) {
    sendJson(req, res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    return;
  }
  if (['POST', 'PUT', 'PATCH'].includes(method)) requireJsonContentType(req);

  if (method === 'GET' && pathname === '/api/health') {
    sendJson(req, res, 200, {
      ok: true,
      name: 'MarkBridge',
      version: '1.0.0',
      ...getHealthStats(),
      categories: CATEGORIES,
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/categories') {
    sendJson(req, res, 200, { categories: CATEGORIES });
    return;
  }

  if (pathname === '/api/profiles') {
    if (method === 'GET') {
      sendJson(req, res, 200, { profiles: listProfiles() });
      return;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const name = optString(body, 'name', MAX_TITLE, { required: true });
      if (!name.trim()) throw badRequest('Profile name is required.', 'INVALID_NAME');
      const type = body.type === undefined ? 'custom' : body.type;
      if (type !== 'browser' && type !== 'custom') {
        throw badRequest('type must be "browser" or "custom".', 'INVALID_FIELD');
      }
      if (body.tree !== undefined && body.tree !== null
        && !isPlainObject(body.tree) && !Array.isArray(body.tree)) {
        throw badRequest('tree must be an object.', 'INVALID_FIELD');
      }
      const created = createProfile({
        name,
        type,
        browserKind: optString(body, 'browserKind', 50) || (type === 'browser' ? 'chrome' : 'custom'),
        description: optString(body, 'description', MAX_DESCRIPTION) || '',
        sourcePath: optString(body, 'sourcePath', 1000) || '',
        tree: body.tree || null,
      });
      sendJson(req, res, 201, { profile: created });
      return;
    }
  }

  let params = matchPath('/api/profiles/:id', pathname);
  if (params) {
    if (method === 'GET') {
      const profile = getProfile(params.id);
      if (!profile) { sendJson(req, res, 404, { error: 'Profile not found.' }); return; }
      sendJson(req, res, 200, { profile });
      return;
    }
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      optString(body, 'name', MAX_TITLE);
      optString(body, 'browserKind', 50);
      optString(body, 'description', MAX_DESCRIPTION);
      optString(body, 'sourcePath', 1000);
      if (body.syncTargetProfileId !== undefined && body.syncTargetProfileId !== null
        && typeof body.syncTargetProfileId !== 'string') {
        throw badRequest('syncTargetProfileId must be a string or null.', 'INVALID_FIELD');
      }
      const updated = updateProfileMeta(params.id, body);
      if (!updated) { sendJson(req, res, 404, { error: 'Profile not found.' }); return; }
      sendJson(req, res, 200, { profile: updated });
      return;
    }
    if (method === 'DELETE') {
      const deleted = deleteProfile(params.id, { force: isForce(null, url) });
      if (!deleted) { sendJson(req, res, 404, { error: 'Profile not found.' }); return; }
      sendJson(req, res, 200, { deleted: true });
      return;
    }
  }

  // Save full profile tree (optimistic concurrency + empty-tree guard in db)
  params = matchPath('/api/profiles/:id/tree', pathname);
  if (params && method === 'PUT') {
    const body = await readJsonBody(req);
    const tree = body.tree !== undefined ? body.tree : body;
    if (!isPlainObject(tree) && !Array.isArray(tree)) {
      throw badRequest('tree must be an object.', 'INVALID_FIELD');
    }
    const saved = saveProfileTree(params.id, tree, {
      source: cleanSource(req, body),
      createSnapshotLabel: optString(body, 'snapshotLabel', MAX_TITLE) || null,
      isPush: false,
      expectedVersion: optExpectedVersion(body),
      force: isForce(body, url),
    });
    if (!saved) { sendJson(req, res, 404, { error: 'Profile not found.' }); return; }
    sendJson(req, res, 200, { profile: saved, version: saved.version });
    return;
  }

  // Sync push (extension/CLI push real bookmarks into a browser profile)
  params = matchPath('/api/profiles/:id/sync/push', pathname);
  if (params && method === 'POST') {
    const body = await readJsonBody(req);
    if (!profileExists(params.id)) { sendJson(req, res, 404, { error: 'Profile not found.' }); return; }
    const incoming = body.tree ?? body.bookmarks ?? body.content
      ?? (body.roots || ROOTS.some((r) => r in body) ? body : undefined);
    if (incoming === undefined) {
      throw badRequest('Push body must include a bookmark tree.', 'INVALID_FORMAT');
    }
    const parsed = parseImportedBookmarks(incoming, importFormat(body));
    const saved = saveProfileTree(params.id, parsed.tree, {
      source: cleanSource(req, body),
      isPush: true,
      expectedVersion: optExpectedVersion(body),
      force: isForce(body, url),
    });
    sendJson(req, res, 200, {
      ok: true,
      formatDetected: parsed.formatDetected,
      profile: saved,
      version: saved.version,
    });
    return;
  }

  // Sync pull: GET is pure (no log/timestamp writes). Clients report
  // completion via POST .../sync/pull-complete after replacing locally.
  params = matchPath('/api/profiles/:id/sync/pull', pathname);
  if (params && method === 'GET') {
    const browserProfile = getProfile(params.id);
    if (!browserProfile) { sendJson(req, res, 404, { error: 'Profile not found.' }); return; }

    const overrideId = url.searchParams.get('useProfile');
    let servedProfile = browserProfile;
    if (overrideId) {
      servedProfile = getProfile(overrideId);
      if (!servedProfile) {
        sendJson(req, res, 404, { error: 'Requested sync profile not found.', code: 'TARGET_NOT_FOUND' });
        return;
      }
    } else if (browserProfile.syncTargetProfileId) {
      servedProfile = getProfile(browserProfile.syncTargetProfileId);
      if (!servedProfile) {
        // Never silently fall back to the browser profile's own tree.
        sendJson(req, res, 409, {
          error: 'Bound sync target profile no longer exists.',
          code: 'BOUND_TARGET_MISSING',
        });
        return;
      }
    }

    const format = (url.searchParams.get('format') || 'json').toLowerCase();
    const metaHeaders = {
      'X-MarkBridge-Version': String(servedProfile.version),
      'X-MarkBridge-Served-Profile-Id': servedProfile.id,
      'X-MarkBridge-Served-Profile-Name': encodeURIComponent(servedProfile.name),
    };
    if (format === 'chromium') {
      sendJson(req, res, 200, toChromiumJson(servedProfile.tree), metaHeaders);
      return;
    }
    if (format === 'firefox') {
      sendJson(req, res, 200, toFirefoxJson(servedProfile.tree), metaHeaders);
      return;
    }
    if (format === 'netscape' || format === 'html') {
      sendText(req, res, 200, toNetscapeHtml(servedProfile.tree, servedProfile.name),
        'text/html; charset=utf-8', {
          ...metaHeaders,
          'Content-Disposition': `attachment; filename="${safeSlug(servedProfile.name)}-bookmarks.html"`,
        });
      return;
    }
    if (format !== 'json' && format !== 'markbridge') {
      throw badRequest('format must be one of: json, chromium, firefox, netscape.', 'INVALID_FORMAT');
    }
    sendJson(req, res, 200, {
      ok: true,
      browserProfileId: browserProfile.id,
      browserProfileName: browserProfile.name,
      servedProfileId: servedProfile.id,
      servedProfileName: servedProfile.name,
      servedProfileType: servedProfile.type,
      version: servedProfile.version,
      tree: servedProfile.tree,
      pulledAt: Date.now(),
    }, metaHeaders);
    return;
  }

  params = matchPath('/api/profiles/:id/sync/pull-complete', pathname);
  if (params && method === 'POST') {
    const body = await readJsonBody(req, { required: false });
    const result = recordPullComplete(params.id, {
      source: cleanSource(req, body),
      servedProfileName: optString(body, 'servedProfileName', MAX_TITLE) || '',
      version: optNonNegativeInt(body, 'version'),
      created: optNonNegativeInt(body, 'created'),
      skipped: optNonNegativeInt(body, 'skipped'),
    });
    if (!result) { sendJson(req, res, 404, { error: 'Profile not found.' }); return; }
    sendJson(req, res, 200, { ok: true, ...result });
    return;
  }

  // Export profile as downloadable native bookmark file (pure GET)
  params = matchPath('/api/profiles/:id/export', pathname);
  if (params && method === 'GET') {
    const profile = getProfile(params.id);
    if (!profile) { sendJson(req, res, 404, { error: 'Profile not found.' }); return; }
    const format = (url.searchParams.get('format') || 'chromium').toLowerCase();
    const slug = safeSlug(profile.name);

    if (format === 'chromium') {
      sendText(req, res, 200, JSON.stringify(toChromiumJson(profile.tree), null, 3),
        'application/json; charset=utf-8', {
          'Content-Disposition': `attachment; filename="Bookmarks-${slug}"`,
        });
      return;
    }
    if (format === 'firefox') {
      sendText(req, res, 200, JSON.stringify(toFirefoxJson(profile.tree), null, 2),
        'application/json; charset=utf-8', {
          'Content-Disposition': `attachment; filename="${slug}-firefox-bookmarks.json"`,
        });
      return;
    }
    if (format === 'netscape' || format === 'html') {
      sendText(req, res, 200, toNetscapeHtml(profile.tree, profile.name),
        'text/html; charset=utf-8', {
          'Content-Disposition': `attachment; filename="${slug}-bookmarks.html"`,
        });
      return;
    }
    if (format === 'json' || format === 'markbridge') {
      const payload = JSON.stringify({
        profile: { name: profile.name, type: profile.type, browserKind: profile.browserKind },
        tree: profile.tree,
      }, null, 2);
      sendText(req, res, 200, payload, 'application/json; charset=utf-8', {
        'Content-Disposition': `attachment; filename="${slug}-markbridge.json"`,
      });
      return;
    }
    throw badRequest('format must be one of: chromium, firefox, netscape, markbridge.', 'INVALID_FORMAT');
  }

  // Import native bookmark file into profile
  params = matchPath('/api/profiles/:id/import', pathname);
  if (params && method === 'POST') {
    const body = await readJsonBody(req);
    const profile = getProfile(params.id);
    if (!profile) { sendJson(req, res, 404, { error: 'Profile not found.' }); return; }
    if (body.content === undefined || body.content === null || body.content === '') {
      throw badRequest('File content is required.', 'INVALID_FIELD');
    }
    if (typeof body.content !== 'string' && !isPlainObject(body.content) && !Array.isArray(body.content)) {
      throw badRequest('content must be file text or a parsed bookmark object.', 'INVALID_FIELD');
    }
    const parsed = parseImportedBookmarks(body.content, importFormat(body));
    const saved = saveProfileTree(params.id, parsed.tree, {
      source: cleanSource(req, body),
      createSnapshotLabel: optString(body, 'backupLabel', MAX_TITLE)
        || `Before Import (${parsed.formatDetected})`,
      isPush: body.treatAsPush === true,
      expectedVersion: optExpectedVersion(body),
      force: isForce(body, url),
    });
    logEvent(profile.id, profile.name, 'import', cleanSource(req, body),
      `Imported ${parsed.formatDetected} bookmark file (${saved.bookmarkCount} bookmarks) into "${profile.name}".`);
    sendJson(req, res, 200, {
      ok: true,
      formatDetected: parsed.formatDetected,
      profile: saved,
      version: saved.version,
    });
    return;
  }

  params = matchPath('/api/profiles/:id/snapshots', pathname);
  if (params) {
    if (method === 'GET') {
      if (!profileExists(params.id)) { sendJson(req, res, 404, { error: 'Profile not found.' }); return; }
      sendJson(req, res, 200, { snapshots: listSnapshots(params.id) });
      return;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req, { required: false });
      // body.isOriginal is deliberately ignored: clients cannot mint
      // original snapshots.
      const snap = createSnapshot(params.id, optString(body, 'label', MAX_TITLE) || 'Manual Snapshot');
      if (!snap) { sendJson(req, res, 404, { error: 'Profile not found.' }); return; }
      sendJson(req, res, 201, { snapshot: snap });
      return;
    }
  }

  params = matchPath('/api/profiles/:id/snapshots/:snapId/restore', pathname);
  if (params && method === 'POST') {
    await readJsonBody(req, { required: false });
    const restored = restoreSnapshot(params.id, params.snapId);
    if (!restored) { sendJson(req, res, 404, { error: 'Snapshot or profile not found.' }); return; }
    sendJson(req, res, 200, { ok: true, profile: restored, version: restored.version });
    return;
  }

  params = matchPath('/api/profiles/:id/bookmarks/bulk-add', pathname);
  if (params && method === 'POST') {
    const body = await readJsonBody(req);
    const root = body.root === undefined ? 'bar' : body.root;
    if (!ROOTS.includes(root)) {
      throw badRequest(`root must be one of: ${ROOTS.join(', ')}.`, 'INVALID_FIELD');
    }
    if (body.folderId !== undefined && body.folderId !== null
      && (typeof body.folderId !== 'string' || body.folderId.length > 200)) {
      throw badRequest('folderId must be a string or null.', 'INVALID_FIELD');
    }
    if (!Array.isArray(body.items)) throw badRequest('items must be an array.', 'INVALID_FIELD');
    if (body.items.length > 10000) throw badRequest('items exceeds 10000 entries.', 'INVALID_FIELD');
    for (const item of body.items) {
      if (!isPlainObject(item)) throw badRequest('Each item must be an object.', 'INVALID_FIELD');
      optString(item, 'title', MAX_TITLE);
      optString(item, 'url', MAX_URL);
      optString(item, 'description', MAX_DESCRIPTION);
    }
    const result = addBookmarksToFolder(params.id, {
      root,
      folderId: body.folderId || null,
      items: body.items,
    });
    if (!result) { sendJson(req, res, 404, { error: 'Target profile not found.' }); return; }
    sendJson(req, res, 200, { ok: true, ...result });
    return;
  }

  if (method === 'GET' && pathname === '/api/bookmarks') {
    const dedupe = url.searchParams.get('dedupe') !== '0';
    const profileId = url.searchParams.get('profileId') || null;
    const items = getAllBookmarks({ deduplicate: dedupe, profileId });
    sendJson(req, res, 200, { bookmarks: items, categories: CATEGORIES });
    return;
  }

  params = matchPath('/api/profiles/:id/bookmarks/:bookmarkId', pathname);
  if (params) {
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      optString(body, 'title', MAX_TITLE);
      optString(body, 'url', MAX_URL);
      optString(body, 'category', 100);
      optString(body, 'description', MAX_DESCRIPTION);
      if (body.tags !== undefined && !Array.isArray(body.tags) && typeof body.tags !== 'string') {
        throw badRequest('tags must be an array or comma-separated string.', 'INVALID_FIELD');
      }
      if (Array.isArray(body.tags) && body.tags.length > 50) {
        throw badRequest('tags exceeds 50 entries.', 'INVALID_FIELD');
      }
      const updated = updateBookmarkAcrossProfile(params.id, params.bookmarkId, body);
      if (!updated) { sendJson(req, res, 404, { error: 'Bookmark not found.' }); return; }
      sendJson(req, res, 200, { bookmark: updated });
      return;
    }
    if (method === 'DELETE') {
      const deleted = deleteBookmarkFromProfile(params.id, params.bookmarkId);
      if (!deleted) { sendJson(req, res, 404, { error: 'Bookmark not found.' }); return; }
      sendJson(req, res, 200, { deleted: true });
      return;
    }
  }

  if (method === 'GET' && pathname === '/api/sync-events') {
    const rawLimit = Number(url.searchParams.get('limit'));
    const limit = Number.isFinite(rawLimit) && url.searchParams.has('limit')
      ? Math.min(500, Math.max(1, Math.floor(rawLimit)))
      : 40;
    sendJson(req, res, 200, { events: listSyncEvents(limit) });
    return;
  }

  sendJson(req, res, 404, { error: 'API route not found.' });
}

/* ------------------------------------------------------------------ */
/* Static files                                                        */
/* ------------------------------------------------------------------ */

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(req, res, 405, { error: 'Method not allowed.' });
    return;
  }
  let reqPath;
  try {
    reqPath = decodeURIComponent(url.pathname);
  } catch {
    sendJson(req, res, 400, { error: 'Malformed URL encoding.', code: 'INVALID_URL_ENCODING' });
    return;
  }
  if (reqPath.includes('\u0000')) {
    sendJson(req, res, 400, { error: 'Invalid path.' });
    return;
  }
  if (reqPath === '/') reqPath = '/index.html';

  const resolved = path.normalize(path.join(PUBLIC_DIR, reqPath));
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(req, res, 403, { error: 'Forbidden' });
    return;
  }

  let fileToServe = null;
  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      // Resolve symlinks and re-check containment.
      const realPublic = fs.realpathSync(PUBLIC_DIR);
      const realFile = fs.realpathSync(resolved);
      if (realFile !== realPublic && !realFile.startsWith(realPublic + path.sep)) {
        sendJson(req, res, 403, { error: 'Forbidden' });
        return;
      }
      fileToServe = realFile;
    }
  } catch {
    fileToServe = null;
  }

  if (!fileToServe) {
    const indexFile = path.join(PUBLIC_DIR, 'index.html');
    if (!fs.existsSync(indexFile)) {
      sendText(req, res, 404, 'Not found', 'text/plain; charset=utf-8');
      return;
    }
    fileToServe = indexFile;
  }

  const ext = path.extname(fileToServe).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    ...SECURITY_HEADERS,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(fileToServe).pipe(res);
}

getDb();

const server = http.createServer(async (req, res) => {
  try {
    if (!hostAllowed(req)) {
      sendJson(req, res, 403, { error: 'Host not allowed', code: 'FORBIDDEN_HOST' });
      return;
    }
    if (rateLimited(req)) {
      sendJson(req, res, 429, { error: 'Too many requests', code: 'RATE_LIMITED' },
        { 'Retry-After': '60' });
      return;
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    serveStatic(req, res, url);
  } catch (err) {
    sendError(req, res, err);
    if (err?.status === 413) req.destroy();
  }
});

server.headersTimeout = 10000;
server.requestTimeout = 60000;
server.keepAliveTimeout = 5000;

server.listen(PORT, HOST, () => {
  const loopbackBind = ['127.0.0.1', '::1', 'localhost'].includes(HOST);
  const extraHosts = [...ALLOWED_HOSTS].filter((h) => !['localhost', '127.0.0.1', '::1'].includes(h));
  console.log(`MarkBridge server listening on ${HOST}:${PORT} (allowed hosts: ${[...ALLOWED_HOSTS].join(', ')})`);
  if (loopbackBind) {
    // Pairing URL with the token is only printed for loopback binds, where
    // the log is on the same machine as the only possible client.
    console.log(`Open http://127.0.0.1:${PORT}/?token=${AUTH_TOKEN} once to pair the web UI.`);
  } else {
    // Non-loopback: never print the token (it would land in service logs).
    console.log('Token not printed for non-loopback binds; read it from the data directory token file (or MARKBRIDGE_TOKEN).');
    if (!extraHosts.length) {
      console.warn('WARNING: bound beyond loopback but MARKBRIDGE_ALLOWED_HOSTS is empty — LAN/Tailscale clients will get 403. Set MARKBRIDGE_ALLOWED_HOSTS to the hostname/IP clients will use.');
    }
    console.warn('Plain HTTP + bearer token is the LAN/Tailscale model. Do NOT expose this port to the internet without a TLS reverse proxy.');
  }
  console.log('API clients send Authorization: Bearer <token>.');
});
