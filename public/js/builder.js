import { ICONS, escapeHtml, favHtml, getDomain } from './icons.js';
import {
  ROOTS,
  ROOT_LABELS,
  collectDescendantBookmarks,
  collectUrls,
  countTree,
  findNodeLocation,
  listFolders,
  moveNode,
  reorderSibling,
} from './tree.js';
import { renderBrowserMockup } from './mockup.js';

// Composite keys are JSON so IDs containing '::' cannot collide.
const keyOf = (a, b) => JSON.stringify([a, b ?? '']);
const destKey = (root, folderId) => JSON.stringify([root, folderId || '']);
function parseDest(value) {
  try {
    const [root, folderId] = JSON.parse(value);
    return { root: ROOTS.includes(root) ? root : 'bar', folderId: folderId || null };
  } catch {
    return { root: 'bar', folderId: null };
  }
}

const bState = {
  sourceProfileId: 'all',
  sourceSearch: '',
  checked: new Map(),           // key: JSON.stringify([profileId, bmId]) -> bookmark object
  expandedSource: new Set(),    // JSON.stringify([profileId, folderId])
  expandedTarget: null,         // null = first visit (auto-expand); Set afterwards, even if empty
  expandedForProfileId: null,
  targetDest: destKey('bar', ''), // JSON.stringify([rootKey, folderId])
  viewMode: 'builder',          // 'builder' | 'split'
  draggingTargetId: null,
};

export function resetBuilderDestination() {
  bState.targetDest = destKey('bar', '');
}

export function clearBuilderChecked() {
  bState.checked.clear();
}

