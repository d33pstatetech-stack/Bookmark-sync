import crypto from 'node:crypto';
import { inferCategory } from './categorizer.js';

/**
 * Normalized MarkBridge tree schema:
 * {
 *   bar:    Node[],   // Bookmarks Bar / Toolbar
 *   other:  Node[],   // Other Bookmarks / Unfiled
 *   mobile: Node[],   // Mobile Bookmarks
 *   menu:   Node[],   // Bookmarks Menu (Firefox); merged into `other`
 *                     // on Chromium export (Chromium has no menu root)
 * }
 *
 * Node: { id, type: 'folder'|'bookmark', title, url?, children?,
 *         dateAdded, dateModified?, guid?, tags?, category?,
 *         description?, keyword?, charset?, meta_info? }
 * Empty titles are preserved (icon-only bookmarks); titles are not trimmed.
 */

export const ROOTS = ['bar', 'other', 'mobile', 'menu'];
export const MAX_DEPTH = 50;
export const MAX_NODES = 100000;
export const MAX_TITLE = 500;
export const MAX_DESCRIPTION = 2000;
export const MAX_URL = 8192;
export const MAX_TAGS = 50;
export const MAX_TAG_LENGTH = 100;

const WEBKIT_EPOCH_OFFSET_MS = 11644473600000;
const MAX_DATE_MS = 4102444800000; // 2100-01-01

