import { ICONS, escapeHtml, favHtml, getDomain } from './icons.js';
import { countTree, findNodeLocation, moveNode, reorderSibling } from './tree.js';

/**
 * Interactive Browser Mockup Renderer
 * Supports Chrome, Firefox, Edge, and Arc chrome skins,
 * Horizontal Bookmarks Bar (with interactive nested folder dropdowns + overflow menu)
 * and Vertical Sidebar tree, with FULL drag-and-drop reordering and nesting!
 */

const state = {
  skin: 'chrome',         // 'chrome' | 'firefox' | 'edge' | 'arc'
  layout: 'bar',          // 'bar' | 'sidebar' | 'both'
  chromeTheme: 'match',   // 'match' | 'light' | 'dark'
  openFolderId: null,     // currently open bar dropdown folder ID
  openSubFolderId: null,  // currently open nested subfolder popover
  overflowOpen: false,
  expandedSidebar: new Set(),
  draggingId: null,
};

let activeDropdownEl = null;
let docClickBound = false;

export function closeMockupDropdown() {
  if (activeDropdownEl) {
    activeDropdownEl.remove();
    activeDropdownEl = null;
  }
  state.openFolderId = null;
  state.overflowOpen = false;
  document.querySelectorAll('.bf-bar-item.is-open').forEach((el) => el.classList.remove('is-open'));
}

function bindGlobalClose() {
  if (docClickBound) return;
  docClickBound = true;
  document.addEventListener('pointerdown', (e) => {
    if (!activeDropdownEl) return;
    if (activeDropdownEl.contains(e.target)) return;
    if (e.target.closest('.bf-bar-item[data-folder-id]') || e.target.closest('.bf-overflow-btn')) return;
    closeMockupDropdown();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeDropdownEl) closeMockupDropdown();
  });
}