export function renderProfileBuilder(container, props) {
  const {
    profiles,
    activeProfile,
    activeTree,
    dirty,
    canUndo,
    canRedo,
    sourceTrees,        // Map<profileId, tree>
    onSwitchTarget,
    onNewCustomProfile,
    onMutateTarget,
    onAddFolder,
    onAddBookmark,
    onEditNode,
    onDeleteNode,
    onSave,
    onUndo,
    onRedo,
    onExport,
    onOpenSnapshots,
    onOpenSyncBind,
    saving = false,
  } = props;
  const browserProfiles = profiles.filter((p) => p.type === 'browser');
  const customProfiles = profiles.filter((p) => p.type === 'custom');
  const allTargets = [...customProfiles, ...browserProfiles];

  if (!activeProfile || !activeTree) {
    container.innerHTML = `
      <div class="page-header">
        <div>
          <h1 id="builder-heading">Profile Builder</h1>
          <p class="page-subtitle">Pick bookmarks with checkmarks from any browser profile and organize them into folders and subfolders.</p>
        </div>
        <button type="button" class="btn btn-primary" id="btn-builder-empty-new">${ICONS.plus}<span>New Custom Profile</span></button>
      </div>
      <div class="empty-state"><strong>No custom profile yet</strong>Create a custom profile to start curating bookmarks across your browsers.</div>
    `;
    container.querySelector('#btn-builder-empty-new')?.addEventListener('click', onNewCustomProfile);
    return;
  }

  // Expand top-level target folders on first visit / profile switch only;
  // an empty Set afterwards means the user collapsed everything — keep it.
  if (bState.expandedTarget === null || bState.expandedForProfileId !== activeProfile.id) {
    bState.expandedTarget = new Set();
    bState.expandedForProfileId = activeProfile.id;
    for (const root of ROOTS) {
      for (const n of activeTree[root] || []) {
        if (n.type === 'folder') bState.expandedTarget.add(n.id);
      }
    }
  }

  const existingUrls = collectUrls(activeTree);
  const folders = listFolders(activeTree);
  const dest = parseDest(bState.targetDest);
  const destExists = !dest.folderId || folders.some((f) => f.rootKey === dest.root && f.id === dest.folderId);
  if (!destExists) bState.targetDest = destKey('bar', '');

  const counts = countTree(activeTree);
  const checkedCount = bState.checked.size;

  // Prepare source profiles to render
  const chosenSources = bState.sourceProfileId === 'all'
    ? browserProfiles
    : profiles.filter((p) => p.id === bState.sourceProfileId);

  const query = bState.sourceSearch.trim().toLowerCase();

  const matchesQuery = (bm) => {
    if (!query) return true;
    return (bm.title || '').toLowerCase().includes(query)
      || (bm.url || '').toLowerCase().includes(query)
      || (bm.category || '').toLowerCase().includes(query);
  };

  const renderSourceNode = (node, srcProfile) => {
    if (node.type === 'folder') {
      const descendants = collectDescendantBookmarks(node).filter(matchesQuery);
      if (query && descendants.length === 0) return '';
      const folderKey = keyOf(srcProfile.id, node.id);
      const expanded = query ? true : bState.expandedSource.has(folderKey);
      const checkedInFolder = descendants.filter((b) => bState.checked.has(keyOf(srcProfile.id, b.id))).length;
      const allChecked = descendants.length > 0 && checkedInFolder === descendants.length;
      const someChecked = checkedInFolder > 0 && checkedInFolder < descendants.length;

      return `
        <div class="picker-folder">
          <div class="picker-row">
            <button type="button" class="picker-toggle" data-src-toggle="${escapeHtml(folderKey)}" aria-expanded="${expanded}" aria-label="${expanded ? 'Collapse' : 'Expand'} ${escapeHtml(node.title)}">
              ${expanded ? ICONS.chevronDown : ICONS.chevronRight}
            </button>
            <input type="checkbox" class="js-src-folder-cb" data-folder-key="${escapeHtml(folderKey)}" data-src-profile="${escapeHtml(srcProfile.id)}" data-folder-id="${escapeHtml(node.id)}" data-indeterminate="${someChecked ? '1' : '0'}" ${allChecked ? 'checked' : ''} aria-label="Select all in ${escapeHtml(node.title)}">
            <span class="folder-icon">${ICONS.folder}</span>
            <div class="picker-label" data-src-toggle="${escapeHtml(folderKey)}">
              <span class="picker-title">${escapeHtml(node.title)}</span>
              <span class="picker-sub">${descendants.length} bookmark${descendants.length === 1 ? '' : 's'}</span>
            </div>
          </div>
          ${expanded ? `<div class="picker-children">${(node.children || []).map((c) => renderSourceNode(c, srcProfile)).join('')}</div>` : ''}
        </div>
      `;
    }

    if (!matchesQuery(node)) return '';
    const key = keyOf(srcProfile.id, node.id);
    const isChecked = bState.checked.has(key);
    const normUrl = (node.url || '').replace(/\/+$/, '').toLowerCase();
    const inTarget = existingUrls.has(normUrl);

    return `
      <label class="picker-row ${isChecked ? 'is-selected' : ''}">
        <span style="width:18px;flex-shrink:0;"></span>
        <input type="checkbox" class="js-src-bm-cb" data-bm-key="${escapeHtml(key)}" data-src-profile="${escapeHtml(srcProfile.id)}" data-bm-id="${escapeHtml(node.id)}" ${isChecked ? 'checked' : ''}>
        ${favHtml(node.url, node.title, true)}
        <span class="picker-label">
          <span class="picker-title">${escapeHtml(node.title)}</span>
          <span class="picker-sub">${escapeHtml(getDomain(node.url))}${node.category ? ` · ${escapeHtml(node.category)}` : ''}</span>
        </span>
        ${inTarget ? `<span class="chip chip-ok" style="font-size:10px;padding:1px 6px;">Added</span>` : ''}
      </label>
    `;
  };

  const sourceListHtml = chosenSources.map((sp) => {
    const t = sourceTrees.get(sp.id);
    if (!t) return '';
    const sections = ROOTS.map((root) => ({
      root,
      html: (t[root] || []).map((n) => renderSourceNode(n, sp)).join(''),
    })).filter((sec) => sec.html);
    if (!sections.length) return '';
    return `
      <div class="root-section">
        <div class="root-section-head">
          <span>${escapeHtml(sp.name)}</span>
          <span>${sp.bookmarkCount}</span>
        </div>
        ${sections.map((sec, i) => `
          ${i > 0 || sec.root !== 'bar' ? `<div style="margin-top:6px;padding-inline-start:6px;font-size:10.5px;color:var(--text-muted);text-transform:uppercase;">${escapeHtml(ROOT_LABELS[sec.root])}</div>` : ''}
          ${sec.html}`).join('')}
      </div>
    `;
  }).join('') || `<div class="empty-state"><strong>No matching bookmarks</strong>Try clearing your search or choosing another browser profile.</div>`;

  const renderTargetNodes = (nodes, rootKey) => (nodes || []).map((node) => {
    if (node.type === 'folder') {
      const expanded = bState.expandedTarget.has(node.id);
      return `
        <div class="picker-folder">
          <div class="editor-row" draggable="true" data-tgt-id="${escapeHtml(node.id)}" data-tgt-type="folder" data-tgt-root="${rootKey}">
            <button type="button" class="picker-toggle" data-tgt-toggle="${escapeHtml(node.id)}" aria-expanded="${expanded}" aria-label="${expanded ? 'Collapse' : 'Expand'} ${escapeHtml(node.title)}">
              ${expanded ? ICONS.chevronDown : ICONS.chevronRight}
            </button>
            <span class="folder-icon">${ICONS.folder}</span>
            <div class="picker-label">
              <span class="picker-title">${escapeHtml(node.title)}</span>
              <span class="picker-sub">${(node.children || []).length} item${(node.children || []).length === 1 ? '' : 's'}</span>
            </div>
            <div class="editor-row-actions">
              <button type="button" class="btn btn-icon sm btn-ghost" data-tgt-act="add-subfolder" data-id="${escapeHtml(node.id)}" data-root="${rootKey}" title="Add subfolder" aria-label="Add subfolder: ${escapeHtml(node.title)}">${ICONS.folderPlus}</button>
              <button type="button" class="btn btn-icon sm btn-ghost" data-tgt-act="add-bm" data-id="${escapeHtml(node.id)}" data-root="${rootKey}" title="Add bookmark inside" aria-label="Add bookmark inside: ${escapeHtml(node.title)}">${ICONS.plus}</button>
              <button type="button" class="btn btn-icon sm btn-ghost" data-tgt-act="up" data-id="${escapeHtml(node.id)}" title="Move up" aria-label="Move up: ${escapeHtml(node.title)}">${ICONS.up}</button>
              <button type="button" class="btn btn-icon sm btn-ghost" data-tgt-act="down" data-id="${escapeHtml(node.id)}" title="Move down" aria-label="Move down: ${escapeHtml(node.title)}">${ICONS.down}</button>
              <button type="button" class="btn btn-icon sm btn-ghost" data-tgt-act="edit" data-id="${escapeHtml(node.id)}" title="Rename folder" aria-label="Rename folder: ${escapeHtml(node.title)}">${ICONS.edit}</button>
              <button type="button" class="btn btn-icon sm btn-ghost" data-tgt-act="delete" data-id="${escapeHtml(node.id)}" title="Delete folder" aria-label="Delete folder: ${escapeHtml(node.title)}">${ICONS.trash}</button>
            </div>
          </div>
          ${expanded ? `
            <div class="picker-children">
              ${(node.children || []).length
                ? renderTargetNodes(node.children, rootKey)
                : `<div class="drop-zone-empty" data-empty-tgt="${escapeHtml(node.id)}" data-root="${rootKey}">Empty folder — drop items here or use checkmarks</div>`}
            </div>
          ` : ''}
        </div>
      `;
    }

    return `
      <div class="editor-row" draggable="true" data-tgt-id="${escapeHtml(node.id)}" data-tgt-type="bookmark" data-tgt-root="${rootKey}">
        <span style="width:18px;flex-shrink:0;"></span>
        ${favHtml(node.url, node.title, true)}
        <div class="picker-label">
          <span class="picker-title">${escapeHtml(node.title)}</span>
          <span class="picker-sub">${escapeHtml(getDomain(node.url))}${node.category ? ` · ${escapeHtml(node.category)}` : ''}</span>
        </div>
        <div class="editor-row-actions">
          <button type="button" class="btn btn-icon sm btn-ghost" data-tgt-act="up" data-id="${escapeHtml(node.id)}" title="Move up" aria-label="Move up: ${escapeHtml(node.title)}">${ICONS.up}</button>
          <button type="button" class="btn btn-icon sm btn-ghost" data-tgt-act="down" data-id="${escapeHtml(node.id)}" title="Move down" aria-label="Move down: ${escapeHtml(node.title)}">${ICONS.down}</button>
          <button type="button" class="btn btn-icon sm btn-ghost" data-tgt-act="edit" data-id="${escapeHtml(node.id)}" title="Edit bookmark" aria-label="Edit bookmark: ${escapeHtml(node.title)}">${ICONS.edit}</button>
          <button type="button" class="btn btn-icon sm btn-ghost" data-tgt-act="delete" data-id="${escapeHtml(node.id)}" title="Remove bookmark" aria-label="Remove bookmark: ${escapeHtml(node.title)}">${ICONS.trash}</button>
        </div>
      </div>
    `;
  }).join('');

  container.innerHTML = `
    <div class="page-header">
      <div>
        <h1 id="builder-heading">Profile Builder</h1>
        <p class="page-subtitle">Check bookmarks from any browser profile, build nested folders, and sync the custom profile back to your browser's bookmarks bar.</p>
      </div>
      <div class="header-actions">
        <div class="segmented" role="group" aria-label="Builder layout">
          <button type="button" data-bmode="builder" aria-pressed="${bState.viewMode === 'builder'}" class="${bState.viewMode === 'builder' ? 'is-active' : ''}">2-Pane Builder</button>
          <button type="button" data-bmode="split" aria-pressed="${bState.viewMode === 'split'}" class="${bState.viewMode === 'split' ? 'is-active' : ''}">Split + Live Mockup</button>
        </div>
        <button type="button" class="btn" id="btn-builder-new-custom">${ICONS.plus}<span>New Custom Profile</span></button>
      </div>
    </div>

    <div class="builder-toolbar">
      <div class="builder-toolbar-group">
        <label for="builder-target-select" style="font-size:12.5px;color:var(--text-secondary);font-weight:500;">Editing:</label>
        <select id="builder-target-select" class="select" style="width:auto;min-width:210px;">
          ${customProfiles.length ? `<optgroup label="Custom Profiles">${customProfiles.map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === activeProfile.id ? 'selected' : ''}>${escapeHtml(p.name)} (${p.bookmarkCount})</option>`).join('')}</optgroup>` : ''}
          ${browserProfiles.length ? `<optgroup label="Browser Profiles">${browserProfiles.map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === activeProfile.id ? 'selected' : ''}>${escapeHtml(p.name)} (${p.bookmarkCount})</option>`).join('')}</optgroup>` : ''}
        </select>
        <span class="chip">${counts.bookmarks} bookmarks</span>
        <span class="chip">${counts.folders} folders</span>
        <span class="chip ${dirty ? 'chip-warn' : 'chip-ok'}">${dirty ? 'Unsaved changes' : 'Saved'}</span>
      </div>

      <div class="builder-toolbar-group">
        <button type="button" class="btn btn-sm btn-ghost" id="btn-b-undo" ${canUndo ? '' : 'disabled'} title="Undo">${ICONS.undo}<span>Undo</span></button>
        <button type="button" class="btn btn-sm btn-ghost" id="btn-b-redo" ${canRedo ? '' : 'disabled'} title="Redo">${ICONS.redo}<span>Redo</span></button>
        <button type="button" class="btn btn-sm" id="btn-b-snaps">${ICONS.history}<span>Snapshots</span></button>
        <button type="button" class="btn btn-sm" id="btn-b-export">${ICONS.download}<span>Export File</span></button>
        <button type="button" class="btn btn-sm" id="btn-b-sync-browser">${ICONS.sync}<span>Sync to Browser</span></button>
        <button type="button" class="btn btn-sm btn-primary" id="btn-b-save" ${saving ? 'disabled' : ''}>${ICONS.save}<span>${saving ? 'Saving…' : dirty ? 'Save Changes*' : 'Saved'}</span></button>
      </div>
    </div>

    <div class="builder-grid ${bState.viewMode === 'split' ? 'is-split' : ''}">
      <!-- Pane 1: Source Checkmark Picker -->
      <div class="pane">
        <div class="pane-header">
          <div class="pane-title-row">
            <h2>1. Pick from Browser Profiles</h2>
            ${checkedCount > 0 ? `<button type="button" class="btn btn-xs btn-ghost" id="btn-clear-checked">Clear (${checkedCount})</button>` : ''}
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <select id="builder-source-select" class="select" style="flex:1;min-width:140px;" aria-label="Source browser profile">
              <option value="all" ${bState.sourceProfileId === 'all' ? 'selected' : ''}>All Browser Profiles (${browserProfiles.length})</option>
              ${profiles.map((p) => `<option value="${escapeHtml(p.id)}" ${bState.sourceProfileId === p.id ? 'selected' : ''}>${escapeHtml(p.name)} (${p.bookmarkCount})</option>`).join('')}
            </select>
          </div>
          <search>
            <div class="search-box">
              ${ICONS.search}
              <input type="search" id="builder-source-search" placeholder="Filter source bookmarks..." value="${escapeHtml(bState.sourceSearch)}" aria-label="Filter source bookmarks">
            </div>
          </search>
        </div>

        <div class="pane-body" id="builder-source-list">${sourceListHtml}</div>

        <div class="pane-footer">
          <select id="builder-dest-folder" class="select" style="flex:1;min-width:145px;" aria-label="Destination folder in custom profile">
            ${ROOTS.map((root) => `
              <option value="${escapeHtml(destKey(root, ''))}" ${bState.targetDest === destKey(root, '') ? 'selected' : ''}>Root: ${escapeHtml(ROOT_LABELS[root])}</option>
              ${folders.filter((f) => f.rootKey === root).map((f) => `<option value="${escapeHtml(destKey(root, f.id))}" ${bState.targetDest === destKey(root, f.id) ? 'selected' : ''}>${'— '.repeat(f.depth + 1)}${escapeHtml(f.title)}</option>`).join('')}
            `).join('')}
          </select>
          <button type="button" class="btn btn-sm btn-primary" id="btn-add-checked" ${checkedCount === 0 ? 'disabled' : ''}>
            ${ICONS.plus}<span>Add Selected (${checkedCount})</span>
          </button>
        </div>
      </div>

      <!-- Pane 2: Target Custom Profile Tree -->
      <div class="pane">
        <div class="pane-header">
          <div class="pane-title-row">
            <h2>2. ${escapeHtml(activeProfile.name)} Structure</h2>
            <div style="display:flex;gap:5px;">
              <button type="button" class="btn btn-xs" id="btn-tgt-new-folder">${ICONS.folderPlus}<span>Folder</span></button>
              <button type="button" class="btn btn-xs" id="btn-tgt-new-bm">${ICONS.plus}<span>Link</span></button>
            </div>
          </div>
          <p class="text-muted" style="font-size:12px;">Drag rows to reorder or drop onto any folder to nest subfolders. Changes update the mockup instantly.</p>
        </div>

        <div class="pane-body" id="builder-target-tree">
          ${ROOTS.map((root) => `
          <div class="root-section">
            <div class="root-section-head">
              <span>${escapeHtml(ROOT_LABELS[root])}</span>
              <button type="button" class="btn btn-xs btn-ghost" data-add-root-folder="${root}">${ICONS.folderPlus}<span>New Folder</span></button>
            </div>
            ${renderTargetNodes(activeTree[root], root) || `<div class="drop-zone-empty" data-root-drop-tgt="${root}">${root === 'bar' ? 'Check bookmarks on the left and click Add Selected, or drag items here.' : `Empty — drag items here or add to ${escapeHtml(ROOT_LABELS[root])}.`}</div>`}
          </div>`).join('')}
        </div>
      </div>

      ${bState.viewMode === 'split' ? `<div class="builder-mockup-pane" id="builder-inline-mockup"></div>` : ''}
    </div>
  `;

  // Apply indeterminate state on folder checkboxes
  container.querySelectorAll('.js-src-folder-cb').forEach((cb) => {
    cb.indeterminate = cb.dataset.indeterminate === '1';
  });

  // Render inline mockup when in split view
  if (bState.viewMode === 'split') {
    const inlineEl = container.querySelector('#builder-inline-mockup');
    if (inlineEl) {
      renderBrowserMockup(inlineEl, {
        profile: activeProfile,
        tree: activeTree,
        compact: true,
        onMutate: onMutateTarget,
        onAddBookmark,
        onAddFolder,
        onEditNode,
        onSave,
        onExport,
        onUndo,
        onRedo,
        canUndo,
        canRedo,
        dirty,
        saving,
      });
    }
  }

  // Toolbar bindings
  const currentArgs = props;
  container.querySelectorAll('[data-bmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      bState.viewMode = btn.dataset.bmode;
      renderProfileBuilder(container, currentArgs);
    });
  });

  container.querySelector('#btn-builder-new-custom')?.addEventListener('click', onNewCustomProfile);
  container.querySelector('#builder-target-select')?.addEventListener('change', async (e) => {
    const ok = await onSwitchTarget(e.target.value);
    if (!ok) renderProfileBuilder(container, currentArgs); // revert select to active profile
  });
  container.querySelector('#btn-b-undo')?.addEventListener('click', onUndo);
  container.querySelector('#btn-b-redo')?.addEventListener('click', onRedo);
  container.querySelector('#btn-b-snaps')?.addEventListener('click', () => onOpenSnapshots(activeProfile.id));
  container.querySelector('#btn-b-export')?.addEventListener('click', () => onExport(activeProfile.id));
  container.querySelector('#btn-b-sync-browser')?.addEventListener('click', () => onOpenSyncBind(activeProfile));
  container.querySelector('#btn-b-save')?.addEventListener('click', onSave);

  // Source picker bindings
  container.querySelector('#builder-source-select')?.addEventListener('change', (e) => {
    bState.sourceProfileId = e.target.value;
    renderProfileBuilder(container, currentArgs);
  });

  const searchInput = container.querySelector('#builder-source-search');
  searchInput?.addEventListener('input', (e) => {
    const pos = e.target.selectionStart;
    bState.sourceSearch = e.target.value;
    renderProfileBuilder(container, currentArgs);
    const next = container.querySelector('#builder-source-search');
    if (next) {
      next.focus();
      next.setSelectionRange(pos, pos);
    }
  });

  container.querySelectorAll('[data-src-toggle]').forEach((el) => {
    el.addEventListener('click', () => {
      const key = el.dataset.srcToggle;
      if (bState.expandedSource.has(key)) bState.expandedSource.delete(key);
      else bState.expandedSource.add(key);
      renderProfileBuilder(container, currentArgs);
    });
  });

  container.querySelectorAll('.js-src-bm-cb').forEach((cb) => {
    cb.addEventListener('change', () => {
      const key = cb.dataset.bmKey;
      const srcId = cb.dataset.srcProfile;
      const bmId = cb.dataset.bmId;
      if (cb.checked) {
        const loc = findNodeLocation(sourceTrees.get(srcId), bmId);
        if (loc?.node) bState.checked.set(key, loc.node);
      } else {
        bState.checked.delete(key);
      }
      renderProfileBuilder(container, currentArgs);
    });
  });

  container.querySelectorAll('.js-src-folder-cb').forEach((cb) => {
    cb.addEventListener('change', () => {
      const srcId = cb.dataset.srcProfile;
      const fId = cb.dataset.folderId;
      const loc = findNodeLocation(sourceTrees.get(srcId), fId);
      if (!loc?.node) return;
      const items = collectDescendantBookmarks(loc.node).filter(matchesQuery);
      for (const bm of items) {
        const key = keyOf(srcId, bm.id);
        if (cb.checked) bState.checked.set(key, bm);
        else bState.checked.delete(key);
      }
      renderProfileBuilder(container, currentArgs);
    });
  });

  container.querySelector('#btn-clear-checked')?.addEventListener('click', () => {
    bState.checked.clear();
    renderProfileBuilder(container, currentArgs);
  });

  container.querySelector('#builder-dest-folder')?.addEventListener('change', (e) => {
    bState.targetDest = e.target.value;
  });

  container.querySelector('#btn-add-checked')?.addEventListener('click', () => {
    if (bState.checked.size === 0) return;
    const { root: rootKey, folderId } = parseDest(bState.targetDest);
    const items = [...bState.checked.values()];
    // Dedupe against the whole tree (all roots), not just the destination.
    const seen = collectUrls(activeTree);
    const toAdd = [];
    let skipped = 0;
    for (const item of items) {
      const norm = (item.url || '').replace(/\/+$/, '').toLowerCase();
      if (!norm || seen.has(norm)) { skipped++; continue; }
      seen.add(norm);
      toAdd.push(item);
    }
    const skipNote = skipped ? ` (${skipped} duplicate${skipped === 1 ? '' : 's'} skipped)` : '';
    if (!toAdd.length) {
      onMutateTarget(() => false, `Nothing added — all ${items.length} already in this profile${skipNote}`);
      return; // keep selection so the user can pick another destination
    }
    const ok = onMutateTarget((draft) => {
      const destArr = (() => {
        if (folderId) {
          const loc = findNodeLocation(draft, folderId);
          if (loc?.node?.type === 'folder') {
            if (!Array.isArray(loc.node.children)) loc.node.children = [];
            return loc.node.children;
          }
        }
        if (!Array.isArray(draft[rootKey])) draft[rootKey] = [];
        return draft[rootKey];
      })();
      for (const item of toAdd) {
        destArr.push({
          id: `b_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`,
          type: 'bookmark',
          title: item.title,
          url: item.url,
          category: item.category || 'General',
          tags: item.tags ? [...item.tags] : [],
          dateAdded: Date.now(),
        });
      }
      if (folderId) bState.expandedTarget.add(folderId);
      return true;
    }, `Added ${toAdd.length} bookmark${toAdd.length === 1 ? '' : 's'} to profile${skipNote}`);
    if (ok) {
      bState.checked.clear();
      renderProfileBuilder(container, currentArgs);
    }
  });

  // Target tree toolbar & row controls
  container.querySelector('#btn-tgt-new-folder')?.addEventListener('click', () => onAddFolder('bar', null));
  container.querySelector('#btn-tgt-new-bm')?.addEventListener('click', () => onAddBookmark('bar', null));
  container.querySelectorAll('[data-add-root-folder]').forEach((btn) => {
    btn.addEventListener('click', () => onAddFolder(btn.dataset.addRootFolder, null));
  });

  container.querySelectorAll('[data-tgt-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.tgtToggle;
      if (bState.expandedTarget.has(id)) bState.expandedTarget.delete(id);
      else bState.expandedTarget.add(id);
      renderProfileBuilder(container, currentArgs);
    });
  });

  container.querySelectorAll('[data-tgt-act]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const act = btn.dataset.tgtAct;
      const id = btn.dataset.id;
      const rootKey = btn.dataset.root || 'bar';
      const loc = findNodeLocation(activeTree, id);
      if (!loc) return;
      if (act === 'add-subfolder') {
        bState.expandedTarget.add(id);
        onAddFolder(rootKey, id);
      } else if (act === 'add-bm') {
        bState.expandedTarget.add(id);
        onAddBookmark(rootKey, id);
      } else if (act === 'up' || act === 'down') {
        onMutateTarget((draft) => reorderSibling(draft, id, act), `Moved ${act}`);
      } else if (act === 'edit') {
        onEditNode(loc.node);
      } else if (act === 'delete') {
        onDeleteNode(loc.node);
      }
    });
  });

  // Drag & drop inside target tree
  container.querySelectorAll('.editor-row[data-tgt-id]').forEach((row) => {
    const id = row.dataset.tgtId;
    const type = row.dataset.tgtType;
    const rootKey = row.dataset.tgtRoot || 'bar';

    row.addEventListener('dragstart', (e) => {
      bState.draggingTargetId = id;
      row.classList.add('is-dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', id);
      e.stopPropagation();
    });
    row.addEventListener('dragend', () => {
      bState.draggingTargetId = null;
      row.classList.remove('is-dragging');
      container.querySelectorAll('.drop-before,.drop-after,.drop-inside,.is-over').forEach((n) => {
        n.classList.remove('drop-before', 'drop-after', 'drop-inside', 'is-over');
      });
    });
    row.addEventListener('dragover', (e) => {
      if (!bState.draggingTargetId || bState.draggingTargetId === id) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = row.getBoundingClientRect();
      const relY = (e.clientY - rect.top) / Math.max(1, rect.height);
      row.classList.remove('drop-before', 'drop-after', 'drop-inside');
      if (type === 'folder' && relY > 0.25 && relY < 0.75) row.classList.add('drop-inside');
      else if (relY < 0.5) row.classList.add('drop-before');
      else row.classList.add('drop-after');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drop-before', 'drop-after', 'drop-inside'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const srcId = bState.draggingTargetId || e.dataTransfer.getData('text/plain');
      const pos = row.classList.contains('drop-inside')
        ? 'inside'
        : row.classList.contains('drop-after') ? 'after' : 'before';
      row.classList.remove('drop-before', 'drop-after', 'drop-inside');
      if (!srcId || srcId === id) return;
      if (pos === 'inside') bState.expandedTarget.add(id);
      onMutateTarget((draft) => moveNode(draft, srcId, id, pos, rootKey), pos === 'inside' ? 'Moved into folder' : 'Reordered item');
    });
  });

  container.querySelectorAll('[data-empty-tgt],[data-root-drop-tgt]').forEach((dz) => {
    dz.addEventListener('dragover', (e) => {
      if (!bState.draggingTargetId) return;
      e.preventDefault();
      e.stopPropagation();
      dz.classList.add('is-over');
    });
    dz.addEventListener('dragleave', () => dz.classList.remove('is-over'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dz.classList.remove('is-over');
      const srcId = bState.draggingTargetId || e.dataTransfer.getData('text/plain');
      if (!srcId) return;
      const folderId = dz.dataset.emptyTgt || null;
      const rootKey = dz.dataset.root || dz.dataset.rootDropTgt || 'bar';
      onMutateTarget((draft) => moveNode(draft, srcId, folderId, 'inside', rootKey), 'Moved item');
    });
  });
}