export class FormatError extends Error {
  constructor(message, code = 'INVALID_FORMAT', status = 400) {
    super(message);
    this.name = 'FormatError';
    this.code = code;
    this.status = status;
  }
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function msToWebkitMicros(ms = Date.now()) {
  return String((Math.max(0, Number(ms) || Date.now()) + WEBKIT_EPOCH_OFFSET_MS) * 1000);
}

export function webkitMicrosToMs(micros) {
  const num = Number(micros);
  if (!Number.isFinite(num) || num <= 0) return Date.now();
  return Math.min(MAX_DATE_MS, Math.max(0, Math.round(num / 1000 - WEBKIT_EPOCH_OFFSET_MS)));
}

export function genId(prefix = 'n') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function emptyTree() {
  return { bar: [], other: [], mobile: [], menu: [] };
}

const ALLOWED_SCHEMES = new Set(['http', 'https', 'ftp']);

/**
 * Scheme allowlist: only http/https/ftp survive, canonicalized via
 * new URL().href. Leading C0 controls/whitespace are stripped and embedded
 * tab/CR/LF removed first (browsers strip those, so "java\tscript:" must
 * not slip past scheme detection). Bare domains become https://.
 * Everything else (javascript:, data:, file:, chrome:, place:, ...) -> ''.
 */
export function sanitizeUrl(url) {
  if (!url || typeof url !== 'string') return '';
  let s = url.replace(/[\t\r\n]/g, '').replace(/^[\u0000-\u0020]+/, '').replace(/[\u0000-\u0020]+$/, '');
  if (!s || s.length > MAX_URL) return '';

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(s);
  if (schemeMatch) {
    if (!ALLOWED_SCHEMES.has(schemeMatch[1].toLowerCase())) return '';
  } else if (s.startsWith('//')) {
    s = `https:${s}`;
  } else if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d{1,5})?(?:[/?#]|$)/i.test(s)
    || /^localhost(?::\d{1,5})?(?:[/?#]|$)/i.test(s)) {
    s = `https://${s}`;
  } else {
    return '';
  }

  try {
    const parsed = new URL(s);
    if (!ALLOWED_SCHEMES.has(parsed.protocol.slice(0, -1))) return '';
    if (!parsed.hostname) return '';
    const href = parsed.href;
    return href.length <= MAX_URL ? href : '';
  } catch {
    return '';
  }
}

function capString(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function validDateMs(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 && num <= MAX_DATE_MS ? Math.round(num) : null;
}

export function isValidGuid(guid) {
  return typeof guid === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(guid);
}

function isUuid(guid) {
  return typeof guid === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(guid);
}

function isFirefoxGuid(guid) {
  return typeof guid === 'string' && /^[A-Za-z0-9_-]{12}$/.test(guid);
}

export function sanitizeTags(tags) {
  let list = [];
  if (Array.isArray(tags)) list = tags;
  else if (typeof tags === 'string') list = tags.split(',');
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const tag = String(raw).trim().slice(0, MAX_TAG_LENGTH);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function sanitizeMetaInfo(meta) {
  if (!isPlainObject(meta)) return null;
  const out = {};
  let count = 0;
  for (const [key, value] of Object.entries(meta)) {
    if (count >= 20) break;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
    out[String(key).slice(0, 100)] = String(value).slice(0, 500);
    count++;
  }
  return count ? out : null;
}

/** Optional passthrough fields shared by folders and bookmarks. */
function optionalFields(node) {
  const out = {};
  if (isValidGuid(node.guid)) out.guid = node.guid;
  if (typeof node.description === 'string') out.description = node.description.slice(0, MAX_DESCRIPTION);
  const modified = validDateMs(node.dateModified);
  if (modified) out.dateModified = modified;
  const meta = sanitizeMetaInfo(node.meta_info ?? node.metaInfo);
  if (meta) out.meta_info = meta;
  return out;
}

function newCtx() {
  return { count: 0 };
}

function bumpCount(ctx) {
  ctx.count++;
  if (ctx.count > MAX_NODES) {
    throw new FormatError(`Bookmark tree exceeds ${MAX_NODES} nodes.`, 'TREE_TOO_LARGE');
  }
}

export function normalizeNode(node, seenIds = new Set(), ctx = newCtx(), depth = 1) {
  if (!isPlainObject(node)) return null;
  if (depth > MAX_DEPTH) {
    throw new FormatError(`Bookmark tree exceeds maximum depth of ${MAX_DEPTH}.`, 'TREE_TOO_DEEP');
  }
  bumpCount(ctx);

  const isFolder = node.type === 'folder'
    || node.type === 'text/x-moz-place-container'
    || (node.type !== 'bookmark' && node.type !== 'url' && node.type !== 'text/x-moz-place'
      && Array.isArray(node.children) && !node.url && !node.uri);

  let id = typeof node.id === 'string' && node.id.trim()
    ? node.id.trim().slice(0, 200)
    : genId(isFolder ? 'f' : 'b');
  if (seenIds.has(id)) id = genId(isFolder ? 'f' : 'b');
  seenIds.add(id);

  // Preserve title exactly (including empty); only cap length.
  const title = typeof node.title === 'string'
    ? node.title.slice(0, MAX_TITLE)
    : (typeof node.name === 'string' ? node.name.slice(0, MAX_TITLE) : '');
  const dateAdded = validDateMs(node.dateAdded) || Date.now();

  if (isFolder) {
    if (node.children !== undefined && !Array.isArray(node.children)) {
      throw new FormatError('Folder children must be an array.', 'INVALID_TREE');
    }
    const children = (node.children || [])
      .map((c) => normalizeNode(c, seenIds, ctx, depth + 1))
      .filter(Boolean);
    return { id, type: 'folder', title, children, dateAdded, ...optionalFields(node) };
  }

  const url = sanitizeUrl(node.url || node.uri || '');
  if (!url) return null; // disallowed scheme / garbage: node dropped

  const category = (typeof node.category === 'string' && node.category.trim())
    ? node.category.trim().slice(0, 100)
    : inferCategory(url, title);

  const out = {
    id,
    type: 'bookmark',
    title,
    url,
    category,
    tags: sanitizeTags(node.tags),
    dateAdded,
    ...optionalFields(node),
  };
  if (typeof node.keyword === 'string' && node.keyword) out.keyword = node.keyword.slice(0, MAX_TITLE);
  if (typeof node.charset === 'string' && node.charset) out.charset = node.charset.slice(0, 100);
  return out;
}

function isChromiumShape(data) {
  return isPlainObject(data) && isPlainObject(data.roots)
    && ['bookmark_bar', 'other', 'synced', 'custom_root'].some((k) => isPlainObject(data.roots[k]));
}

function isFirefoxShape(data) {
  return isPlainObject(data)
    && (data.guid === 'root________'
      || (data.type === 'text/x-moz-place-container' && Array.isArray(data.children)));
}

function hasRootArrays(data) {
  return isPlainObject(data) && ROOTS.some((k) => Array.isArray(data[k]));
}

export function normalizeTree(input) {
  if (Array.isArray(input)) {
    const seenIds = new Set();
    const ctx = newCtx();
    const tree = emptyTree();
    tree.bar = input.map((n) => normalizeNode(n, seenIds, ctx)).filter(Boolean);
    return tree;
  }
  if (!isPlainObject(input)) {
    throw new FormatError('Bookmark tree must be an object.', 'INVALID_TREE');
  }
  if (hasRootArrays(input) || ROOTS.some((k) => k in input)) {
    for (const root of ROOTS) {
      if (input[root] !== undefined && !Array.isArray(input[root])) {
        throw new FormatError(`Tree root "${root}" must be an array.`, 'INVALID_TREE');
      }
    }
    const seenIds = new Set();
    const ctx = newCtx();
    const tree = emptyTree();
    for (const root of ROOTS) {
      tree[root] = (input[root] || []).map((n) => normalizeNode(n, seenIds, ctx)).filter(Boolean);
    }
    return tree;
  }
  if (isChromiumShape(input)) return fromChromiumJson(input);
  if (isFirefoxShape(input)) return fromFirefoxJson(input);
  if (isPlainObject(input.tree)) return normalizeTree(input.tree);
  throw new FormatError('Unrecognized bookmark tree shape.', 'INVALID_TREE');
}

export function countTree(tree) {
  let bookmarks = 0;
  let folders = 0;
  const stack = [];
  for (const root of ROOTS) {
    if (Array.isArray(tree?.[root])) stack.push(...tree[root]);
  }
  const visited = new Set();
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || visited.has(node)) continue;
    visited.add(node);
    if (node.type === 'folder') {
      folders++;
      if (Array.isArray(node.children)) stack.push(...node.children);
    } else {
      bookmarks++;
    }
    if (visited.size > MAX_NODES + 1000) break;
  }
  return { bookmarks, folders };
}

export function flattenTree(tree, profileMeta = {}) {
  const items = [];
  for (const rootKey of ROOTS) {
    const walk = (nodes, folderPath, depth) => {
      if (depth > MAX_DEPTH + 5) return;
      for (const node of nodes || []) {
        if (node.type === 'folder') {
          walk(node.children, [...folderPath, node.title], depth + 1);
        } else {
          const item = {
            id: node.id,
            title: node.title,
            url: node.url,
            category: node.category || inferCategory(node.url, node.title),
            tags: node.tags || [],
            dateAdded: node.dateAdded || Date.now(),
            root: rootKey,
            folderPath: folderPath.join(' / '),
            folderSegments: folderPath,
            profileId: profileMeta.id,
            profileName: profileMeta.name,
            browserKind: profileMeta.browserKind,
            profileType: profileMeta.type,
          };
          if (node.guid) item.guid = node.guid;
          if (node.description) item.description = node.description;
          if (node.keyword) item.keyword = node.keyword;
          if (node.charset) item.charset = node.charset;
          items.push(item);
        }
      }
    };
    walk(tree?.[rootKey], [], 1);
  }
  return items;
}

/* ------------------------------------------------------------------ */
/* Chromium Bookmarks JSON (Chrome, Edge, Brave, Arc, Vivaldi, Opera) */
/* ------------------------------------------------------------------ */

function computeChromiumChecksum(roots) {
  // Exact MD5 algorithm used by Chromium's bookmark_codec.cc
  const hash = crypto.createHash('md5');
  const updateUtf8 = (str) => hash.update(Buffer.from(String(str), 'utf8'));
  const updateUtf16 = (str) => hash.update(Buffer.from(String(str), 'utf16le'));

  const digestNode = (node) => {
    if (!node) return;
    if (node.type === 'url') {
      updateUtf8(node.id);
      updateUtf16(node.name || '');
      updateUtf8('url');
      updateUtf8(node.url || '');
    } else if (node.type === 'folder') {
      updateUtf8(node.id);
      updateUtf16(node.name || '');
      updateUtf8('folder');
      if (Array.isArray(node.children)) {
        for (const child of node.children) digestNode(child);
      }
    }
  };

  digestNode(roots.bookmark_bar);
  digestNode(roots.other);
  digestNode(roots.synced);
  return hash.digest('hex');
}

export function toChromiumJson(tree) {
  // Root IDs 1/2/3 (bar/other/synced) are allocated before any children,
  // matching Chromium's permanent root IDs.
  let nextNumericId = 4;
  const allocId = () => String(nextNumericId++);

  const convertNode = (node, depth) => {
    if (depth > MAX_DEPTH + 5) throw new FormatError('Tree too deep to export.', 'TREE_TOO_DEEP');
    const id = allocId();
    const guid = isUuid(node.guid) ? node.guid : crypto.randomUUID();
    const dateAdded = msToWebkitMicros(node.dateAdded || Date.now());
    const meta = sanitizeMetaInfo(node.meta_info);

    if (node.type === 'folder') {
      const children = (node.children || []).map((c) => convertNode(c, depth + 1)).filter(Boolean);
      return {
        children,
        date_added: dateAdded,
        date_last_used: '0',
        date_modified: msToWebkitMicros(node.dateModified || node.dateAdded || Date.now()),
        guid,
        id,
        ...(meta ? { meta_info: meta } : {}),
        name: typeof node.title === 'string' ? node.title : '',
        type: 'folder',
      };
    }

    const url = sanitizeUrl(node.url || '');
    if (!url) return null; // never export a disallowed scheme
    return {
      date_added: dateAdded,
      date_last_used: '0',
      guid,
      id,
      ...(meta ? { meta_info: meta } : {}),
      name: typeof node.title === 'string' ? node.title : '',
      type: 'url',
      url,
    };
  };

  const nowMicros = msToWebkitMicros(Date.now());
  const rootNode = (id, guid, name, children) => ({
    children,
    date_added: nowMicros,
    date_last_used: '0',
    date_modified: nowMicros,
    guid,
    id,
    name,
    type: 'folder',
  });

  // Chromium has no menu root: menu children are exported under `other`.
  const roots = {
    bookmark_bar: rootNode('1', '0bc5d13f-2cba-5d74-951f-3f233fe6c908', 'Bookmarks bar',
      (tree?.bar || []).map((n) => convertNode(n, 1)).filter(Boolean)),
    other: rootNode('2', '82b081ec-3dd3-529c-8475-ab6c344590dd', 'Other bookmarks',
      [...(tree?.other || []), ...(tree?.menu || [])].map((n) => convertNode(n, 1)).filter(Boolean)),
    synced: rootNode('3', '4cf2e351-0e85-532b-bb37-df045d8f8d0f', 'Mobile bookmarks',
      (tree?.mobile || []).map((n) => convertNode(n, 1)).filter(Boolean)),
  };

  return { checksum: computeChromiumChecksum(roots), roots, version: 1 };
}

export function fromChromiumJson(data) {
  if (!isChromiumShape(data)) {
    throw new FormatError('Not a Chromium Bookmarks file: missing roots.bookmark_bar/other/synced.', 'INVALID_FORMAT');
  }
  const ctx = newCtx();
  const convert = (node, depth) => {
    if (!isPlainObject(node)) return null;
    if (depth > MAX_DEPTH) throw new FormatError(`Bookmark tree exceeds maximum depth of ${MAX_DEPTH}.`, 'TREE_TOO_DEEP');
    bumpCount(ctx);
    const title = typeof node.name === 'string' ? node.name.slice(0, MAX_TITLE) : '';
    const dateAdded = webkitMicrosToMs(node.date_added);
    const extras = {};
    if (isUuid(node.guid)) extras.guid = node.guid;
    const meta = sanitizeMetaInfo(node.meta_info);
    if (meta) extras.meta_info = meta;
    const modified = node.date_modified ? webkitMicrosToMs(node.date_modified) : null;
    if (modified) extras.dateModified = modified;

    if (node.type === 'folder') {
      if (node.children !== undefined && !Array.isArray(node.children)) {
        throw new FormatError('Chromium folder children must be an array.', 'INVALID_FORMAT');
      }
      return {
        id: genId('f'),
        type: 'folder',
        title,
        dateAdded,
        children: (node.children || []).map((c) => convert(c, depth + 1)).filter(Boolean),
        ...extras,
      };
    }
    if (node.type === 'url') {
      const url = sanitizeUrl(node.url || '');
      if (!url) return null;
      return {
        id: genId('b'),
        type: 'bookmark',
        title,
        url,
        category: inferCategory(url, title),
        tags: [],
        dateAdded,
        ...extras,
      };
    }
    return null; // unknown node type dropped
  };

  const roots = data.roots;
  const rootChildren = (root) => {
    if (!isPlainObject(root)) return [];
    if (root.children !== undefined && !Array.isArray(root.children)) {
      throw new FormatError('Chromium root children must be an array.', 'INVALID_FORMAT');
    }
    return (root.children || []).map((c) => convert(c, 1)).filter(Boolean);
  };

  const tree = emptyTree();
  tree.bar = rootChildren(roots.bookmark_bar);
  tree.other = rootChildren(roots.other);
  tree.mobile = rootChildren(roots.synced);
  // custom_root (rare) has no MarkBridge equivalent; merge into other.
  if (isPlainObject(roots.custom_root)) tree.other.push(...rootChildren(roots.custom_root));
  return tree;
}

/* ------------------------------------------------------------------ */
/* Firefox JSON Backup                                                 */
/* ------------------------------------------------------------------ */

const FIREFOX_ROOT_GUIDS = {
  toolbar_____: 'bar',
  unfiled_____: 'other',
  menu_____: 'menu',
  mobile______: 'mobile',
  // NOTE: Firefox's tags root (tags_______) merges into `other` — tag
  // folders become plain folders there and may duplicate bookmarks that
  // are also filed elsewhere. There is no tags root in the schema.
  tags_______: 'other',
};
const FIREFOX_ROOT_FIELDS = {
  toolbarFolder: 'bar',
  unfiledBookmarksFolder: 'other',
  bookmarksMenuFolder: 'menu',
  menuFolder: 'menu',
  mobileFolder: 'mobile',
  tagsFolder: 'other', // see note above
};

function firefoxDescription(node) {
  if (typeof node.description === 'string') return node.description.slice(0, MAX_DESCRIPTION);
  if (Array.isArray(node.annos)) {
    for (const anno of node.annos) {
      if (anno && typeof anno === 'object'
        && typeof anno.name === 'string' && anno.name.includes('description')
        && typeof anno.value === 'string') {
        return anno.value.slice(0, MAX_DESCRIPTION);
      }
    }
  }
  return null;
}

export function fromFirefoxJson(root) {
  if (!isFirefoxShape(root)) {
    throw new FormatError('Not a Firefox bookmarks backup: missing places root container.', 'INVALID_FORMAT');
  }
  const ctx = newCtx();
  const convert = (node, depth) => {
    if (!isPlainObject(node)) return null;
    if (depth > MAX_DEPTH) throw new FormatError(`Bookmark tree exceeds maximum depth of ${MAX_DEPTH}.`, 'TREE_TOO_DEEP');
    bumpCount(ctx);
    const title = typeof node.title === 'string' ? node.title.slice(0, MAX_TITLE) : '';
    const dateAdded = validDateMs(Number(node.dateAdded) / 1000) || Date.now();
    const extras = {};
    if (isFirefoxGuid(node.guid)) extras.guid = node.guid;
    const modified = validDateMs(Number(node.lastModified) / 1000);
    if (modified) extras.dateModified = modified;
    const description = firefoxDescription(node);
    if (description !== null) extras.description = description;

    if (node.type === 'text/x-moz-place-container' || node.typeCode === 2) {
      if (node.children !== undefined && !Array.isArray(node.children)) {
        throw new FormatError('Firefox folder children must be an array.', 'INVALID_FORMAT');
      }
      return {
        id: genId('f'),
        type: 'folder',
        title,
        dateAdded,
        children: (node.children || []).map((c) => convert(c, depth + 1)).filter(Boolean),
        ...extras,
      };
    }
    if (node.type === 'text/x-moz-place' || node.typeCode === 1) {
      const url = sanitizeUrl(node.uri || '');
      if (!url) return null; // place:, javascript:, etc. dropped
      const out = {
        id: genId('b'),
        type: 'bookmark',
        title,
        url,
        category: inferCategory(url, title),
        tags: sanitizeTags(node.tags),
        dateAdded,
        ...extras,
      };
      if (typeof node.keyword === 'string' && node.keyword) out.keyword = node.keyword.slice(0, MAX_TITLE);
      if (typeof node.charset === 'string' && node.charset) out.charset = node.charset.slice(0, 100);
      return out;
    }
    return null; // separators and unknown types dropped
  };

  const tree = emptyTree();
  const children = Array.isArray(root.children) ? root.children : [];
  const hasKnownRoots = children.some((c) => isPlainObject(c)
    && (FIREFOX_ROOT_GUIDS[c.guid] || FIREFOX_ROOT_FIELDS[c.root]));

  if (!hasKnownRoots && root.guid !== 'root________') {
    // A bare container export: treat its children as the toolbar.
    tree.bar = children.map((c) => convert(c, 1)).filter(Boolean);
    return tree;
  }

  for (const child of children) {
    if (!isPlainObject(child)) continue;
    const rootKey = FIREFOX_ROOT_GUIDS[child.guid] || FIREFOX_ROOT_FIELDS[child.root] || 'other';
    if (child.children !== undefined && !Array.isArray(child.children)) {
      throw new FormatError('Firefox root children must be an array.', 'INVALID_FORMAT');
    }
    tree[rootKey].push(...(child.children || []).map((c) => convert(c, 1)).filter(Boolean));
  }
  return tree;
}

function genFirefoxGuid() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  const bytes = crypto.randomBytes(12);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

export function toFirefoxJson(tree) {
  // Places root + four root folders get IDs 1..5 before any children.
  let idSeq = 6;
  const convert = (node, index, depth) => {
    if (depth > MAX_DEPTH + 5) throw new FormatError('Tree too deep to export.', 'TREE_TOO_DEEP');
    const guid = isFirefoxGuid(node.guid) ? node.guid : genFirefoxGuid();
    const dateAdded = (validDateMs(node.dateAdded) || Date.now()) * 1000;
    const lastModified = (validDateMs(node.dateModified) || validDateMs(node.dateAdded) || Date.now()) * 1000;
    const title = typeof node.title === 'string' ? node.title : '';
    const annos = typeof node.description === 'string' && node.description
      ? [{ name: 'bookmarkProperties/description', flags: 0, expires: 4, mimeType: null, type: 3, value: node.description }]
      : null;

    if (node.type === 'folder') {
      const children = (node.children || []).map((c, i) => convert(c, i, depth + 1)).filter(Boolean);
      return {
        guid,
        title,
        index,
        dateAdded,
        lastModified,
        id: idSeq++,
        typeCode: 2,
        type: 'text/x-moz-place-container',
        ...(annos ? { annos } : {}),
        children,
      };
    }
    const url = sanitizeUrl(node.url || '');
    if (!url) return null;
    return {
      guid,
      title,
      index,
      dateAdded,
      lastModified,
      id: idSeq++,
      typeCode: 1,
      type: 'text/x-moz-place',
      uri: url,
      ...(node.tags?.length ? { tags: sanitizeTags(node.tags).join(',') } : {}),
      ...(typeof node.keyword === 'string' && node.keyword ? { keyword: node.keyword } : {}),
      ...(typeof node.charset === 'string' && node.charset ? { charset: node.charset } : {}),
      ...(annos ? { annos } : {}),
    };
  };

  const nowMicros = Date.now() * 1000;
  const rootFolder = (id, guid, title, index, rootField, nodes) => ({
    guid,
    title,
    index,
    dateAdded: nowMicros,
    lastModified: nowMicros,
    id,
    typeCode: 2,
    type: 'text/x-moz-place-container',
    root: rootField,
    children: (nodes || []).map((n, i) => convert(n, i, 1)).filter(Boolean),
  });

  return {
    guid: 'root________',
    title: '',
    index: 0,
    dateAdded: nowMicros,
    lastModified: nowMicros,
    id: 1,
    typeCode: 2,
    type: 'text/x-moz-place-container',
    root: 'placesRoot',
    children: [
      rootFolder(2, 'menu_____', 'Bookmarks Menu', 0, 'bookmarksMenuFolder', tree?.menu),
      rootFolder(3, 'toolbar_____', 'Bookmarks Toolbar', 1, 'toolbarFolder', tree?.bar),
      rootFolder(4, 'unfiled_____', 'Other Bookmarks', 2, 'unfiledBookmarksFolder', tree?.other),
      rootFolder(5, 'mobile______', 'Mobile Bookmarks', 3, 'mobileFolder', tree?.mobile),
    ],
  };
}

/* ------------------------------------------------------------------ */
/* Netscape Bookmark HTML (Universal import/export across browsers)    */
/* ------------------------------------------------------------------ */

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function unescapeHtml(str) {
  return String(str ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&amp;/gi, '&');
}

function safeCodePoint(cp) {
  try {
    return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  } catch {
    return '';
  }
}

export function toNetscapeHtml(tree, title = 'MarkBridge Bookmarks') {
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file by MarkBridge. -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    `<TITLE>${escapeHtml(title)}</TITLE>`,
    `<H1>${escapeHtml(title)}</H1>`,
    '<DL><p>',
  ];

  const writeNodes = (nodes, indent, depth) => {
    if (depth > MAX_DEPTH + 5) throw new FormatError('Tree too deep to export.', 'TREE_TOO_DEEP');
    const pad = '    '.repeat(indent);
    for (const node of nodes || []) {
      const ts = Math.floor((validDateMs(node.dateAdded) || Date.now()) / 1000);
      const modTs = Math.floor((validDateMs(node.dateModified) || validDateMs(node.dateAdded) || Date.now()) / 1000);
      if (node.type === 'folder') {
        lines.push(`${pad}<DT><H3 ADD_DATE="${ts}" LAST_MODIFIED="${modTs}">${escapeHtml(node.title ?? '')}</H3>`);
        if (node.description) lines.push(`${pad}<DD>${escapeHtml(node.description)}`);
        lines.push(`${pad}<DL><p>`);
        writeNodes(node.children, indent + 1, depth + 1);
        lines.push(`${pad}</DL><p>`);
      } else {
        const url = sanitizeUrl(node.url || '');
        if (!url) continue;
        const tagsAttr = node.tags?.length ? ` TAGS="${escapeHtml(sanitizeTags(node.tags).join(','))}"` : '';
        const keywordAttr = node.keyword ? ` SHORTCUTURL="${escapeHtml(node.keyword)}"` : '';
        const charsetAttr = node.charset ? ` CHARSET="${escapeHtml(node.charset)}"` : '';
        lines.push(`${pad}<DT><A HREF="${escapeHtml(url)}" ADD_DATE="${ts}" LAST_MODIFIED="${modTs}"${tagsAttr}${keywordAttr}${charsetAttr}>${escapeHtml(node.title ?? '')}</A>`);
        if (node.description) lines.push(`${pad}<DD>${escapeHtml(node.description)}`);
      }
    }
  };

  const nowTs = Math.floor(Date.now() / 1000);
  const writeRoot = (rootKey, label, extraAttrs = '') => {
    lines.push(`    <DT><H3 ADD_DATE="${nowTs}" LAST_MODIFIED="${nowTs}" MARKBRIDGE_ROOT="${rootKey}"${extraAttrs}>${label}</H3>`);
    lines.push('    <DL><p>');
    writeNodes(tree?.[rootKey], 2, 1);
    lines.push('    </DL><p>');
  };

  writeRoot('bar', 'Bookmarks bar', ' PERSONAL_TOOLBAR_FOLDER="true"');
  if (tree?.menu?.length) writeRoot('menu', 'Bookmarks Menu');
  if (tree?.other?.length) writeRoot('other', 'Other bookmarks');
  if (tree?.mobile?.length) writeRoot('mobile', 'Mobile bookmarks');

  lines.push('</DL><p>');
  return lines.join('\n') + '\n';
}

function parseAttrs(attrText) {
  const attrs = {};
  const re = /([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

function netscapeTitle(rawText) {
  const text = unescapeHtml(rawText ?? '');
  // Single-line titles keep their exact spacing; multi-line captures are
  // file formatting, so collapse the surrounding whitespace there.
  const cleaned = /[\r\n]/.test(text) ? text.trim() : text;
  return cleaned.slice(0, MAX_TITLE);
}

export function fromNetscapeHtml(html) {
  if (typeof html !== 'string' || !/<\s*(dl|dt|h3|a)\b/i.test(html)) {
    throw new FormatError('Not a Netscape bookmark file: no bookmark markup found.', 'INVALID_FORMAT');
  }
  const tree = emptyTree();
  const ctx = newCtx();
  const stack = [{ target: tree.bar }];
  let pendingFolder = null;
  let lastNode = null;

  // Tokenize only structural tags; text between an open tag and the next
  // structural tag is the title, so unescaped "<" in titles survives.
  const tokenRegex = /<(\/?)(dl|dt|h3|a|dd)\b([^>]*)>/gi;
  const tokens = [];
  let match;
  while ((match = tokenRegex.exec(html)) !== null) {
    tokens.push({
      isClose: match[1] === '/',
      tag: match[2].toLowerCase(),
      attrs: match[3] || '',
      start: match.index,
      end: match.index + match[0].length,
    });
  }

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const nextStart = i + 1 < tokens.length ? tokens[i + 1].start : html.length;
    const rawText = html.slice(token.end, nextStart);

    if (token.tag === 'dl') {
      if (!token.isClose) {
        if (pendingFolder) {
          stack.push(pendingFolder);
          pendingFolder = null;
        } else if (stack.length > 1 || i > 0) {
          stack.push({ target: stack[stack.length - 1].target });
        }
        if (stack.length > MAX_DEPTH + 2) {
          throw new FormatError(`Bookmark tree exceeds maximum depth of ${MAX_DEPTH}.`, 'TREE_TOO_DEEP');
        }
      } else if (stack.length > 1) {
        stack.pop();
      }
      continue;
    }

    if (token.tag === 'h3' && !token.isClose) {
      pendingFolder = null; // previous folder had no <DL>: it was empty
      const attrs = parseAttrs(token.attrs);
      const folderName = netscapeTitle(rawText);
      const addDate = validDateMs(Number(attrs.add_date) * 1000);
      const modDate = validDateMs(Number(attrs.last_modified) * 1000);

      // Route to a root ONLY on explicit markers: PERSONAL_TOOLBAR_FOLDER
      // or our own MARKBRIDGE_ROOT. A folder merely named "Other
      // bookmarks" is a regular folder (it lands in the bar at top level).
      let rootKey = null;
      if (stack.length === 1) {
        if (/^true$/i.test(attrs.personal_toolbar_folder || '')) rootKey = 'bar';
        else if (ROOTS.includes((attrs.markbridge_root || '').toLowerCase())) {
          rootKey = attrs.markbridge_root.toLowerCase();
        }
      }

      if (rootKey) {
        pendingFolder = { target: tree[rootKey] };
        lastNode = null;
      } else {
        bumpCount(ctx);
        const folder = {
          id: genId('f'),
          type: 'folder',
          title: folderName,
          dateAdded: addDate || Date.now(),
          children: [],
        };
        if (modDate) folder.dateModified = modDate;
        stack[stack.length - 1].target.push(folder);
        pendingFolder = { target: folder.children };
        lastNode = folder;
      }
      continue;
    }

    if (token.tag === 'a' && !token.isClose) {
      pendingFolder = null;
      const attrs = parseAttrs(token.attrs);
      if (!attrs.href) continue;
      const url = sanitizeUrl(unescapeHtml(attrs.href));
      if (!url) continue; // javascript:/data:/place: (any case) dropped
      bumpCount(ctx);
      const title = netscapeTitle(rawText);
      const node = {
        id: genId('b'),
        type: 'bookmark',
        title,
        url,
        category: inferCategory(url, title),
        tags: sanitizeTags(attrs.tags ? unescapeHtml(attrs.tags) : []),
        dateAdded: validDateMs(Number(attrs.add_date) * 1000) || Date.now(),
      };
      const modDate = validDateMs(Number(attrs.last_modified) * 1000);
      if (modDate) node.dateModified = modDate;
      if (attrs.shortcuturl) node.keyword = unescapeHtml(attrs.shortcuturl).slice(0, MAX_TITLE);
      if (attrs.charset) node.charset = unescapeHtml(attrs.charset).slice(0, 100);
      stack[stack.length - 1].target.push(node);
      lastNode = node;
      continue;
    }

    if (token.tag === 'dd' && !token.isClose && lastNode) {
      const description = unescapeHtml(rawText).trim().slice(0, MAX_DESCRIPTION);
      if (description) lastNode.description = description;
    }
  }

  return tree;
}

/* ------------------------------------------------------------------ */
/* Import dispatch with per-format shape validation                    */
/* ------------------------------------------------------------------ */

function parseJsonContent(content, formatLabel) {
  if (typeof content === 'string') {
    try {
      return JSON.parse(content);
    } catch {
      throw new FormatError(`Invalid JSON for ${formatLabel} import.`, 'INVALID_FORMAT');
    }
  }
  return content;
}

export function parseImportedBookmarks(content, format = 'auto') {
  const fmt = typeof format === 'string' ? format.toLowerCase() : 'auto';

  if (fmt === 'netscape' || fmt === 'html') {
    if (typeof content !== 'string') {
      throw new FormatError('Netscape import requires HTML text content.', 'INVALID_FORMAT');
    }
    return { formatDetected: 'netscape', tree: fromNetscapeHtml(content) };
  }
  if (fmt === 'chromium') {
    return { formatDetected: 'chromium', tree: fromChromiumJson(parseJsonContent(content, 'Chromium')) };
  }
  if (fmt === 'firefox') {
    return { formatDetected: 'firefox', tree: fromFirefoxJson(parseJsonContent(content, 'Firefox')) };
  }
  if (fmt === 'markbridge') {
    const parsed = parseJsonContent(content, 'MarkBridge');
    const inner = isPlainObject(parsed) && parsed.tree !== undefined ? parsed.tree : parsed;
    if (!Array.isArray(inner) && !hasRootArrays(inner) && !isChromiumShape(inner) && !isFirefoxShape(inner)) {
      throw new FormatError('Not a MarkBridge export: missing bookmark tree roots.', 'INVALID_FORMAT');
    }
    return { formatDetected: 'markbridge', tree: normalizeTree(inner) };
  }
  if (fmt !== 'auto') {
    throw new FormatError(`Unknown import format: ${fmt}`, 'INVALID_FORMAT');
  }

  // auto
  if (typeof content === 'string') {
    const raw = content.trim();
    if (!raw) throw new FormatError('Import content is empty.', 'INVALID_FORMAT');
    if (/^<!doctype\s+netscape/i.test(raw) || /<\s*(dl|dt)\b/i.test(raw) || /<a\s+[^>]*href/i.test(raw)) {
      return { formatDetected: 'netscape', tree: fromNetscapeHtml(raw) };
    }
    return parseImportedBookmarks(parseJsonContent(raw, 'auto-detected'), 'auto');
  }
  if (Array.isArray(content)) {
    return { formatDetected: 'markbridge', tree: normalizeTree(content) };
  }
  if (isPlainObject(content)) {
    if (isChromiumShape(content)) return { formatDetected: 'chromium', tree: fromChromiumJson(content) };
    if (isFirefoxShape(content)) return { formatDetected: 'firefox', tree: fromFirefoxJson(content) };
    if (hasRootArrays(content)) return { formatDetected: 'markbridge', tree: normalizeTree(content) };
    if (content.tree !== undefined) return parseImportedBookmarks(content.tree, 'auto');
  }
  throw new FormatError('Unrecognized bookmark import shape.', 'INVALID_FORMAT');
}
