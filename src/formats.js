import crypto from 'node:crypto';
import { inferCategory } from './categorizer.js';

/**
 * Normalized MarkBridge tree schema:
 * {
 *   bar:    Node[],   // Bookmarks Bar / Toolbar
 *   other:  Node[],   // Other Bookmarks / Unfiled
 *   mobile: Node[],   // Mobile Bookmarks (optional)
 * }
 *
 * Where Node is:
 * - Folder:   { id, type: 'folder', title, children: Node[] }
 * - Bookmark: { id, type: 'bookmark', title, url, category?, tags?, dateAdded? }
 */

const WEBKIT_EPOCH_OFFSET_MS = 11644473600000;

export function msToWebkitMicros(ms = Date.now()) {
  return String((Math.max(0, Number(ms) || Date.now()) + WEBKIT_EPOCH_OFFSET_MS) * 1000);
}

export function webkitMicrosToMs(micros) {
  const num = Number(micros);
  if (!Number.isFinite(num) || num <= 0) return Date.now();
  return Math.max(0, Math.round(num / 1000 - WEBKIT_EPOCH_OFFSET_MS));
}

export function genId(prefix = 'n') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function emptyTree() {
  return { bar: [], other: [], mobile: [] };
}

export function sanitizeUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (/^(https?|ftp|file|chrome|about|edge|brave|arc):/i.test(trimmed)) {
    return trimmed;
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

export function normalizeNode(node, seenIds = new Set()) {
  if (!node || typeof node !== 'object') return null;

  let id = typeof node.id === 'string' && node.id.trim() ? node.id.trim() : genId(node.type === 'folder' ? 'f' : 'b');
  if (seenIds.has(id)) {
    id = genId(node.type === 'folder' ? 'f' : 'b');
  }
  seenIds.add(id);

  const title = String(node.title ?? '').trim() || (node.type === 'folder' || Array.isArray(node.children) ? 'Untitled Folder' : 'Untitled');
  const isFolder = node.type === 'folder' || (node.type !== 'bookmark' && node.type !== 'url' && Array.isArray(node.children) && !node.url);

  if (isFolder) {
    const children = Array.isArray(node.children)
      ? node.children.map((c) => normalizeNode(c, seenIds)).filter(Boolean)
      : [];
    return {
      id,
      type: 'folder',
      title,
      children,
      dateAdded: Number(node.dateAdded) || Date.now(),
    };
  }

  const url = sanitizeUrl(node.url || node.uri || '');
  if (!url) return null;

  const category = (typeof node.category === 'string' && node.category.trim())
    ? node.category.trim()
    : inferCategory(url, title);

  const tags = Array.isArray(node.tags)
    ? [...new Set(node.tags.map((t) => String(t).trim()).filter(Boolean))]
    : [];

  return {
    id,
    type: 'bookmark',
    title,
    url,
    category,
    tags,
    dateAdded: Number(node.dateAdded) || Date.now(),
  };
}

export function normalizeTree(input) {
  const seenIds = new Set();
  if (!input || typeof input !== 'object') return emptyTree();

  const normList = (arr) => (Array.isArray(arr) ? arr.map((n) => normalizeNode(n, seenIds)).filter(Boolean) : []);

  if (Array.isArray(input.bar) || Array.isArray(input.other) || Array.isArray(input.mobile)) {
    return {
      bar: normList(input.bar),
      other: normList(input.other),
      mobile: normList(input.mobile),
    };
  }

  // Handle raw Chromium Bookmarks JSON
  if (input.roots && typeof input.roots === 'object') {
    return fromChromiumJson(input);
  }

  // Handle Firefox JSON backup
  if (input.type === 'text/x-moz-place-container' || input.guid === 'root________') {
    return fromFirefoxJson(input);
  }

  // Handle flat array of nodes
  if (Array.isArray(input)) {
    return { bar: normList(input), other: [], mobile: [] };
  }

  return emptyTree();
}

export function countTree(tree) {
  let bookmarks = 0;
  let folders = 0;
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (node.type === 'folder') {
        folders++;
        walk(node.children);
      } else {
        bookmarks++;
      }
    }
  };
  walk(tree.bar);
  walk(tree.other);
  walk(tree.mobile);
  return { bookmarks, folders };
}

