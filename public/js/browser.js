import { ICONS, browserDisplayName, escapeHtml, favHtml, getDomain } from './icons.js';
import { ROOTS, ROOT_LABELS, isSafeBookmarkUrl, listFolders } from './tree.js';

const brState = {
  search: '',
  category: 'All',
  profileFilter: 'all',
  dedupe: true,
  sort: 'category',       // 'category' | 'title-asc' | 'title-desc' | 'domain' | 'recent' | 'sources'
  groupBy: 'category',    // 'category' | 'domain' | 'none'
  selected: new Map(),    // JSON.stringify([profileId, id, url]) -> bookmark item
  destProfileId: '',
  destFolder: JSON.stringify(['bar', '']), // JSON.stringify([rootKey, folderId])
};

// Composite keys are JSON so IDs/URLs containing '::' cannot collide.
const bmKey = (bm) => JSON.stringify([bm.profileId || 'all', bm.id, bm.url]);
const destKey = (root, folderId) => JSON.stringify([root, folderId || '']);
function parseDest(value) {
  try {
    const [root, folderId] = JSON.parse(value);
    return { root: ROOTS.includes(root) ? root : 'bar', folderId: folderId || null };
  } catch {
    return { root: 'bar', folderId: null };
  }
}

export function clearBrowserSelected() {
  brState.selected.clear();
}

function reorderContainerNodes(container, orderedNodes) {
  const move = Object.hasOwn(Element.prototype, 'moveBefore')
    ? (node) => container.moveBefore(node, null)
    : (node) => container.append(node);
  for (const node of orderedNodes) move(node);
}

function sortBookmarks(list, sortKey) {
  const copy = [...list];
  copy.sort((a, b) => {
    switch (sortKey) {
      case 'title-asc':
        return (a.title || '').localeCompare(b.title || '');
      case 'title-desc':
        return (b.title || '').localeCompare(a.title || '');
      case 'domain':
        return getDomain(a.url).localeCompare(getDomain(b.url)) || (a.title || '').localeCompare(b.title || '');
      case 'recent':
        return (Number(b.dateAdded) || 0) - (Number(a.dateAdded) || 0);
      case 'sources':
        return (b.sources?.length || 1) - (a.sources?.length || 1) || (a.title || '').localeCompare(b.title || '');
      case 'category':
      default:
        return (a.category || 'General').localeCompare(b.category || 'General') || (a.title || '').localeCompare(b.title || '');
    }
  });
  return copy;
}

