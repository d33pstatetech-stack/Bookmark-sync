/**
 * Cross-browser native bookmarks sync core.
 * Works with Chrome, Edge, Brave, Arc, Opera, Vivaldi, and Firefox MV3.
 *
 * Tree shape (shared with the MarkBridge server):
 *   { bar: Node[], other: Node[], mobile: Node[], menu: Node[] }
 *   Node: { id, type: 'bookmark'|'folder'|'separator', title, url?,
 *           children?, dateAdded?, guid?, tags?, category? }
 *
 * Safety properties:
 * - Reads ALL roots (bar/other/mobile/menu); root detection is id/guid
 *   primary with a title fallback.
 * - Bookmarklets (javascript:/place:/data:) and separators are PRESERVED in
 *   the local read (so local backups contain them) and reported via
 *   `unsafe`, because the server schema drops them: callers must refuse a
 *   pull while they exist instead of silently deleting them.
 * - Replace is staged: the incoming tree is built under a temporary staging
 *   folder first, then swapped into the real roots. A failure before the
 *   swap leaves the current bookmarks untouched; a failure during the swap
 *   attempts a rollback from the caller-supplied backup tree.
 * - Counts are honest: { created, createdFolders, skipped: [...] } reflects
 *   what was actually created, never the incoming count.
 */

export const api = globalThis.browser ?? globalThis.chrome;

export const ROOT_KEYS = ['bar', 'other', 'mobile', 'menu'];