export function flattenTree(tree, profileMeta = {}) {
  const items = [];
  const walk = (nodes, rootKey, folderPath) => {
    for (const node of nodes || []) {
      if (node.type === 'folder') {
        walk(node.children, rootKey, [...folderPath, node.title]);
      } else {
        items.push({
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
        });
      }
    }
  };
  walk(tree.bar, 'bar', []);
  walk(tree.other, 'other', []);
  walk(tree.mobile, 'mobile', []);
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
  let nextNumericId = 1;
  const allocId = () => String(nextNumericId++);

  const convertNode = (node) => {
    const id = allocId();
    const guid = crypto.randomUUID();
    const dateAdded = msToWebkitMicros(node.dateAdded || Date.now());

    if (node.type === 'folder') {
      return {
        children: (node.children || []).map(convertNode),
        date_added: dateAdded,
        date_last_used: '0',
        date_modified: dateAdded,
        guid,
        id,
        name: node.title || 'Folder',
        type: 'folder',
      };
    }

    return {
      date_added: dateAdded,
      date_last_used: '0',
      guid,
      id,
      name: node.title || node.url,
      type: 'url',
      url: node.url,
    };
  };

  const nowMicros = msToWebkitMicros(Date.now());
  const barId = allocId();
  const barChildren = (tree.bar || []).map(convertNode);
  const otherId = allocId();
  const otherChildren = (tree.other || []).map(convertNode);
  const syncedId = allocId();
  const syncedChildren = (tree.mobile || []).map(convertNode);

  const roots = {
    bookmark_bar: {
      children: barChildren,
      date_added: nowMicros,
      date_last_used: '0',
      date_modified: nowMicros,
      guid: '0bc5d13f-2cba-5d74-951f-3f233fe6c908',
      id: barId,
      name: 'Bookmarks bar',
      type: 'folder',
    },
    other: {
      children: otherChildren,
      date_added: nowMicros,
      date_last_used: '0',
      date_modified: nowMicros,
      guid: '82b081ec-3dd3-529c-8475-ab6c344590dd',
      id: otherId,
      name: 'Other bookmarks',
      type: 'folder',
    },
    synced: {
      children: syncedChildren,
      date_added: nowMicros,
      date_last_used: '0',
      date_modified: nowMicros,
      guid: '4cf2e351-0e85-532b-bb37-df045d8f8d0f',
      id: syncedId,
      name: 'Mobile bookmarks',
      type: 'folder',
    },
  };

  return {
    checksum: computeChromiumChecksum(roots),
    roots,
    version: 1,
  };
}

export function fromChromiumJson(data) {
  const seenIds = new Set();
  const convert = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (node.type === 'folder') {
      const id = genId('f');
      seenIds.add(id);
      return {
        id,
        type: 'folder',
        title: String(node.name || 'Untitled Folder'),
        dateAdded: webkitMicrosToMs(node.date_added),
        children: (node.children || []).map(convert).filter(Boolean),
      };
    }
    if (node.type === 'url' && node.url) {
      const id = genId('b');
      seenIds.add(id);
      const title = String(node.name || node.url);
      return {
        id,
        type: 'bookmark',
        title,
        url: sanitizeUrl(node.url),
        category: inferCategory(node.url, title),
        tags: [],
        dateAdded: webkitMicrosToMs(node.date_added),
      };
    }
    return null;
  };

  const roots = data?.roots || {};
  return {
    bar: (roots.bookmark_bar?.children || []).map(convert).filter(Boolean),
    other: (roots.other?.children || []).map(convert).filter(Boolean),
    mobile: (roots.synced?.children || []).map(convert).filter(Boolean),
  };
}

/* ------------------------------------------------------------------ */
/* Firefox JSON Backup                                                 */
/* ------------------------------------------------------------------ */

export function fromFirefoxJson(root) {
  const convert = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (node.type === 'text/x-moz-place-container' || node.typeCode === 2) {
      return {
        id: genId('f'),
        type: 'folder',
        title: String(node.title || 'Folder'),
        dateAdded: node.dateAdded ? Math.round(node.dateAdded / 1000) : Date.now(),
        children: (node.children || []).map(convert).filter(Boolean),
      };
    }
    if ((node.type === 'text/x-moz-place' || node.typeCode === 1) && node.uri && !node.uri.startsWith('place:')) {
      const title = String(node.title || node.uri);
      return {
        id: genId('b'),
        type: 'bookmark',
        title,
        url: sanitizeUrl(node.uri),
        category: inferCategory(node.uri, title),
        tags: node.tags ? String(node.tags).split(',').map((t) => t.trim()).filter(Boolean) : [],
        dateAdded: node.dateAdded ? Math.round(node.dateAdded / 1000) : Date.now(),
      };
    }
    return null;
  };

  const tree = emptyTree();
  for (const child of root?.children || []) {
    const items = (child.children || []).map(convert).filter(Boolean);
    if (child.root === 'toolbarFolder' || child.guid === 'toolbar_____') {
      tree.bar.push(...items);
    } else if (child.root === 'mobileFolder' || child.guid === 'mobile______') {
      tree.mobile.push(...items);
    } else {
      tree.other.push(...items);
    }
  }
  return tree;
}