function isMockupDark() {
  if (state.chromeTheme === 'dark') return true;
  if (state.chromeTheme === 'light') return false;
  const meta = document.querySelector('meta[name="color-scheme"]')?.content;
  if (meta === 'dark') return true;
  if (meta === 'light') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function renderBrowserMockup(container, {
  profile,
  tree,
  compact = false,
  onMutate,
  onAddBookmark,
  onAddFolder,
  onEditNode,
  onDeleteNode,
  onSave,
  onExport,
  onUndo,
  onRedo,
  canUndo = false,
  canRedo = false,
  dirty = false,
  profiles = [],
  onSelectProfile = null,
}) {
  bindGlobalClose();
  if (!profile || !tree) {
    container.innerHTML = `<div class="empty-state"><strong>No profile selected</strong>Create or pick a profile to visualize it inside the browser mockup.</div>`;
    return;
  }

  const counts = countTree(tree);
  const darkClass = isMockupDark() ? ' is-dark' : '';
  const skinLabel = { chrome: 'Google Chrome', firefox: 'Mozilla Firefox', edge: 'Microsoft Edge', arc: 'Arc Browser' }[state.skin] || 'Chrome';
  const showBar = state.layout === 'bar' || state.layout === 'both';
  const showSidebar = state.layout === 'sidebar' || state.layout === 'both';

  // Ensure top-level folders start expanded in sidebar for visibility
  if (state.expandedSidebar.size === 0 && tree.bar?.length) {
    for (const n of tree.bar) {
      if (n.type === 'folder') state.expandedSidebar.add(n.id);
    }
  }

  const controlsHtml = `
    <div class="mockup-controls">
      <div class="mockup-controls-group">
        ${onSelectProfile && profiles.length ? `
          <label class="visually-hidden" for="mockup-profile-select">Select profile to preview</label>
          <select id="mockup-profile-select" class="select" style="width:auto;min-width:170px;">
            ${profiles.map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === profile.id ? 'selected' : ''}>${escapeHtml(p.name)} (${p.type === 'custom' ? 'Custom' : 'Browser'})</option>`).join('')}
          </select>
        ` : `<span class="chip chip-accent">${escapeHtml(profile.name)}</span>`}

        <div class="segmented" role="group" aria-label="Browser skin">
          ${['chrome', 'firefox', 'edge', 'arc'].map((sk) => `
            <button type="button" data-skin="${sk}" class="${state.skin === sk ? 'is-active' : ''}">${sk.charAt(0).toUpperCase() + sk.slice(1)}</button>
          `).join('')}
        </div>

        <div class="segmented" role="group" aria-label="Layout mode">
          <button type="button" data-layout="bar" class="${state.layout === 'bar' ? 'is-active' : ''}">Bar</button>
          <button type="button" data-layout="sidebar" class="${state.layout === 'sidebar' ? 'is-active' : ''}">Sidebar</button>
          <button type="button" data-layout="both" class="${state.layout === 'both' ? 'is-active' : ''}">Both</button>
        </div>

        <div class="segmented" role="group" aria-label="Browser chrome theme">
          <button type="button" data-ctheme="match" class="${state.chromeTheme === 'match' ? 'is-active' : ''}" title="Match app theme">Auto</button>
          <button type="button" data-ctheme="light" class="${state.chromeTheme === 'light' ? 'is-active' : ''}">Light</button>
          <button type="button" data-ctheme="dark" class="${state.chromeTheme === 'dark' ? 'is-active' : ''}">Dark</button>
        </div>
      </div>

      <div class="mockup-controls-group">
        ${onUndo ? `<button type="button" class="btn btn-sm btn-ghost" data-act="undo" ${canUndo ? '' : 'disabled'} title="Undo">${ICONS.undo}</button>` : ''}
        ${onRedo ? `<button type="button" class="btn btn-sm btn-ghost" data-act="redo" ${canRedo ? '' : 'disabled'} title="Redo">${ICONS.redo}</button>` : ''}
        <button type="button" class="btn btn-sm" data-act="add-folder">${ICONS.folderPlus}<span>Folder</span></button>
        <button type="button" class="btn btn-sm" data-act="add-bm">${ICONS.plus}<span>Bookmark</span></button>
        ${onExport ? `<button type="button" class="btn btn-sm" data-act="export">${ICONS.download}<span>Export File</span></button>` : ''}
        ${onSave ? `<button type="button" class="btn btn-sm btn-primary" data-act="save">${ICONS.save}<span>${dirty ? 'Save*' : 'Saved'}</span></button>` : ''}
      </div>
    </div>
  `;

  const barItems = (tree.bar || []).map((node) => {
    if (node.type === 'folder') {
      return `
        <div class="bf-bar-item-wrap">
          <button type="button" class="bf-bar-item" draggable="true" data-node-id="${escapeHtml(node.id)}" data-node-type="folder" data-folder-id="${escapeHtml(node.id)}" title="${escapeHtml(node.title)} (${(node.children || []).length} items)">
            <span class="folder-icon">${ICONS.folder}</span>
            <span class="label">${escapeHtml(node.title)}</span>
          </button>
        </div>
      `;
    }
    return `
      <div class="bf-bar-item-wrap">
        <button type="button" class="bf-bar-item" draggable="true" data-node-id="${escapeHtml(node.id)}" data-node-type="bookmark" title="${escapeHtml(node.title)} — ${escapeHtml(node.url)}">
          ${favHtml(node.url, node.title, true)}
          <span class="label">${escapeHtml(node.title)}</span>
        </button>
      </div>
    `;
  }).join('');

  const renderSidebarNodes = (nodes) => (nodes || []).map((node) => {
    if (node.type === 'folder') {
      const expanded = state.expandedSidebar.has(node.id);
      return `
        <div class="bf-sb-folder">
          <div class="bf-sb-item" draggable="true" data-node-id="${escapeHtml(node.id)}" data-node-type="folder" data-sb-folder="${escapeHtml(node.id)}">
            <button type="button" class="picker-toggle" data-sb-toggle="${escapeHtml(node.id)}" aria-label="${expanded ? 'Collapse' : 'Expand'} ${escapeHtml(node.title)}">${expanded ? ICONS.chevronDown : ICONS.chevronRight}</button>
            <span class="folder-icon">${ICONS.folder}</span>
            <span class="bf-dd-title">${escapeHtml(node.title)}</span>
            <span class="count-pill" style="font-size:10px;padding:0 5px;">${(node.children || []).length}</span>
          </div>
          ${expanded ? `<div class="bf-sb-children">${renderSidebarNodes(node.children)}${(node.children || []).length === 0 ? `<div class="bf-dd-empty" data-empty-folder="${escapeHtml(node.id)}">Drop items here</div>` : ''}</div>` : ''}
        </div>
      `;
    }
    return `
      <div class="bf-sb-item" draggable="true" data-node-id="${escapeHtml(node.id)}" data-node-type="bookmark" title="${escapeHtml(node.url)}">
        <span style="width:16px;flex-shrink:0;"></span>
        ${favHtml(node.url, node.title, true)}
        <span class="bf-dd-title">${escapeHtml(node.title)}</span>
      </div>
    `;
  }).join('');

  const frameHtml = `
    <div class="browser-frame${darkClass}" data-skin="${escapeHtml(state.skin)}">
      <div class="bf-tabstrip">
        <div class="bf-window-dots" aria-hidden="true">
          <span class="bf-dot"></span><span class="bf-dot"></span><span class="bf-dot"></span>
        </div>
        <div class="bf-tab">
          ${favHtml('https://markbridge.local', 'MarkBridge', true)}
          <span>New Tab — ${escapeHtml(profile.name)}</span>
        </div>
        <div class="bf-tab bf-tab-inactive">
          <span>${escapeHtml(skinLabel)} Preview</span>
        </div>
      </div>

      <div class="bf-toolbar">
        <div class="bf-nav-icons" aria-hidden="true">
          <span>&#8592;</span><span>&#8594;</span><span>&#8635;</span>
        </div>
        <div class="bf-omnibox">
          <span aria-hidden="true">&#128274;</span>
          <span>markbridge://profile/${escapeHtml(profile.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'))}</span>
        </div>
        <span class="chip" style="font-size:11px;">v${profile.version || 1}</span>
      </div>

      ${showBar ? `
        <div class="bf-bookmarks-bar" role="region" aria-label="Mockup bookmarks bar">
          <div class="bf-bar-items" id="bf-bar-items">${barItems || `<span class="text-muted" style="font-size:12px;padding:4px 8px;">Bookmarks bar is empty — drag or add bookmarks</span>`}</div>
          <div class="bf-bar-end-drop" id="bf-bar-end-drop" data-root-drop="bar" title="Drop here to place at the end of the bookmarks bar"></div>
          <button type="button" class="bf-overflow-btn" id="bf-overflow-btn" aria-label="More bookmarks" title="View all / overflow bookmarks" hidden>&raquo;</button>
        </div>
      ` : ''}

      <div class="bf-body" ${compact ? 'style="min-height:300px;"' : ''}>
        ${showSidebar ? `
          <aside class="bf-sidebar" aria-label="Mockup bookmarks sidebar">
            <div class="bf-sidebar-title">
              <span>Bookmarks Bar</span>
              <span style="font-weight:500;">${(tree.bar || []).length}</span>
            </div>
            <div class="bf-sb-root" data-root-drop="bar">
              ${renderSidebarNodes(tree.bar) || `<div class="bf-dd-empty" data-root-drop="bar">Drop items here</div>`}
            </div>
            ${tree.other?.length ? `
              <div class="bf-sidebar-title" style="margin-top:12px;">
                <span>Other Bookmarks</span>
                <span style="font-weight:500;">${tree.other.length}</span>
              </div>
              <div class="bf-sb-root" data-root-drop="other">
                ${renderSidebarNodes(tree.other)}
              </div>
            ` : ''}
          </aside>
        ` : ''}

        <div class="bf-viewport">
          <div class="bf-viewport-hint">
            <strong>Interactive ${escapeHtml(skinLabel)} Preview</strong><br>
            Drag bookmarks or folders directly across the ${showBar ? 'bookmarks bar' : 'sidebar'} to reorder them. Click any folder on the bar to open its dropdown and drop items inside subfolders, or switch to <strong>Both</strong> view to drag between the bar and sidebar.
            <div class="bf-viewport-stats">
              <span class="chip">${counts.bookmarks} bookmarks</span>
              <span class="chip">${counts.folders} folders</span>
              <span class="chip ${dirty ? 'chip-warn' : 'chip-ok'}">${dirty ? 'Unsaved changes' : 'Synced with DB'}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  container.innerHTML = controlsHtml + frameHtml;

  const rerun = () => {
    renderBrowserMockup(container, {
      profile, tree, compact, onMutate, onAddBookmark, onAddFolder, onEditNode,
      onDeleteNode, onSave, onExport, onUndo, onRedo, canUndo, canRedo, dirty, profiles, onSelectProfile,
    });
  };

  // Bind controls
  container.querySelector('#mockup-profile-select')?.addEventListener('change', (e) => {
    closeMockupDropdown();
    onSelectProfile?.(e.target.value);
  });
  container.querySelectorAll('[data-skin]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.skin = btn.dataset.skin;
      if (state.skin === 'arc' && state.layout === 'bar') state.layout = 'sidebar';
      closeMockupDropdown();
      rerun();
    });
  });
  container.querySelectorAll('[data-layout]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.layout = btn.dataset.layout;
      closeMockupDropdown();
      rerun();
    });
  });
  container.querySelectorAll('[data-ctheme]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.chromeTheme = btn.dataset.ctheme;
      closeMockupDropdown();
      rerun();
    });
  });

  container.querySelector('[data-act="undo"]')?.addEventListener('click', () => onUndo?.());
  container.querySelector('[data-act="redo"]')?.addEventListener('click', () => onRedo?.());
  container.querySelector('[data-act="add-folder"]')?.addEventListener('click', () => onAddFolder?.('bar', null));
  container.querySelector('[data-act="add-bm"]')?.addEventListener('click', () => onAddBookmark?.('bar', null));
  container.querySelector('[data-act="export"]')?.addEventListener('click', () => onExport?.());
  container.querySelector('[data-act="save"]')?.addEventListener('click', () => onSave?.());

  // Detect overflow on horizontal bookmarks bar
  const barItemsEl = container.querySelector('#bf-bar-items');
  const overflowBtn = container.querySelector('#bf-overflow-btn');
  if (barItemsEl && overflowBtn) {
    requestAnimationFrame(() => {
      if (barItemsEl.scrollWidth > barItemsEl.clientWidth + 2) {
        overflowBtn.hidden = false;
      }
    });
    overflowBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (state.overflowOpen) {
        closeMockupDropdown();
        return;
      }
      openFolderDropdown(overflowBtn, { id: null, title: 'All Bookmarks Bar Items', children: tree.bar || [] }, true);
    });
  }

  // Sidebar toggles
  container.querySelectorAll('[data-sb-toggle]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.sbToggle;
      if (state.expandedSidebar.has(id)) state.expandedSidebar.delete(id);
      else state.expandedSidebar.add(id);
      rerun();
    });
  });

  // Bind Drag & Drop for every draggable node inside mockup
  const bindDragTarget = (el, { horizontal = false, rootKey = 'bar' } = {}) => {
    const nodeId = el.dataset.nodeId;
    const nodeType = el.dataset.nodeType;

    el.addEventListener('dragstart', (e) => {
      state.draggingId = nodeId;
      el.classList.add('is-dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', nodeId);
      e.stopPropagation();
    });

    el.addEventListener('dragend', () => {
      state.draggingId = null;
      el.classList.remove('is-dragging');
      document.querySelectorAll('.drop-before,.drop-after,.drop-inside,.is-over').forEach((n) => {
        n.classList.remove('drop-before', 'drop-after', 'drop-inside', 'is-over');
      });
    });

    el.addEventListener('dragover', (e) => {
      const srcId = state.draggingId;
      if (!srcId || srcId === nodeId) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';

      const rect = el.getBoundingClientRect();
      el.classList.remove('drop-before', 'drop-after', 'drop-inside');

      if (horizontal) {
        const relX = (e.clientX - rect.left) / Math.max(1, rect.width);
        if (nodeType === 'folder' && relX > 0.25 && relX < 0.75) {
          el.classList.add('drop-inside');
        } else if (relX < 0.5) {
          el.classList.add('drop-before');
        } else {
          el.classList.add('drop-after');
        }
      } else {
        const relY = (e.clientY - rect.top) / Math.max(1, rect.height);
        if (nodeType === 'folder' && relY > 0.25 && relY < 0.75) {
          el.classList.add('drop-inside');
        } else if (relY < 0.5) {
          el.classList.add('drop-before');
        } else {
          el.classList.add('drop-after');
        }
      }
    });

    el.addEventListener('dragleave', () => {
      el.classList.remove('drop-before', 'drop-after', 'drop-inside');
    });

    el.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const srcId = state.draggingId || e.dataTransfer.getData('text/plain');
      const pos = el.classList.contains('drop-inside')
        ? 'inside'
        : el.classList.contains('drop-after') ? 'after' : 'before';
      el.classList.remove('drop-before', 'drop-after', 'drop-inside');
      if (!srcId || srcId === nodeId) return;

      onMutate?.((draft) => {
        return moveNode(draft, srcId, nodeId, pos, rootKey);
      }, pos === 'inside' ? 'Moved item into folder' : 'Reordered item');
    });
  };

  container.querySelectorAll('.bf-bar-item[data-node-id]').forEach((el) => {
    bindDragTarget(el, { horizontal: true, rootKey: 'bar' });
    if (el.dataset.nodeType === 'folder') {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const fid = el.dataset.folderId;
        if (state.openFolderId === fid) {
          closeMockupDropdown();
          return;
        }
        const loc = findNodeLocation(tree, fid);
        if (loc?.node) openFolderDropdown(el, loc.node, false);
      });
    } else {
      el.addEventListener('dblclick', () => {
        const loc = findNodeLocation(tree, el.dataset.nodeId);
        if (loc?.node) onEditNode?.(loc.node);
      });
    }
  });

  container.querySelectorAll('.bf-sb-item[data-node-id]').forEach((el) => {
    bindDragTarget(el, { horizontal: false, rootKey: 'bar' });
    el.addEventListener('dblclick', () => {
      const loc = findNodeLocation(tree, el.dataset.nodeId);
      if (loc?.node) onEditNode?.(loc.node);
    });
  });

  // Drop zones for empty folder & end of bar
  container.querySelectorAll('[data-root-drop]').forEach((dz) => {
    dz.addEventListener('dragover', (e) => {
      if (!state.draggingId) return;
      e.preventDefault();
      dz.classList.add('is-over');
    });
    dz.addEventListener('dragleave', () => dz.classList.remove('is-over'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dz.classList.remove('is-over');
      const srcId = state.draggingId || e.dataTransfer.getData('text/plain');
      if (!srcId) return;
      const rootKey = dz.dataset.rootDrop || 'bar';
      onMutate?.((draft) => moveNode(draft, srcId, null, 'inside', rootKey), 'Moved to bookmarks bar');
    });
  });

  container.querySelectorAll('[data-empty-folder]').forEach((dz) => {
    dz.addEventListener('dragover', (e) => {
      if (!state.draggingId) return;
      e.preventDefault();
      e.stopPropagation();
      dz.classList.add('is-over');
    });
    dz.addEventListener('dragleave', () => dz.classList.remove('is-over'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dz.classList.remove('is-over');
      const srcId = state.draggingId || e.dataTransfer.getData('text/plain');
      const folderId = dz.dataset.emptyFolder;
      if (!srcId || !folderId) return;
      onMutate?.((draft) => moveNode(draft, srcId, folderId, 'inside', 'bar'), 'Moved into folder');
    });
  });

  function openFolderDropdown(anchorEl, folderNode, isOverflow = false) {
    closeMockupDropdown();
    state.openFolderId = folderNode.id;
    state.overflowOpen = isOverflow;
    anchorEl.classList.add('is-open');

    const dd = document.createElement('div');
    dd.className = `bf-dropdown${isMockupDark() ? ' is-dark' : ''}`;
    dd.setAttribute('role', 'menu');
    // Copy current skin tokens from browser frame
    const frame = container.querySelector('.browser-frame');
    if (frame) {
      const cs = getComputedStyle(frame);
      for (const v of ['--b-toolbar', '--b-border', '--b-text', '--b-muted', '--b-hover']) {
        dd.style.setProperty(v, cs.getPropertyValue(v));
      }
    }

    const renderNestedList = (nodes, depth = 0) => (nodes || []).map((child) => {
      const pad = depth * 14;
      if (child.type === 'folder') {
        return `
          <div class="bf-dd-item" draggable="true" data-node-id="${escapeHtml(child.id)}" data-node-type="folder" style="padding-inline-start:${8 + pad}px">
            <span class="folder-icon">${ICONS.folder}</span>
            <span class="bf-dd-title">${escapeHtml(child.title)}</span>
            <span class="text-muted" style="font-size:11px;">${(child.children || []).length}</span>
          </div>
          ${(child.children || []).length ? renderNestedList(child.children, depth + 1) : ''}
        `;
      }
      return `
        <div class="bf-dd-item" draggable="true" data-node-id="${escapeHtml(child.id)}" data-node-type="bookmark" style="padding-inline-start:${8 + pad}px" title="${escapeHtml(child.url)}">
          ${favHtml(child.url, child.title, true)}
          <span class="bf-dd-title">${escapeHtml(child.title)}</span>
          <span class="text-muted" style="font-size:10.5px;">${escapeHtml(getDomain(child.url))}</span>
        </div>
      `;
    }).join('');

    dd.innerHTML = `
      <div class="bf-dropdown-head">
        <span>${escapeHtml(folderNode.title)}</span>
        <span style="display:flex;gap:4px;">
          ${folderNode.id ? `<button type="button" class="btn btn-xs btn-ghost" data-dd-add-folder title="New subfolder">${ICONS.folderPlus}</button>` : ''}
          ${folderNode.id ? `<button type="button" class="btn btn-xs btn-ghost" data-dd-add-bm title="Add bookmark">${ICONS.plus}</button>` : ''}
        </span>
      </div>
      ${(folderNode.children || []).length
        ? renderNestedList(folderNode.children)
        : `<div class="bf-dd-empty" data-dd-empty="${escapeHtml(folderNode.id || '')}">Empty folder — drag items here</div>`}
    `;

    document.body.appendChild(dd);
    activeDropdownEl = dd;

    // Position cleanly under anchor, clamped to viewport
    const rect = anchorEl.getBoundingClientRect();
    const ddRect = dd.getBoundingClientRect();
    const top = Math.min(window.innerHeight - ddRect.height - 12, rect.bottom + 4);
    const left = Math.max(12, Math.min(window.innerWidth - ddRect.width - 12, rect.left));
    dd.style.top = `${top}px`;
    dd.style.left = `${left}px`;

    dd.querySelector('[data-dd-add-folder]')?.addEventListener('click', () => {
      closeMockupDropdown();
      onAddFolder?.('bar', folderNode.id);
    });
    dd.querySelector('[data-dd-add-bm]')?.addEventListener('click', () => {
      closeMockupDropdown();
      onAddBookmark?.('bar', folderNode.id);
    });

    dd.querySelectorAll('.bf-dd-item[data-node-id]').forEach((el) => {
      bindDragTarget(el, { horizontal: false, rootKey: 'bar' });
      el.addEventListener('dblclick', () => {
        const loc = findNodeLocation(tree, el.dataset.nodeId);
        if (loc?.node) {
          closeMockupDropdown();
          onEditNode?.(loc.node);
        }
      });
    });

    dd.querySelector('[data-dd-empty]')?.addEventListener('dragover', (e) => {
      if (!state.draggingId) return;
      e.preventDefault();
      e.currentTarget.classList.add('is-over');
    });
    dd.querySelector('[data-dd-empty]')?.addEventListener('drop', (e) => {
      e.preventDefault();
      const srcId = state.draggingId || e.dataTransfer.getData('text/plain');
      if (!srcId) return;
      closeMockupDropdown();
      onMutate?.((draft) => moveNode(draft, srcId, folderNode.id, 'inside', 'bar'), 'Moved into folder');
    });
  }
}

// Re-export helper for keyboard reorder callers
export { reorderSibling };