export function detectBrowserKind() {
  const ua = navigator.userAgent || '';
  if (/Edg\//.test(ua)) return 'edge';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/Vivaldi\//.test(ua)) return 'vivaldi';
  // Brave's UA is indistinguishable from Chrome's; navigator.brave is the
  // supported signal. Arc has no reliable signal and reports as 'chrome' —
  // the popup treats Chromium-family kinds as interchangeable for profile
  // filtering, so Arc users can still select an 'arc' profile.
  if (navigator.brave) return 'brave';
  if (/OPR\//.test(ua)) return 'chrome';
  if (/Chrome\//.test(ua)) return 'chrome';
  if (/Safari\//.test(ua)) return 'safari';
  return 'chrome';
}

export const CHROMIUM_KINDS = new Set(['chrome', 'edge', 'brave', 'arc', 'vivaldi']);

// ---------------------------------------------------------------------------
// Root classification: id/guid primary, folderType next, title fallback.
// Firefox root ids/guids look like toolbar_____ / unfiled_____ /
// mobile______ / menu________ (underscore padding varies), Chromium uses
// '1'/'2'/'3'. The Firefox Tags root is deliberately NOT classified: it is
// never read, cleared, or written.
// ---------------------------------------------------------------------------

const ROOT_ID_PATTERNS = [
  ['bar', /^(1|toolbar_+|bookmarks[-_ ]?bar|bookmark_bar)$/i],
  ['other', /^(2|unfiled_+|other[-_ ]?bookmarks)$/i],
  ['mobile', /^(3|mobile_+|mobile[-_ ]?bookmarks)$/i],
  ['menu', /^(menu_+|bookmarks[-_ ]?menu|menu[-_ ]?bookmarks)$/i],
];

const ROOT_FOLDER_TYPES = {
  'bookmarks-bar': 'bar',
  'bookmarks-toolbar': 'bar',
  toolbar: 'bar',
  other: 'other',
  unfiled: 'other',
  mobile: 'mobile',
  menu: 'menu',
};

const ROOT_TITLES = {
  'bookmarks bar': 'bar',
  'bookmarks toolbar': 'bar',
  'favorites bar': 'bar',
  'favourites bar': 'bar',
  'other bookmarks': 'other',
  'unfiled bookmarks': 'other',
  'other favorites': 'other',
  'other favourites': 'other',
  'mobile bookmarks': 'mobile',
  'bookmarks menu': 'menu',
  menu: 'menu',
};

function classifyRoot(node) {
  if (!node) return null;
  for (const candidate of [node.id, node.guid]) {
    if (typeof candidate !== 'string') continue;
    // Never claim the Firefox Tags root.
    if (/^tags_+$/i.test(candidate)) return null;
    for (const [key, pattern] of ROOT_ID_PATTERNS) {
      if (pattern.test(candidate)) return key;
    }
  }
  if (typeof node.folderType === 'string') {
    const key = ROOT_FOLDER_TYPES[node.folderType.toLowerCase()];
    if (key) return key;
  }
  const title = (node.title || '').trim().toLowerCase();
  return ROOT_TITLES[title] || null;
}

// ---------------------------------------------------------------------------
// Unsafe local items: things the server schema cannot represent (it drops
// non-http/https/ftp URLs), so a pull would silently delete them.
// ---------------------------------------------------------------------------

const UNSAFE_SCHEME = /^(javascript|place|data):/i;
const ALLOWED_SCHEME = /^(https?|ftp):/i;

export function urlScheme(url) {
  const match = /^\s*([a-z][a-z0-9+.-]*):/i.exec(String(url || ''));
  return match ? match[1].toLowerCase() : '';
}

export function isUnsafeUrl(url) {
  return UNSAFE_SCHEME.test(String(url || '').trim());
}

export function isAllowedUrl(url) {
  return ALLOWED_SCHEME.test(String(url || '').trim());
}

/**
 * Scan a MarkBridge tree for bookmarklets/separators.
 * Returns { bookmarklets, separators, total, items: [{kind,title,url}] }.
 */
export function findUnsafeItems(tree) {
  const items = [];
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (!node) continue;
      if (node.type === 'separator') {
        items.push({ kind: 'separator', title: node.title || '(separator)', url: '' });
      } else if (node.url && isUnsafeUrl(node.url)) {
        items.push({ kind: 'bookmarklet', title: node.title || node.url, url: node.url });
      }
      if (Array.isArray(node.children)) walk(node.children);
    }
  };
  for (const key of ROOT_KEYS) walk(tree?.[key]);
  const bookmarklets = items.filter((i) => i.kind === 'bookmarklet').length;
  const separators = items.length - bookmarklets;
  return { bookmarklets, separators, total: items.length, items };
}

// ---------------------------------------------------------------------------
// Reading the native tree
// ---------------------------------------------------------------------------

function convertNativeNode(node) {
  if (!node) return null;
  if (node.type === 'separator') {
    return { id: `s_${node.id}`, type: 'separator', title: node.title || '' };
  }
  if (node.url) {
    // Keep EVERY url here (including javascript:/place:/data:) so local
    // backups are complete. The server drops non-allowlisted schemes on
    // push; findUnsafeItems() lets callers refuse a destructive pull.
    const converted = {
      id: `b_${node.id}`,
      type: 'bookmark',
      title: node.title ?? '',
      url: node.url,
      dateAdded: node.dateAdded || Date.now(),
    };
    if (node.guid) converted.guid = node.guid;
    if (Array.isArray(node.tags) && node.tags.length) converted.tags = node.tags;
    if (node.category) converted.category = node.category;
    return converted;
  }
  if (Array.isArray(node.children)) {
    const converted = {
      id: `f_${node.id}`,
      type: 'folder',
      title: node.title ?? '',
      children: node.children.map(convertNativeNode).filter(Boolean),
      dateAdded: node.dateAdded || Date.now(),
    };
    if (node.guid) converted.guid = node.guid;
    if (node.category) converted.category = node.category;
    return converted;
  }
  // Neither url nor children: a separator-like node in some browsers.
  return { id: `s_${node.id}`, type: 'separator', title: node.title || '' };
}

/**
 * Read the full native tree.
 * Returns { tree, rootIds: {bar,other,mobile,menu}, unsafe }.
 * rootIds values are null when the browser has no such root.
 */
export async function readNativeBookmarksTree() {
  const roots = await api.bookmarks.getTree();
  const root = roots?.[0];
  const tree = { bar: [], other: [], mobile: [], menu: [] };
  const rootIds = { bar: null, other: null, mobile: null, menu: null };

  for (const child of root?.children || []) {
    const key = classifyRoot(child);
    if (!key || rootIds[key]) continue; // unclassified (e.g. Tags) or duplicate
    rootIds[key] = child.id;
    tree[key] = (child.children || []).map(convertNativeNode).filter(Boolean);
  }

  return { tree, rootIds, unsafe: findUnsafeItems(tree) };
}

// ---------------------------------------------------------------------------
// Counting + hashing
// ---------------------------------------------------------------------------

export function countTree(tree) {
  let bookmarks = 0;
  let folders = 0;
  let separators = 0;
  const walk = (nodes) => {
    for (const n of nodes || []) {
      if (!n) continue;
      if (n.type === 'folder' || Array.isArray(n.children)) {
        folders++;
        walk(n.children);
      } else if (n.type === 'separator') {
        separators++;
      } else {
        bookmarks++;
      }
    }
  };
  for (const key of ROOT_KEYS) walk(tree?.[key]);
  return { bookmarks, folders, separators, total: bookmarks + folders + separators };
}

export function countTreeByRoot(tree) {
  const out = {};
  for (const key of ROOT_KEYS) out[key] = countTree({ [key]: tree?.[key] || [] });
  return out;
}

/**
 * Stable content hash of a tree (FNV-1a over a canonical serialization).
 * Ignores ids/guids/dateAdded so a tree re-read after writing hashes the
 * same as the local state it produced; used for local-divergence detection.
 */
export function hashTree(tree) {
  const canonicalNode = (node) => {
    if (!node) return null;
    if (node.type === 'separator') return ['s', node.title || ''];
    if (Array.isArray(node.children) || node.type === 'folder') {
      return ['f', node.title || '', (node.children || []).map(canonicalNode)];
    }
    return ['b', node.title || '', node.url || ''];
  };
  const canonical = ROOT_KEYS.map((key) => (tree?.[key] || []).map(canonicalNode));
  const text = JSON.stringify(canonical);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${hash.toString(16).padStart(8, '0')}:${text.length}`;
}

// ---------------------------------------------------------------------------
// Writing (staged replace with rollback)
// ---------------------------------------------------------------------------

function skippedEntry(node, reason) {
  return { title: node?.title || node?.url || '(untitled)', url: node?.url || '', reason };
}

function countDescendantBookmarks(node) {
  if (!node) return 0;
  if (node.type === 'folder' || Array.isArray(node.children)) {
    return (node.children || []).reduce((sum, c) => sum + countDescendantBookmarks(c), 0);
  }
  return node.type === 'separator' ? 0 : 1;
}

async function createBookmark(parentId, node) {
  const base = { parentId, title: node.title ?? '', url: node.url };
  // Pass dateAdded where supported; some browsers reject unknown fields,
  // so fall back to creating without it.
  if (typeof node.dateAdded === 'number' && node.dateAdded > 0) {
    try {
      return await api.bookmarks.create({ ...base, dateAdded: node.dateAdded });
    } catch {
      // fall through to plain create
    }
  }
  return api.bookmarks.create(base);
}

/**
 * Write nodes under parentId, collecting honest created/skipped tallies.
 * Per-item failures (folder or bookmark) are caught and recorded; a failed
 * folder records its whole subtree as skipped.
 */
async function writeNodes(parentId, nodes, result, { allowUnsafeUrls }) {
  for (const node of nodes || []) {
    if (!node) continue;
    if (node.type === 'separator') {
      try {
        await api.bookmarks.create({ parentId, type: 'separator', title: node.title || '' });
        result.createdSeparators++;
      } catch (err) {
        result.skipped.push(skippedEntry(node, `separator not supported by this browser (${err?.message || err})`));
      }
      continue;
    }
    if (node.type === 'folder' || Array.isArray(node.children)) {
      let folder;
      try {
        folder = await api.bookmarks.create({ parentId, title: node.title || 'Folder' });
        result.createdFolders++;
      } catch (err) {
        result.skipped.push(skippedEntry(node, `folder create failed: ${err?.message || err}`));
        const lost = countDescendantBookmarks(node);
        if (lost > 0) {
          result.skipped.push({
            title: node.title || 'Folder',
            url: '',
            reason: `${lost} bookmark(s) inside the failed folder were not created`,
          });
        }
        continue;
      }
      await writeNodes(folder.id, node.children || [], result, { allowUnsafeUrls });
      continue;
    }
    if (node.url) {
      if (!allowUnsafeUrls && !isAllowedUrl(node.url)) {
        result.skipped.push(skippedEntry(node, `unsupported URL scheme "${urlScheme(node.url) || 'none'}:" (server only syncs http/https/ftp)`));
        continue;
      }
      try {
        await createBookmark(parentId, node);
        result.created++;
      } catch (err) {
        result.skipped.push(skippedEntry(node, `bookmark create failed: ${err?.message || err}`));
      }
      continue;
    }
    result.skipped.push(skippedEntry(node, 'node has neither url nor children'));
  }
}

async function clearFolderChildren(parentId, keepId) {
  const children = await api.bookmarks.getChildren(parentId);
  for (const child of children || []) {
    if (keepId && child.id === keepId) continue;
    if (child.url || child.type === 'bookmark' || child.type === 'separator') {
      await api.bookmarks.remove(child.id);
    } else {
      await api.bookmarks.removeTree(child.id);
    }
  }
}

/**
 * Replace the native bar/other/mobile/menu roots with `incomingTree`.
 *
 * Staged: build everything under a temporary staging folder, then clear the
 * real roots and move the staged children in. On failure during the swap,
 * attempts rollback from options.rollbackTree (the pre-replace snapshot).
 * On failure before the swap, the current bookmarks are untouched.
 *
 * options:
 *   allowUnsafeUrls - write javascript:/place:/data: etc. (local restore)
 *   rollbackTree    - tree to restore if the swap fails midway
 *   _isRollback     - internal; prevents rollback recursion
 *
 * Returns { created, createdFolders, createdSeparators, skipped, warnings,
 *           counts: {bookmarks, folders, separators} }.
 * `created` is the number of bookmarks actually created.
 */
export async function replaceNativeBookmarksTree(incomingTree, options = {}) {
  const { allowUnsafeUrls = false, rollbackTree = null, _isRollback = false } = options;
  const { rootIds } = await readNativeBookmarksTree();
  if (!rootIds.bar) {
    throw new Error('Could not locate native Bookmarks Bar root folder.');
  }

  const warnings = [];
  const fallbackId = rootIds.other || rootIds.bar;

  // Plan: one entry per physical target root. Roots the browser lacks
  // (menu on Chromium, mobile/menu in some builds) merge into Other
  // Bookmarks with a warning instead of being dropped.
  const planByTarget = new Map();
  const addToPlan = (targetId, nodes, rootKey) => {
    if (!planByTarget.has(targetId)) planByTarget.set(targetId, { targetId, nodes: [], rootKeys: [] });
    const entry = planByTarget.get(targetId);
    entry.nodes.push(...(nodes || []));
    entry.rootKeys.push(rootKey);
  };
  addToPlan(rootIds.bar, incomingTree?.bar, 'bar');
  if (rootIds.other) {
    addToPlan(rootIds.other, incomingTree?.other, 'other');
  } else if ((incomingTree?.other || []).length) {
    warnings.push('No "Other bookmarks" root found; its bookmarks were written to the bookmarks bar.');
    addToPlan(rootIds.bar, incomingTree.other, 'other');
  }
  if (rootIds.mobile) {
    addToPlan(rootIds.mobile, incomingTree?.mobile, 'mobile');
  } else if ((incomingTree?.mobile || []).length) {
    warnings.push('No "Mobile bookmarks" root in this browser; mobile bookmarks were written into Other bookmarks.');
    addToPlan(fallbackId, incomingTree.mobile, 'mobile');
  }
  if (rootIds.menu) {
    addToPlan(rootIds.menu, incomingTree?.menu, 'menu');
  } else if ((incomingTree?.menu || []).length) {
    warnings.push('No "Bookmarks menu" root in this browser; menu bookmarks were written into Other bookmarks.');
    addToPlan(fallbackId, incomingTree.menu, 'menu');
  }
  // Always clear physical roots we own even if incoming side is empty,
  // so a pull of an empty root actually empties it.
  for (const key of ROOT_KEYS) {
    if (rootIds[key] && !planByTarget.has(rootIds[key])) addToPlan(rootIds[key], [], key);
  }
  const plan = [...planByTarget.values()];

  const result = { created: 0, createdFolders: 0, createdSeparators: 0, skipped: [], warnings };
  let stagingId = null;
  let swapStarted = false;

  try {
    // --- Stage -------------------------------------------------------------
    const stamp = new Date().toISOString();
    const staging = await api.bookmarks.create({
      parentId: fallbackId,
      title: `MarkBridge staging (safe to delete if left behind) — ${stamp}`,
    });
    stagingId = staging.id;

    const staged = [];
    for (const entry of plan) {
      const sub = await api.bookmarks.create({
        parentId: stagingId,
        title: entry.rootKeys.join('+'),
      });
      await writeNodes(sub.id, entry.nodes, result, { allowUnsafeUrls });
      staged.push({ ...entry, stagingSubId: sub.id });
    }

    // --- Swap --------------------------------------------------------------
    swapStarted = true;
    for (const entry of staged) {
      await clearFolderChildren(entry.targetId, stagingId);
    }
    for (const entry of staged) {
      const children = await api.bookmarks.getChildren(entry.stagingSubId);
      let index = 0;
      for (const child of children || []) {
        await api.bookmarks.move(child.id, { parentId: entry.targetId, index: index++ });
      }
    }

    // --- Cleanup -----------------------------------------------------------
    try {
      await api.bookmarks.removeTree(stagingId);
      stagingId = null;
    } catch (err) {
      warnings.push(`Could not remove the empty MarkBridge staging folder: ${err?.message || err}`);
    }
  } catch (err) {
    const message = err?.message || String(err);
    if (!swapStarted) {
      // Current bookmarks were never touched; just drop the staging folder.
      if (stagingId) {
        try { await api.bookmarks.removeTree(stagingId); } catch { /* best effort */ }
      }
      throw new Error(`Replace aborted before changing your bookmarks (staging failed): ${message}`);
    }
    // Swap was interrupted: roots may be half-replaced. Roll back.
    if (rollbackTree && !_isRollback) {
      try {
        await replaceNativeBookmarksTree(rollbackTree, { allowUnsafeUrls: true, _isRollback: true });
        if (stagingId) {
          try { await api.bookmarks.removeTree(stagingId); } catch { /* best effort */ }
        }
        throw new Error(`Replace failed midway (${message}); your previous bookmarks were restored from the pre-pull backup.`);
      } catch (rollbackErr) {
        if (rollbackErr?.message?.includes('restored from the pre-pull backup')) throw rollbackErr;
        throw new Error(
          `Replace failed midway (${message}) AND rollback failed (${rollbackErr?.message || rollbackErr}). ` +
          'The "MarkBridge staging" folder was left in Other bookmarks so nothing staged is lost; ' +
          'use Restore in the popup to recover from the local backup.'
        );
      }
    }
    throw new Error(
      `Replace failed midway (${message}). The "MarkBridge staging" folder was left in place; ` +
      'use Restore in the popup to recover from the local backup.'
    );
  }

  result.counts = {
    bookmarks: result.created,
    folders: result.createdFolders,
    separators: result.createdSeparators,
  };
  return result;
}