export function toFirefoxJson(tree) {
  let idSeq = 1;
  const convert = (node, index) => {
    const nowMicros = Date.now() * 1000;
    if (node.type === 'folder') {
      return {
        guid: crypto.randomUUID().slice(0, 12),
        title: node.title || 'Folder',
        index,
        dateAdded: (node.dateAdded || Date.now()) * 1000,
        lastModified: nowMicros,
        id: idSeq++,
        typeCode: 2,
        type: 'text/x-moz-place-container',
        children: (node.children || []).map(convert),
      };
    }
    return {
      guid: crypto.randomUUID().slice(0, 12),
      title: node.title || node.url,
      index,
      dateAdded: (node.dateAdded || Date.now()) * 1000,
      lastModified: nowMicros,
      id: idSeq++,
      typeCode: 1,
      type: 'text/x-moz-place',
      uri: node.url,
      ...(node.tags?.length ? { tags: node.tags.join(',') } : {}),
    };
  };

  const nowMicros = Date.now() * 1000;
  return {
    guid: 'root________',
    title: '',
    index: 0,
    dateAdded: nowMicros,
    lastModified: nowMicros,
    id: idSeq++,
    typeCode: 2,
    type: 'text/x-moz-place-container',
    root: 'placesRoot',
    children: [
      {
        guid: 'toolbar_____',
        title: 'Bookmarks Toolbar',
        index: 0,
        dateAdded: nowMicros,
        lastModified: nowMicros,
        id: idSeq++,
        typeCode: 2,
        type: 'text/x-moz-place-container',
        root: 'toolbarFolder',
        children: (tree.bar || []).map(convert),
      },
      {
        guid: 'unfiled_____',
        title: 'Other Bookmarks',
        index: 1,
        dateAdded: nowMicros,
        lastModified: nowMicros,
        id: idSeq++,
        typeCode: 2,
        type: 'text/x-moz-place-container',
        root: 'unfiledBookmarksFolder',
        children: (tree.other || []).map(convert),
      },
      {
        guid: 'mobile______',
        title: 'Mobile Bookmarks',
        index: 2,
        dateAdded: nowMicros,
        lastModified: nowMicros,
        id: idSeq++,
        typeCode: 2,
        type: 'text/x-moz-place-container',
        root: 'mobileFolder',
        children: (tree.mobile || []).map(convert),
      },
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
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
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

  const writeNodes = (nodes, indent) => {
    const pad = '    '.repeat(indent);
    for (const node of nodes || []) {
      const ts = Math.floor((node.dateAdded || Date.now()) / 1000);
      if (node.type === 'folder') {
        lines.push(`${pad}<DT><H3 ADD_DATE="${ts}" LAST_MODIFIED="${ts}">${escapeHtml(node.title)}</H3>`);
        lines.push(`${pad}<DL><p>`);
        writeNodes(node.children, indent + 1);
        lines.push(`${pad}</DL><p>`);
      } else {
        const tagsAttr = node.tags?.length ? ` TAGS="${escapeHtml(node.tags.join(','))}"` : '';
        lines.push(`${pad}<DT><A HREF="${escapeHtml(node.url)}" ADD_DATE="${ts}"${tagsAttr}>${escapeHtml(node.title)}</A>`);
      }
    }
  };

  const nowTs = Math.floor(Date.now() / 1000);
  lines.push(`    <DT><H3 ADD_DATE="${nowTs}" LAST_MODIFIED="${nowTs}" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>`);
  lines.push('    <DL><p>');
  writeNodes(tree.bar, 2);
  lines.push('    </DL><p>');

  if (tree.other?.length) {
    lines.push(`    <DT><H3 ADD_DATE="${nowTs}" LAST_MODIFIED="${nowTs}">Other bookmarks</H3>`);
    lines.push('    <DL><p>');
    writeNodes(tree.other, 2);
    lines.push('    </DL><p>');
  }

  if (tree.mobile?.length) {
    lines.push(`    <DT><H3 ADD_DATE="${nowTs}" LAST_MODIFIED="${nowTs}">Mobile bookmarks</H3>`);
    lines.push('    <DL><p>');
    writeNodes(tree.mobile, 2);
    lines.push('    </DL><p>');
  }

  lines.push('</DL><p>');
  return lines.join('\n') + '\n';
}

export function fromNetscapeHtml(html) {
  const tree = emptyTree();
  const stack = [{ target: tree.bar, name: '__root__', isRoot: true }];
  let pendingFolder = null;

  const tokenRegex = /<(\/?)(dl|h3|a)\b([^>]*)>([^<]*)/gi;
  let match;
  while ((match = tokenRegex.exec(html)) !== null) {
    const isClose = match[1] === '/';
    const tag = match[2].toLowerCase();
    const attrs = match[3] || '';
    const text = unescapeHtml((match[4] || '').trim());

    if (tag === 'dl') {
      if (!isClose) {
        if (pendingFolder) {
          stack.push(pendingFolder);
          pendingFolder = null;
        }
      } else if (stack.length > 1) {
        stack.pop();
      }
      continue;
    }

    if (tag === 'h3' && !isClose) {
      const folderName = text || 'Untitled Folder';
      const isToolbar = /PERSONAL_TOOLBAR_FOLDER\s*=\s*["']?true/i.test(attrs) || /^(bookmarks?\s+bar|bookmarks?\s+toolbar|favorites?\s+bar)$/i.test(folderName);
      const isOther = /^(other\s+bookmarks?|unfiled\s+bookmarks?)$/i.test(folderName);
      const isMobile = /^(mobile\s+bookmarks?)$/i.test(folderName);

      if (stack.length === 1 && isToolbar) {
        pendingFolder = { target: tree.bar, name: folderName, isRootAlias: true };
      } else if (stack.length === 1 && isOther) {
        pendingFolder = { target: tree.other, name: folderName, isRootAlias: true };
      } else if (stack.length === 1 && isMobile) {
        pendingFolder = { target: tree.mobile, name: folderName, isRootAlias: true };
      } else {
        const folder = {
          id: genId('f'),
          type: 'folder',
          title: folderName,
          dateAdded: Date.now(),
          children: [],
        };
        stack[stack.length - 1].target.push(folder);
        pendingFolder = { target: folder.children, name: folderName };
      }
      continue;
    }

    if (tag === 'a' && !isClose) {
      const hrefMatch = /HREF\s*=\s*["']([^"']+)["']/i.exec(attrs);
      if (!hrefMatch) continue;
      const url = sanitizeUrl(unescapeHtml(hrefMatch[1]));
      if (!url || url.startsWith('place:') || url.startsWith('javascript:')) continue;
      const tagsMatch = /TAGS\s*=\s*["']([^"']+)["']/i.exec(attrs);
      const dateMatch = /ADD_DATE\s*=\s*["'](\d+)["']/i.exec(attrs);
      const title = text || url;
      stack[stack.length - 1].target.push({
        id: genId('b'),
        type: 'bookmark',
        title,
        url,
        category: inferCategory(url, title),
        tags: tagsMatch ? unescapeHtml(tagsMatch[1]).split(',').map((t) => t.trim()).filter(Boolean) : [],
        dateAdded: dateMatch ? Number(dateMatch[1]) * 1000 : Date.now(),
      });
    }
  }

  return tree;
}

export function parseImportedBookmarks(content, format = 'auto') {
  const raw = typeof content === 'string' ? content.trim() : JSON.stringify(content);
  if (format === 'netscape' || (format === 'auto' && /^<!doctype\s+netscape|<dl|<dt|<a\s+href/i.test(raw))) {
    return { formatDetected: 'netscape', tree: fromNetscapeHtml(raw) };
  }

  const parsed = typeof content === 'object' && content !== null ? content : JSON.parse(raw);
  if (parsed?.roots && typeof parsed.roots === 'object') {
    return { formatDetected: 'chromium', tree: fromChromiumJson(parsed) };
  }
  if (parsed?.type === 'text/x-moz-place-container' || parsed?.guid === 'root________') {
    return { formatDetected: 'firefox', tree: fromFirefoxJson(parsed) };
  }
  if (parsed?.tree) {
    return { formatDetected: 'markbridge', tree: normalizeTree(parsed.tree) };
  }
  return { formatDetected: 'markbridge', tree: normalizeTree(parsed) };
}
