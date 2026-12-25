export const ROOTS = ['bar', 'other', 'mobile', 'menu'];

export const ROOT_LABELS = {
  bar: 'Bookmarks Bar',
  other: 'Other Bookmarks',
  mobile: 'Mobile Bookmarks',
  menu: 'Bookmarks Menu',
};

export function isSafeBookmarkUrl(url) {
  try {
    return ['http:', 'https:', 'ftp:'].includes(new URL(String(url || '')).protocol);
  } catch {
    return false;
  }
}

export function cloneTree(tree) {
  const copy = structuredClone(tree || {});
  for (const root of ROOTS) {
    if (!Array.isArray(copy[root])) copy[root] = [];
  }
  return copy;
}

export function genClientId(prefix = 'n') {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
}

export function countTree(tree) {
  let bookmarks = 0;
  let folders = 0;
  const walk = (nodes) => {
    for (const n of nodes || []) {
      if (n.type === 'folder') {
        folders++;
        walk(n.children);
      } else {
        bookmarks++;
      }
    }
  };
  for (const root of ROOTS) walk(tree?.[root]);
  return { bookmarks, folders };
}

export function collectUrls(tree) {
  const urls = new Set();
  const walk = (nodes) => {
    for (const n of nodes || []) {
      if (n.type === 'folder') walk(n.children);
      else if (n.url) urls.add(n.url.replace(/\/+$/, '').toLowerCase());
    }
  };
  for (const root of ROOTS) walk(tree?.[root]);
  return urls;
}

export function collectDescendantBookmarks(node) {
  if (!node) return [];
  if (node.type !== 'folder') return [node];
  const out = [];
  for (const child of node.children || []) {
    out.push(...collectDescendantBookmarks(child));
  }
  return out;
}

export function listFolders(tree) {
  const result = [];
  const walk = (nodes, rootKey, depth, prefix) => {
    for (const n of nodes || []) {
      if (n.type === 'folder') {
        const pathLabel = prefix ? `${prefix} / ${n.title}` : n.title;
        result.push({ id: n.id, title: n.title, rootKey, depth, pathLabel });
        walk(n.children, rootKey, depth + 1, pathLabel);
      }
    }
  };
  for (const root of ROOTS) walk(tree?.[root], root, 0, '');
  return result;
}

export function findNodeLocation(tree, nodeId) {
  for (const rootKey of ROOTS) {
    const arr = tree?.[rootKey] || [];
    const found = findInArray(arr, nodeId, rootKey, null);
    if (found) return found;
  }
  return null;
}

function findInArray(arr, nodeId, rootKey, parentFolderId) {
  for (let i = 0; i < arr.length; i++) {
    const n = arr[i];
    if (n.id === nodeId) {
      return { node: n, parentArray: arr, index: i, rootKey, parentFolderId };
    }
    if (n.type === 'folder') {
      const sub = findInArray(n.children || [], nodeId, rootKey, n.id);
      if (sub) return sub;
    }
  }
  return null;
}

export function isDescendant(tree, ancestorId, candidateId) {
  const loc = findNodeLocation(tree, ancestorId);
  if (!loc || loc.node.type !== 'folder') return false;
  const check = (nodes) => {
    for (const n of nodes || []) {
      if (n.id === candidateId) return true;
      if (n.type === 'folder' && check(n.children)) return true;
    }
    return false;
  };
  return check(loc.node.children);
}

/**
 * Move a node relative to a target node or into a folder/root.
 * position: 'before' | 'after' | 'inside'
 */
export function moveNode(tree, sourceId, targetId, position = 'inside', targetRoot = 'bar') {
  if (sourceId === targetId) return false;
  if (targetId && isDescendant(tree, sourceId, targetId)) return false; // prevent cycles

  const srcLoc = findNodeLocation(tree, sourceId);
  if (!srcLoc) return false;

  // Remove node from source first
  const [moved] = srcLoc.parentArray.splice(srcLoc.index, 1);

  if (!targetId) {
    if (!Array.isArray(tree[targetRoot])) tree[targetRoot] = [];
    tree[targetRoot].push(moved);
    return true;
  }

  const tgtLoc = findNodeLocation(tree, targetId);
  if (!tgtLoc) {
    // Rollback
    srcLoc.parentArray.splice(srcLoc.index, 0, moved);
    return false;
  }

  if (position === 'inside' && tgtLoc.node.type === 'folder') {
    if (!Array.isArray(tgtLoc.node.children)) tgtLoc.node.children = [];
    tgtLoc.node.children.push(moved);
    return true;
  }

  const insertIndex = position === 'after' ? tgtLoc.index + 1 : tgtLoc.index;
  tgtLoc.parentArray.splice(insertIndex, 0, moved);
  return true;
}

export function reorderSibling(tree, nodeId, direction) {
  const loc = findNodeLocation(tree, nodeId);
  if (!loc) return false;
  const nextIndex = direction === 'up' ? loc.index - 1 : loc.index + 1;
  if (nextIndex < 0 || nextIndex >= loc.parentArray.length) return false;
  const [node] = loc.parentArray.splice(loc.index, 1);
  loc.parentArray.splice(nextIndex, 0, node);
  return true;
}

export function removeNode(tree, nodeId) {
  const loc = findNodeLocation(tree, nodeId);
  if (!loc) return null;
  const [removed] = loc.parentArray.splice(loc.index, 1);
  return removed;
}

export function addNode(tree, { root = 'bar', parentFolderId = null, node }) {
  if (parentFolderId) {
    const loc = findNodeLocation(tree, parentFolderId);
    if (loc && loc.node.type === 'folder') {
      if (!Array.isArray(loc.node.children)) loc.node.children = [];
      loc.node.children.push(node);
      return true;
    }
  }
  if (!Array.isArray(tree[root])) tree[root] = [];
  tree[root].push(node);
  return true;
}
