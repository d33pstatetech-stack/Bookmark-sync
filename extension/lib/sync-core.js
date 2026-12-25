/**
 * Cross-browser native bookmarks sync core.
 * Works with Chrome, Edge, Brave, Arc, Opera, Vivaldi, and Firefox MV3.
 */

export const api = globalThis.browser ?? globalThis.chrome;

export function detectBrowserKind() {
  const ua = navigator.userAgent || '';
  if (/Edg\//.test(ua)) return 'edge';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/OPR\//.test(ua)) return 'chrome';
  if (/Brave/i.test(ua)) return 'brave';
  if (/Chrome\//.test(ua)) return 'chrome';
  if (/Safari\//.test(ua)) return 'safari';
  return 'chrome';
}

function isBarNode(node) {
  const title = (node.title || '').toLowerCase();
  return node.id === '1'
    || node.id === 'toolbar_____'
    || node.folderType === 'bookmarks-bar'
    || title === 'bookmarks bar'
    || title === 'bookmarks toolbar'
    || title === 'favorites bar';
}

function isOtherNode(node) {
  const title = (node.title || '').toLowerCase();
  return node.id === '2'
    || node.id === 'unfiled_____'
    || node.folderType === 'other'
    || title === 'other bookmarks'
    || title === 'unfiled bookmarks';
}

function isMobileNode(node) {
  const title = (node.title || '').toLowerCase();
  return node.id === '3'
    || node.id === 'mobile______'
    || node.folderType === 'mobile'
    || title === 'mobile bookmarks';
}

function convertNativeNode(node) {
  if (!node) return null;
  if (node.url) {
    if (node.url.startsWith('place:') || node.url.startsWith('javascript:')) return null;
    return {
      id: `b_${node.id}`,
      type: 'bookmark',
      title: node.title || node.url,
      url: node.url,
      dateAdded: node.dateAdded || Date.now(),
    };
  }
  if (Array.isArray(node.children)) {
    return {
      id: `f_${node.id}`,
      type: 'folder',
      title: node.title || 'Folder',
      children: node.children.map(convertNativeNode).filter(Boolean),
      dateAdded: node.dateAdded || Date.now(),
    };
  }
  return null;
}

export async function readNativeBookmarksTree() {
  const roots = await api.bookmarks.getTree();
  const root = roots?.[0];
  const tree = { bar: [], other: [], mobile: [] };
  const rootIds = { barId: null, otherId: null, mobileId: null };

  for (const child of root?.children || []) {
    if (isBarNode(child)) {
      rootIds.barId = child.id;
      tree.bar = (child.children || []).map(convertNativeNode).filter(Boolean);
    } else if (isOtherNode(child)) {
      rootIds.otherId = child.id;
      tree.other = (child.children || []).map(convertNativeNode).filter(Boolean);
    } else if (isMobileNode(child)) {
      rootIds.mobileId = child.id;
      tree.mobile = (child.children || []).map(convertNativeNode).filter(Boolean);
    }
  }

  return { tree, rootIds };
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
  walk(tree?.bar);
  walk(tree?.other);
  walk(tree?.mobile);
  return { bookmarks, folders };
}

async function clearFolderChildren(parentId) {
  const children = await api.bookmarks.getChildren(parentId);
  for (const child of children || []) {
    if (child.url) {
      await api.bookmarks.remove(child.id);
    } else {
      await api.bookmarks.removeTree(child.id);
    }
  }
}

async function writeNodes(parentId, nodes) {
  for (const node of nodes || []) {
    if (node.type === 'folder') {
      const created = await api.bookmarks.create({
        parentId,
        title: node.title || 'Folder',
      });
      await writeNodes(created.id, node.children || []);
    } else if (node.url) {
      try {
        await api.bookmarks.create({
          parentId,
          title: node.title || node.url,
          url: node.url,
        });
      } catch (err) {
        console.warn('Skipped invalid bookmark URL:', node.url, err);
      }
    }
  }
}

/**
 * Replaces the browser's ACTUAL native bookmarks bar & other bookmarks folders
 * with the incoming MarkBridge tree.
 */
export async function replaceNativeBookmarksTree(incomingTree) {
  const { rootIds } = await readNativeBookmarksTree();
  const barId = rootIds.barId;
  const otherId = rootIds.otherId;

  if (!barId) {
    throw new Error('Could not locate native Bookmarks Bar root folder.');
  }

  await clearFolderChildren(barId);
  await writeNodes(barId, incomingTree?.bar || []);

  if (otherId) {
    await clearFolderChildren(otherId);
    await writeNodes(otherId, incomingTree?.other || []);
  }

  return countTree(incomingTree);
}