export function renderBookmarkBrowser(container, props) {
  const {
    bookmarks,
    categories,
    profiles,
    profileTrees,
    onEditBookmark,
    onDeleteBookmark,
    onBulkAddToProfile,
    onToggleDedupe,
    announce,
  } = props;
  const customProfiles = profiles.filter((p) => p.type === 'custom');
  if (!brState.destProfileId || !profiles.some((p) => p.id === brState.destProfileId)) {
    brState.destProfileId = (customProfiles[0] || profiles[0])?.id || '';
  }

  const query = brState.search.trim().toLowerCase();
  const baseList = bookmarks.filter((bm) => {
    if (brState.profileFilter !== 'all') {
      const inProfile = bm.sources?.some((s) => s.profileId === brState.profileFilter) || bm.profileId === brState.profileFilter;
      if (!inProfile) return false;
    }
    if (!query) return true;
    return (bm.title || '').toLowerCase().includes(query)
      || (bm.url || '').toLowerCase().includes(query)
      || (bm.category || '').toLowerCase().includes(query)
      || (bm.tags || []).some((t) => t.toLowerCase().includes(query))
      || (bm.folderPath || '').toLowerCase().includes(query);
  });

  // Compute category counts BEFORE category filter
  const catCounts = new Map();
  for (const c of categories) catCounts.set(c, 0);
  for (const bm of baseList) {
    const cat = bm.category || 'General';
    catCounts.set(cat, (catCounts.get(cat) || 0) + 1);
  }

  const filtered = brState.category === 'All'
    ? baseList
    : baseList.filter((bm) => (bm.category || 'General') === brState.category);

  const sorted = sortBookmarks(filtered, brState.sort);

  const makeCardHtml = (bm) => {
    const key = bmKey(bm);
    const isSelected = brState.selected.has(key);
    const domain = getDomain(bm.url);
    const sourcesHtml = (bm.sources || []).slice(0, 3).map((s) => `
      <span class="chip" style="font-size:10.5px;padding:1px 6px;" title="${escapeHtml(s.profileName)}${s.folderPath ? ` › ${escapeHtml(s.folderPath)}` : ''}">
        ${escapeHtml(s.profileType === 'custom' ? s.profileName : browserDisplayName(s.browserKind))}
      </span>
    `).join('');
    const extraSrc = (bm.sources?.length || 0) > 3 ? `<span class="chip" style="font-size:10.5px;padding:1px 6px;">+${bm.sources.length - 3}</span>` : '';

    return `
      <article class="bm-card ${isSelected ? 'is-selected' : ''}" data-bm-key="${escapeHtml(key)}" data-sort-title="${escapeHtml(bm.title)}" data-sort-domain="${escapeHtml(domain)}" data-sort-cat="${escapeHtml(bm.category || 'General')}" data-sort-recent="${Number(bm.dateAdded) || 0}" data-sort-sources="${bm.sources?.length || 1}">
        <div class="bm-card-top">
          <input type="checkbox" class="js-br-cb" data-key="${escapeHtml(key)}" ${isSelected ? 'checked' : ''} aria-label="Select ${escapeHtml(bm.title)}">
          <div class="bm-card-info">
            <div class="bm-card-title">
              ${favHtml(bm.url, bm.title, true)}
              ${isSafeBookmarkUrl(bm.url)
                ? `<a href="${escapeHtml(bm.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(bm.title)}">${escapeHtml(bm.title)}</a>`
                : `<span class="bm-inert-url" title="Blocked unsafe URL scheme: ${escapeHtml(bm.url)}">${escapeHtml(bm.title)}</span>`}
            </div>
            <div class="bm-card-url">${escapeHtml(domain)}${bm.folderPath ? ` · ${escapeHtml(bm.folderPath)}` : ''}</div>
          </div>
          <div style="display:flex;gap:2px;">
            <button type="button" class="btn btn-icon sm btn-ghost" data-br-edit="${escapeHtml(bm.id)}" data-br-profile="${escapeHtml(bm.profileId)}" title="Edit category, title, or tags" aria-label="Edit ${escapeHtml(bm.title)} in ${escapeHtml(bm.profileName || 'its profile')}">${ICONS.edit}</button>
            <button type="button" class="btn btn-icon sm btn-ghost" data-br-del="${escapeHtml(bm.id)}" data-br-profile="${escapeHtml(bm.profileId)}" title="Remove from profile" aria-label="Delete ${escapeHtml(bm.title)} from ${escapeHtml(bm.profileName || 'its profile')}">${ICONS.trash}</button>
          </div>
        </div>
        <div class="bm-card-foot">
          <div class="bm-sources">
            <span class="chip chip-accent" style="font-size:10.5px;padding:1px 7px;">${escapeHtml(bm.category || 'General')}</span>
            <span class="chip" style="font-size:10.5px;padding:1px 6px;" title="Copies of this bookmark across profiles">${bm.sources?.length || 1} source${(bm.sources?.length || 1) === 1 ? '' : 's'}</span>
            ${sourcesHtml}${extraSrc}
          </div>
          ${(bm.tags || []).length ? `<div class="bm-tags">${(bm.tags || []).slice(0, 2).map((t) => `<span class="text-muted" style="font-size:11px;">#${escapeHtml(t)}</span>`).join('')}</div>` : ''}
        </div>
      </article>
    `;
  };

  // Grouping
  let contentHtml = '';
  if (sorted.length === 0) {
    contentHtml = `<div class="empty-state"><strong>No bookmarks match your filters</strong>Try clearing your search or selecting "All" categories.</div>`;
  } else if (brState.groupBy === 'none') {
    contentHtml = `<div class="bm-grid" id="br-flat-grid">${sorted.map(makeCardHtml).join('')}</div>`;
  } else {
    const groups = new Map();
    for (const bm of sorted) {
      const gKey = brState.groupBy === 'domain' ? (getDomain(bm.url) || 'Other') : (bm.category || 'General');
      if (!groups.has(gKey)) groups.set(gKey, []);
      groups.get(gKey).push(bm);
    }
    const orderedKeys = [...groups.keys()].sort((a, b) => a.localeCompare(b));
    contentHtml = orderedKeys.map((gKey) => `
      <div class="bm-group">
        <h2 class="bm-group-title">${escapeHtml(gKey)} <span class="count-pill">${groups.get(gKey).length}</span></h2>
        <div class="bm-grid">${groups.get(gKey).map(makeCardHtml).join('')}</div>
      </div>
    `).join('');
  }

  const destTree = profileTrees.get(brState.destProfileId);
  const destFolders = destTree ? listFolders(destTree) : [];
  const dest = parseDest(brState.destFolder);
  if (dest.folderId && !destFolders.some((f) => f.rootKey === dest.root && f.id === dest.folderId)) {
    brState.destFolder = destKey('bar', '');
  }

  container.innerHTML = `
    <div class="page-header">
      <div>
        <h1 id="browser-heading">All Bookmarks</h1>
        <p class="page-subtitle">Browse every bookmark across all browser profiles, sort by category or topic, edit metadata, and send selections to any custom profile.</p>
      </div>
      <div class="header-actions">
        <label class="checkbox-inline" style="background:var(--bg-surface);border:1px solid var(--border-subtle);padding:6px 11px;border-radius:8px;">
          <input type="checkbox" id="br-dedupe-cb" ${brState.dedupe ? 'checked' : ''}>
          <span>Deduplicate URLs</span>
        </label>
        <span class="chip">${sorted.length} shown</span>
      </div>
    </div>

    <div class="browser-filter-bar">
      <search>
        <div class="search-box">
          ${ICONS.search}
          <input type="search" id="br-search" placeholder="Search title, domain, category, folder, or #tag..." value="${escapeHtml(brState.search)}" aria-label="Search all bookmarks">
        </div>
      </search>

      <select id="br-profile-filter" class="select" style="width:auto;min-width:160px;" aria-label="Filter by profile">
        <option value="all" ${brState.profileFilter === 'all' ? 'selected' : ''}>All Profiles</option>
        ${profiles.map((p) => `<option value="${escapeHtml(p.id)}" ${brState.profileFilter === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
      </select>

      <select id="br-sort" class="select" style="width:auto;min-width:155px;" aria-label="Sort bookmarks">
        <option value="category" ${brState.sort === 'category' ? 'selected' : ''}>Sort: Category / Topic</option>
        <option value="title-asc" ${brState.sort === 'title-asc' ? 'selected' : ''}>Sort: Title A–Z</option>
        <option value="title-desc" ${brState.sort === 'title-desc' ? 'selected' : ''}>Sort: Title Z–A</option>
        <option value="domain" ${brState.sort === 'domain' ? 'selected' : ''}>Sort: Domain</option>
        <option value="recent" ${brState.sort === 'recent' ? 'selected' : ''}>Sort: Recently Added</option>
        <option value="sources" ${brState.sort === 'sources' ? 'selected' : ''}>Sort: Most Browsers</option>
      </select>

      <div class="segmented" role="group" aria-label="Group by">
        <button type="button" data-br-group="category" aria-pressed="${brState.groupBy === 'category'}" class="${brState.groupBy === 'category' ? 'is-active' : ''}">By Topic</button>
        <button type="button" data-br-group="domain" aria-pressed="${brState.groupBy === 'domain'}" class="${brState.groupBy === 'domain' ? 'is-active' : ''}">By Domain</button>
        <button type="button" data-br-group="none" aria-pressed="${brState.groupBy === 'none'}" class="${brState.groupBy === 'none' ? 'is-active' : ''}">Flat</button>
      </div>
    </div>

    <div class="category-pills" role="group" aria-label="Filter by category or topic">
      <button type="button" class="cat-pill ${brState.category === 'All' ? 'is-active' : ''}" aria-pressed="${brState.category === 'All'}" data-br-cat="All">
        <span>All</span><span class="cat-n">${baseList.length}</span>
      </button>
      ${categories.filter((c) => (catCounts.get(c) || 0) > 0 || brState.category === c).map((c) => `
        <button type="button" class="cat-pill ${brState.category === c ? 'is-active' : ''}" aria-pressed="${brState.category === c}" data-br-cat="${escapeHtml(c)}">
          <span>${escapeHtml(c)}</span><span class="cat-n">${catCounts.get(c) || 0}</span>
        </button>
      `).join('')}
    </div>

    <div id="br-results">${contentHtml}</div>

    ${brState.selected.size > 0 ? `
      <div class="bulk-floating-bar">
        <div class="gap-sm">
          <span class="chip chip-accent">${brState.selected.size} selected</span>
          <button type="button" class="btn btn-xs btn-ghost" id="br-clear-sel">Clear</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
          <select id="br-dest-profile" class="select" style="width:auto;min-width:170px;" aria-label="Target profile">
            ${profiles.map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === brState.destProfileId ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
          </select>
          <select id="br-dest-folder" class="select" style="width:auto;min-width:165px;" aria-label="Target folder">
            ${ROOTS.map((root) => `
              <option value="${escapeHtml(destKey(root, ''))}" ${brState.destFolder === destKey(root, '') ? 'selected' : ''}>${escapeHtml(ROOT_LABELS[root])} (Root)</option>
              ${destFolders.filter((f) => f.rootKey === root).map((f) => `<option value="${escapeHtml(destKey(root, f.id))}" ${brState.destFolder === destKey(root, f.id) ? 'selected' : ''}>${'— '.repeat(f.depth + 1)}${escapeHtml(f.title)}</option>`).join('')}
            `).join('')}
          </select>
          <button type="button" class="btn btn-sm btn-primary" id="br-send-selected">${ICONS.plus}<span>Add to Profile</span></button>
        </div>
      </div>
    ` : ''}
  `;

  const currentArgs = props;

  const searchEl = container.querySelector('#br-search');
  searchEl?.addEventListener('input', (e) => {
    const pos = e.target.selectionStart;
    brState.search = e.target.value;
    renderBookmarkBrowser(container, currentArgs);
    const next = container.querySelector('#br-search');
    if (next) {
      next.focus();
      next.setSelectionRange(pos, pos);
    }
  });

  container.querySelector('#br-dedupe-cb')?.addEventListener('change', (e) => {
    brState.dedupe = e.target.checked;
    brState.selected.clear();
    onToggleDedupe?.(brState.dedupe);
  });

  container.querySelector('#br-profile-filter')?.addEventListener('change', (e) => {
    brState.profileFilter = e.target.value;
    renderBookmarkBrowser(container, currentArgs);
  });

  container.querySelector('#br-sort')?.addEventListener('change', (e) => {
    brState.sort = e.target.value;
    const flatGrid = container.querySelector('#br-flat-grid');
    if (flatGrid && brState.groupBy === 'none' && flatGrid.children.length <= 200) {
      const nodes = [...flatGrid.children];
      nodes.sort((a, b) => {
        switch (brState.sort) {
          case 'title-asc': return a.dataset.sortTitle.localeCompare(b.dataset.sortTitle);
          case 'title-desc': return b.dataset.sortTitle.localeCompare(a.dataset.sortTitle);
          case 'domain': return a.dataset.sortDomain.localeCompare(b.dataset.sortDomain);
          case 'recent': return Number(b.dataset.sortRecent) - Number(a.dataset.sortRecent);
          case 'sources': return Number(b.dataset.sortSources) - Number(a.dataset.sortSources);
          default: return a.dataset.sortCat.localeCompare(b.dataset.sortCat) || a.dataset.sortTitle.localeCompare(b.dataset.sortTitle);
        }
      });
      const apply = () => reorderContainerNodes(flatGrid, nodes);
      if (flatGrid.startViewTransition) flatGrid.startViewTransition(apply);
      else if (document.startViewTransition) document.startViewTransition(apply);
      else apply();
      announce?.(`Sorted by ${e.target.options[e.target.selectedIndex].text.replace('Sort: ', '')}, ${nodes.length} bookmarks`);
      return;
    }
    renderBookmarkBrowser(container, currentArgs);
    announce?.(`Sorted ${sorted.length} bookmarks by ${e.target.options[e.target.selectedIndex].text.replace('Sort: ', '')}`);
  });

  container.querySelectorAll('[data-br-group]').forEach((btn) => {
    btn.addEventListener('click', () => {
      brState.groupBy = btn.dataset.brGroup;
      renderBookmarkBrowser(container, currentArgs);
    });
  });

  container.querySelectorAll('[data-br-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      brState.category = btn.dataset.brCat;
      renderBookmarkBrowser(container, currentArgs);
    });
  });

  container.querySelectorAll('.js-br-cb').forEach((cb) => {
    cb.addEventListener('change', () => {
      const key = cb.dataset.key;
      const bm = sorted.find((b) => bmKey(b) === key);
      if (cb.checked && bm) brState.selected.set(key, bm);
      else brState.selected.delete(key);
      renderBookmarkBrowser(container, currentArgs);
    });
  });

  container.querySelectorAll('[data-br-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const bm = sorted.find((b) => b.id === btn.dataset.brEdit && b.profileId === btn.dataset.brProfile);
      if (bm) onEditBookmark?.(bm);
    });
  });

  container.querySelectorAll('[data-br-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const bm = sorted.find((b) => b.id === btn.dataset.brDel && b.profileId === btn.dataset.brProfile);
      if (bm) onDeleteBookmark?.(bm);
    });
  });

  container.querySelector('#br-clear-sel')?.addEventListener('click', () => {
    brState.selected.clear();
    renderBookmarkBrowser(container, currentArgs);
  });

  container.querySelector('#br-dest-profile')?.addEventListener('change', (e) => {
    brState.destProfileId = e.target.value;
    brState.destFolder = destKey('bar', '');
    renderBookmarkBrowser(container, currentArgs);
  });

  container.querySelector('#br-dest-folder')?.addEventListener('change', (e) => {
    brState.destFolder = e.target.value;
  });

  container.querySelector('#br-send-selected')?.addEventListener('click', async (e) => {
    const { root, folderId } = parseDest(brState.destFolder);
    const items = [...brState.selected.values()];
    e.currentTarget.disabled = true;
    try {
      const ok = await onBulkAddToProfile?.(brState.destProfileId, root, folderId, items);
      if (ok) {
        brState.selected.clear();
        renderBookmarkBrowser(container, currentArgs);
      }
    } finally {
      if (e.currentTarget.isConnected) e.currentTarget.disabled = false;
    }
  });
}
