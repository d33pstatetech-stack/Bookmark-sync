import { api, hasToken } from './api.js';
import {
  ICONS,
  browserDisplayName,
  browserMonogram,
  escapeHtml,
  formatRelativeTime,
} from './icons.js';
import {
  addNode,
  cloneTree,
  collectUrls,
  findNodeLocation,
  genClientId,
  removeNode,
} from './tree.js';
import { closeMockupDropdown, renderBrowserMockup } from './mockup.js';
import { clearBuilderChecked, renderProfileBuilder, resetBuilderDestination } from './builder.js';
import { clearBrowserSelected, renderBookmarkBrowser } from './browser.js';

const appState = {
  view: 'profiles',          // 'profiles' | 'builder' | 'mockup' | 'browser'
  profiles: [],
  profileTrees: new Map(),   // Map<profileId, tree>
  categories: [],
  bookmarks: [],
  dedupe: true,
  events: [],
  activeProfileId: null,     // currently edited profile in builder & mockup
  activeVersion: null,       // server version the working tree is based on
  workingTree: null,         // editable working copy of activeProfile
  dirty: false,
  history: [],
  historyIndex: -1,
  savedIndex: -1,            // history index matching the saved state (-1 = unreachable)
  historyShifts: 0,          // entries dropped from the front by the history cap
  saving: false,
  healthOk: false,
};

/* ------------------------------------------------------------------ */
/* Helpers: Announcements, Toasts, Dialogs, Confirm                   */
/* ------------------------------------------------------------------ */

function announce(msg) {
  const el = document.getElementById('sr-status');
  if (el) el.textContent = msg;
}

function showToast(message, kind = 'info', duration = 3600) {
  const region = document.getElementById('toast-region');
  if (!region) return;
  const openModal = document.querySelector('dialog[open]');
  if (openModal) {
    // Avoid hidden toasts behind an inert modal
    announce(message);
    return;
  }

  const toast = document.createElement('div');
  toast.className = `toast-item is-${kind}`;
  toast.setAttribute('popover', 'manual');
  toast.innerHTML = `
    <span style="flex:1;">${escapeHtml(message)}</span>
    <button type="button" class="toast-close" aria-label="Dismiss notification">&times;</button>
  `;
  region.appendChild(toast);

  const dismiss = () => {
    try { toast.hidePopover?.(); } catch {}
    toast.remove();
  };
  toast.querySelector('.toast-close').addEventListener('click', dismiss);

  try {
    toast.showPopover?.();
  } catch {
    toast.style.display = 'flex';
  }
  announce(message);

  if (duration > 0) {
    let timer = setTimeout(dismiss, duration);
    toast.addEventListener('focusin', () => clearTimeout(timer));
    toast.addEventListener('focusout', () => {
      timer = setTimeout(dismiss, 2200);
    });
  }
}

function setupDialogFallbacks() {
  // Light-dismiss fallback for browsers without <dialog closedby>
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) dialog.close();
      });
    }
  }

  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeDialog)?.close();
    });
  });
}

function openDialog(el) {
  const dialog = typeof el === 'string' ? document.getElementById(el) : el;
  if (!dialog || dialog.open) return false;
  try {
    openDialog(dialog);
    return true;
  } catch {
    return false;
  }
}

// Confirm/choice dialogs are serialized so concurrent callers cannot
// re-open an already-open <dialog> (InvalidStateError) or steal its result.
let dialogQueue = Promise.resolve();
function enqueueDialog(fn) {
  const run = dialogQueue.then(fn, fn);
  dialogQueue = run.then(() => {}, () => {});
  return run;
}

function confirmAction({ title = 'Confirm Action', message, confirmLabel = 'Confirm' }) {
  return enqueueDialog(() => new Promise((resolve) => {
    const dialog = document.getElementById('dialog-confirm');
    if (!dialog) { resolve(false); return; }
    document.getElementById('dialog-confirm-title').textContent = title;
    document.getElementById('dialog-confirm-message').textContent = message;
    document.getElementById('dialog-confirm-btn').textContent = confirmLabel;

    const onClose = () => {
      const result = dialog.returnValue === 'confirm';
      dialog.returnValue = '';
      dialog.removeEventListener('close', onClose);
      resolve(result);
    };
    dialog.addEventListener('close', onClose);
    if (!openDialog(dialog)) {
      dialog.removeEventListener('close', onClose);
      resolve(false);
    }
  }));
}

// choices: [{ value, label, className }] — resolves the chosen value or 'cancel'.
function choiceAction({ title, message, choices }) {
  return enqueueDialog(() => new Promise((resolve) => {
    const dialog = document.getElementById('dialog-choice');
    if (!dialog) { resolve('cancel'); return; }
    document.getElementById('dialog-choice-title').textContent = title;
    document.getElementById('dialog-choice-message').textContent = message;
    const footer = document.getElementById('dialog-choice-footer');
    footer.innerHTML = '';
    for (const choice of choices) {
      const btn = document.createElement('button');
      btn.value = choice.value;
      btn.className = choice.className || 'btn btn-subtle';
      btn.textContent = choice.label;
      footer.appendChild(btn);
    }
    const onClose = () => {
      const result = dialog.returnValue || 'cancel';
      dialog.returnValue = '';
      dialog.removeEventListener('close', onClose);
      resolve(result);
    };
    dialog.addEventListener('close', onClose);
    if (!openDialog(dialog)) {
      dialog.removeEventListener('close', onClose);
      resolve('cancel');
    }
  }));
}

function activeProfileName() {
  return appState.profiles.find((p) => p.id === appState.activeProfileId)?.name || 'this profile';
}

// Confirm before any action that would discard unsaved working-tree edits.
async function guardDirty(actionLabel) {
  if (!appState.dirty) return true;
  return confirmAction({
    title: 'Unsaved Changes',
    message: `You have unsaved changes to "${activeProfileName()}". ${actionLabel} will discard them. Continue?`,
    confirmLabel: 'Discard Changes',
  });
}

/* ------------------------------------------------------------------ */
/* Theme Toggle (3-state backing with 2-state UI button per guidance) */
/* ------------------------------------------------------------------ */

function setupThemeToggle() {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const btn = document.getElementById('btn-theme-toggle');
  if (!meta || !btn) return;

  const getSystemScheme = () => (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const getRenderedScheme = () => (meta.content === 'dark' || meta.content === 'light' ? meta.content : getSystemScheme());

  btn.addEventListener('click', () => {
    const target = getRenderedScheme() === 'dark' ? 'light' : 'dark';
    const sys = getSystemScheme();
    if (target === sys) {
      try { localStorage.removeItem('markbridge-color-scheme'); } catch {}
      meta.content = 'light dark';
    } else {
      try { localStorage.setItem('markbridge-color-scheme', target); } catch {}
      meta.content = target;
    }
    if (appState.view === 'mockup' || appState.view === 'builder') {
      renderCurrentView();
    }
  });

  window.addEventListener('storage', (e) => {
    if (e.key === 'markbridge-color-scheme') {
      meta.content = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'light dark';
    }
  });
}

/* ------------------------------------------------------------------ */
/* Data Loading & History Stack                                       */
/* ------------------------------------------------------------------ */

// Reloads server state. The working tree + undo history are preserved when
// the active profile is unchanged and has unsaved edits (callers that changed
// the active profile on the server pass resetWorking after guardDirty()).
async function loadAllData({ resetWorking = false } = {}) {
  const prevActiveId = appState.activeProfileId;
  const [health, profRes, evtRes, bmRes] = await Promise.all([
    api.health(),
    api.listProfiles(),
    api.listEvents(16),
    api.listBookmarks({ dedupe: appState.dedupe }),
  ]);

  appState.healthOk = true;
  appState.categories = health.categories || [];
  appState.profiles = profRes.profiles || [];
  appState.events = evtRes.events || [];
  appState.bookmarks = bmRes.bookmarks || [];

  // Load full trees for all profiles so builder checkmark picker & mockup are instant
  const fullProfiles = await Promise.all(appState.profiles.map((p) => api.getProfile(p.id)));
  appState.profileTrees.clear();
  for (const res of fullProfiles) {
    const fp = res?.profile || res;
    if (fp?.id) appState.profileTrees.set(fp.id, fp.tree);
  }

  // Selections may reference deleted/changed bookmarks after any reload.
  clearBuilderChecked();
  clearBrowserSelected();

  // Pick default active profile (first custom profile, else first browser profile)
  if (!appState.activeProfileId || !appState.profiles.some((p) => p.id === appState.activeProfileId)) {
    const custom = appState.profiles.find((p) => p.type === 'custom');
    appState.activeProfileId = (custom || appState.profiles[0])?.id || null;
    resetWorking = true;
  }

  // Preserve even when clean so undo history (and the saved baseline)
  // survives reloads; a stale base version surfaces as a save conflict.
  const preserve = !resetWorking
    && appState.activeProfileId === prevActiveId
    && appState.workingTree;
  if (!preserve && appState.activeProfileId) {
    resetWorkingTree(appState.activeProfileId);
  } else if (!appState.activeProfileId) {
    appState.workingTree = null;
    appState.dirty = false;
    appState.history = [];
    appState.historyIndex = -1;
    appState.savedIndex = -1;
    appState.activeVersion = null;
  }
  // When preserving, activeVersion stays at the version the edits are based
  // on, so a concurrent server change surfaces as a save conflict.
}

function resetWorkingTree(profileId) {
  const tree = appState.profileTrees.get(profileId);
  appState.activeProfileId = profileId;
  appState.activeVersion = appState.profiles.find((p) => p.id === profileId)?.version ?? null;
  appState.workingTree = cloneTree(tree || {});
  appState.history = [cloneTree(appState.workingTree)];
  appState.historyIndex = 0;
  appState.savedIndex = 0;
  appState.dirty = false;
  resetBuilderDestination();
}

// Switch the edited profile, guarding unsaved edits. Returns false if cancelled.
async function switchActiveProfile(profileId) {
  if (profileId === appState.activeProfileId) return true;
  if (!(await guardDirty('Switching profiles'))) return false;
  resetWorkingTree(profileId);
  renderCurrentView();
  return true;
}

function mutateWorkingTree(mutator, toastMsg = null) {
  if (!appState.workingTree) return false;
  const draft = cloneTree(appState.workingTree);
  const changed = mutator(draft);
  if (changed === false) {
    if (toastMsg) showToast(toastMsg, 'info', 3200);
    return false;
  }

  appState.workingTree = draft;
  appState.history = appState.history.slice(0, appState.historyIndex + 1);
  if (appState.savedIndex > appState.historyIndex) appState.savedIndex = -1; // redo branch truncated
  appState.history.push(cloneTree(draft));
  if (appState.history.length > 40) {
    appState.history.shift();
    appState.historyShifts++;
    if (appState.savedIndex > 0) appState.savedIndex--;
    else if (appState.savedIndex === 0) appState.savedIndex = -1;
  }
  appState.historyIndex = appState.history.length - 1;
  appState.dirty = appState.historyIndex !== appState.savedIndex;

  renderCurrentView();
  if (toastMsg) showToast(toastMsg, 'info', 2200);
  return true;
}

function undoWorkingTree() {
  if (appState.historyIndex <= 0) return;
  appState.historyIndex--;
  appState.workingTree = cloneTree(appState.history[appState.historyIndex]);
  appState.dirty = appState.historyIndex !== appState.savedIndex;
  renderCurrentView();
  showToast(appState.dirty ? 'Undid last change' : 'Undid — back to saved state', 'info', 1800);
}

function redoWorkingTree() {
  if (appState.historyIndex >= appState.history.length - 1) return;
  appState.historyIndex++;
  appState.workingTree = cloneTree(appState.history[appState.historyIndex]);
  appState.dirty = appState.historyIndex !== appState.savedIndex;
  renderCurrentView();
  showToast(appState.dirty ? 'Redid change' : 'Redid — back to saved state', 'info', 1800);
}

// Returns true when the working tree is fully saved (not dirty afterwards).
async function saveWorkingTree(forceVersion = undefined) {
  if (appState.saving) return false;
  if (!appState.activeProfileId || !appState.workingTree) return false;
  const profileId = appState.activeProfileId;
  const treeAtSave = cloneTree(appState.workingTree); // edits during save stay dirty
  const indexAtSave = appState.historyIndex;
  const shiftsAtSave = appState.historyShifts;
  const expectedVersion = forceVersion !== undefined ? forceVersion : appState.activeVersion;
  appState.saving = true;
  renderCurrentView();
  try {
    const res = await api.saveTree(profileId, treeAtSave, {
      snapshotLabel: 'Saved from Builder',
      expectedVersion,
    });
    const savedProfile = res.profile || res;
    if (savedProfile?.tree) appState.profileTrees.set(profileId, cloneTree(savedProfile.tree));
    if (appState.activeProfileId === profileId) {
      appState.activeVersion = savedProfile?.version ?? res.version ?? appState.activeVersion;
      appState.savedIndex = indexAtSave - (appState.historyShifts - shiftsAtSave);
      if (appState.savedIndex < 0) appState.savedIndex = -1;
      appState.dirty = appState.historyIndex !== appState.savedIndex;
    }
    await loadAllData();
    renderCurrentView();
    showToast(
      appState.dirty
        ? `Saved "${savedProfile?.name || 'profile'}" — newer edits are still unsaved.`
        : `Saved "${savedProfile?.name || 'profile'}" (v${savedProfile?.version ?? '?'}). Ready to sync to browser!`,
      'success',
    );
    return !appState.dirty;
  } catch (err) {
    if (err.code === 'VERSION_CONFLICT' || err.status === 409) {
      const currentVersion = err.currentVersion ?? err.data?.currentVersion;
      const choice = await choiceAction({
        title: 'Save Conflict',
        message: `"${activeProfileName()}" changed on the server (now v${currentVersion ?? '?'}; your edits are based on v${expectedVersion ?? '?'}). Reload the server version and discard your edits, or overwrite the server with your edits?`,
        choices: [
          { value: 'cancel', label: 'Cancel' },
          { value: 'reload', label: 'Reload Server Version', className: 'btn' },
          { value: 'overwrite', label: 'Overwrite Server', className: 'btn btn-danger' },
        ],
      });
      if (choice === 'reload') {
        await loadAllData({ resetWorking: true });
        renderCurrentView();
        showToast('Reloaded the server version; local edits discarded.', 'info');
        return false;
      }
      if (choice === 'overwrite' && typeof currentVersion === 'number') {
        appState.saving = false;
        return saveWorkingTree(currentVersion);
      }
      return false;
    }
    showToast(`Failed to save: ${err.message}`, 'error');
    return false;
  } finally {
    if (appState.saving) {
      appState.saving = false;
      renderCurrentView();
    }
  }
}

// Gate for Export/Snapshot, which act on the saved server tree: when the
// active profile has unsaved edits, offer Save first / use saved / Cancel.
async function gateSavedState(profileId, actionLabel) {
  if (profileId !== appState.activeProfileId || !appState.dirty) return true;
  const choice = await choiceAction({
    title: 'Unsaved Changes',
    message: `You have unsaved changes to "${activeProfileName()}". ${actionLabel} uses the saved version on the server, not what's on screen.`,
    choices: [
      { value: 'cancel', label: 'Cancel' },
      { value: 'saved', label: `${actionLabel} Saved Version`, className: 'btn' },
      { value: 'save', label: 'Save First', className: 'btn btn-primary' },
    ],
  });
  if (choice === 'save') return saveWorkingTree();
  return choice === 'saved';
}

async function downloadExportGated(profileId, format) {
  if (!(await gateSavedState(profileId, 'Export'))) return;
  try {
    await api.downloadExport(profileId, format);
    showToast('Export downloaded.', 'success', 2200);
  } catch (err) {
    showToast(`Export failed: ${err.message}`, 'error');
  }
}

/* ------------------------------------------------------------------ */
/* Navigation                                                         */
/* ------------------------------------------------------------------ */

function switchView(view) {
  closeMockupDropdown();
  appState.view = view;
  document.querySelectorAll('.nav-tab').forEach((tab) => {
    const active = tab.dataset.view === view;
    tab.classList.toggle('is-active', active);
    if (active) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  });
  document.querySelectorAll('.view-section').forEach((sec) => {
    const active = sec.id === `view-${view}`;
    sec.hidden = !active;
    sec.classList.toggle('is-active', active);
  });
  renderCurrentView();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

function getActiveProfile() {
  return appState.profiles.find((p) => p.id === appState.activeProfileId) || null;
}

function renderCurrentView() {
  if (appState.view === 'profiles') {
    renderProfilesView(document.getElementById('view-profiles'));
  } else if (appState.view === 'builder') {
    renderProfileBuilder(document.getElementById('view-builder'), {
      profiles: appState.profiles,
      activeProfile: getActiveProfile(),
      activeTree: appState.workingTree,
      dirty: appState.dirty,
      canUndo: appState.historyIndex > 0,
      canRedo: appState.historyIndex < appState.history.length - 1,
      sourceTrees: appState.profileTrees,
      onSwitchTarget: (id) => switchActiveProfile(id),
      onNewCustomProfile: () => openProfileDialog(null, 'custom'),
      onMutateTarget: mutateWorkingTree,
      onAddFolder: (root, parentId) => openItemDialog({ mode: 'add-folder', root, parentId }),
      onAddBookmark: (root, parentId) => openItemDialog({ mode: 'add-bookmark', root, parentId }),
      onEditNode: (node) => openItemDialog({ mode: node.type === 'folder' ? 'edit-folder' : 'edit-bookmark', node }),
      onDeleteNode: async (node) => {
        const msg = node.type === 'folder'
          ? `Remove folder "${node.title}" and all bookmarks inside it from this working profile?`
          : `Remove bookmark "${node.title}" from this working profile?`;
        if (await confirmAction({ title: `Remove ${node.type}`, message: msg, confirmLabel: 'Remove' })) {
          mutateWorkingTree((draft) => Boolean(removeNode(draft, node.id)), `Removed "${node.title}"`);
        }
      },
      onSave: saveWorkingTree,
      onUndo: undoWorkingTree,
      onRedo: redoWorkingTree,
      onExport: (id) => openExportMenu(id),
      onOpenSnapshots: (id) => openSnapshotsDialog(id),
      onOpenSyncBind: (prof) => openPushCustomToBrowserDialog(prof),
      saving: appState.saving,
    });
  } else if (appState.view === 'mockup') {
    const container = document.getElementById('view-mockup');
    container.innerHTML = `
      <div class="page-header">
        <div>
          <h1 id="mockup-heading">Browser Mockup</h1>
          <p class="page-subtitle">Visualize how your bookmarks bar and sidebar will look in Chrome, Firefox, Edge, or Arc. Drag items directly on the bar, inside folder dropdowns, or in the sidebar.</p>
        </div>
        <div class="header-actions">
          <button type="button" class="btn" id="btn-mockup-to-builder">${ICONS.edit}<span>Open in Builder</span></button>
          <button type="button" class="btn" id="btn-mockup-export-html">${ICONS.download}<span>Netscape HTML</span></button>
          <button type="button" class="btn btn-primary" id="btn-mockup-export-chr">${ICONS.download}<span>Chromium Bookmarks File</span></button>
        </div>
      </div>
      <div id="mockup-stage"></div>
    `;
    container.querySelector('#btn-mockup-to-builder')?.addEventListener('click', () => switchView('builder'));
    container.querySelector('#btn-mockup-export-html')?.addEventListener('click', () => {
      if (appState.activeProfileId) downloadExportGated(appState.activeProfileId, 'netscape');
    });
    container.querySelector('#btn-mockup-export-chr')?.addEventListener('click', () => {
      if (appState.activeProfileId) downloadExportGated(appState.activeProfileId, 'chromium');
    });

    renderBrowserMockup(container.querySelector('#mockup-stage'), {
      profile: getActiveProfile(),
      tree: appState.workingTree,
      profiles: appState.profiles,
      onSelectProfile: (id) => switchActiveProfile(id),
      onMutate: mutateWorkingTree,
      onAddFolder: (root, parentId) => openItemDialog({ mode: 'add-folder', root, parentId }),
      onAddBookmark: (root, parentId) => openItemDialog({ mode: 'add-bookmark', root, parentId }),
      onEditNode: (node) => openItemDialog({ mode: node.type === 'folder' ? 'edit-folder' : 'edit-bookmark', node }),
      onSave: saveWorkingTree,
      onExport: () => appState.activeProfileId && openExportMenu(appState.activeProfileId),
      onUndo: undoWorkingTree,
      onRedo: redoWorkingTree,
      canUndo: appState.historyIndex > 0,
      canRedo: appState.historyIndex < appState.history.length - 1,
      dirty: appState.dirty,
      saving: appState.saving,
    });
  } else if (appState.view === 'browser') {
    renderBookmarkBrowser(document.getElementById('view-browser'), {
      bookmarks: appState.bookmarks,
      categories: appState.categories,
      profiles: appState.profiles,
      profileTrees: appState.profileTrees,
      announce,
      onToggleDedupe: async (val) => {
        appState.dedupe = val;
        try {
          const bmRes = await api.listBookmarks({ dedupe: appState.dedupe });
          appState.bookmarks = bmRes.bookmarks || [];
        } catch (err) {
          showToast(`Failed to reload bookmarks: ${err.message}`, 'error');
        }
        renderCurrentView();
      },
      onEditBookmark: (bm) => openItemDialog({ mode: 'edit-global-bookmark', bookmark: bm }),
      onDeleteBookmark: async (bm) => {
        const sourceCount = bm.sources?.length || 1;
        const dedupeNote = sourceCount > 1
          ? ` This deletes only the copy in "${bm.profileName}"; the other ${sourceCount - 1} cop${sourceCount - 1 === 1 ? 'y' : 'ies'} in other profiles will remain.`
          : '';
        const dirtyNote = bm.profileId === appState.activeProfileId && appState.dirty
          ? ` Your unsaved changes to "${activeProfileName()}" will also be discarded.`
          : '';
        const ok = await confirmAction({
          title: 'Remove Bookmark',
          message: `Delete "${bm.title}" from "${bm.profileName}"?${dedupeNote}${dirtyNote}`,
          confirmLabel: 'Delete',
        });
        if (!ok) return;
        try {
          await api.deleteBookmark(bm.profileId, bm.id);
          await loadAllData({ resetWorking: bm.profileId === appState.activeProfileId });
          renderCurrentView();
          showToast(`Removed "${bm.title}" from ${bm.profileName} only.`, 'success');
        } catch (err) {
          showToast(`Failed: ${err.message}`, 'error');
        }
      },
      onBulkAddToProfile: async (targetId, root, folderId, items) => {
        if (targetId === appState.activeProfileId && !(await guardDirty('Adding bookmarks to it from here'))) {
          return false;
        }
        try {
          const res = await api.bulkAdd(targetId, { root, folderId, items });
          const added = typeof res.added === 'number' ? res.added : items.length;
          const skipped = Math.max(0, items.length - added);
          await loadAllData({ resetWorking: targetId === appState.activeProfileId });
          renderCurrentView();
          showToast(
            `Added ${added} new bookmark${added === 1 ? '' : 's'} to "${res.profile.name}"${skipped ? ` (${skipped} duplicate${skipped === 1 ? '' : 's'} skipped)` : ''}.`,
            'success',
          );
          return true;
        } catch (err) {
          showToast(`Failed: ${err.message}`, 'error');
          return false;
        }
      },
    });
  }
}

/* ------------------------------------------------------------------ */
/* View 1: Profiles & Sync Overview                                   */
/* ------------------------------------------------------------------ */

function renderProfilesView(container) {
  const browsers = appState.profiles.filter((p) => p.type === 'browser');
  const customs = appState.profiles.filter((p) => p.type === 'custom');
  // Unique URLs across every profile tree (all roots), independent of the
  // All Bookmarks dedupe toggle / displayed list.
  const uniqueUrls = new Set();
  for (const tree of appState.profileTrees.values()) {
    for (const url of collectUrls(tree)) uniqueUrls.add(url);
  }
  const totalUnique = uniqueUrls.size;
  const boundCustomCount = browsers.filter((b) => b.syncTargetProfileId).length;

  const renderCard = (p) => {
    const isBrowser = p.type === 'browser';
    const isBoundCustom = Boolean(p.syncTargetProfileId);
    return `
      <article class="profile-card">
        <div class="profile-card-head">
          <div class="profile-identity">
            <span class="browser-badge" data-browser="${escapeHtml(p.browserKind)}" aria-hidden="true">${escapeHtml(browserMonogram(p.browserKind))}</span>
            <div class="profile-title-wrap">
              <div class="profile-title">${escapeHtml(p.name)}</div>
              <div class="profile-meta">
                <span>${isBrowser ? browserDisplayName(p.browserKind) : 'Custom Profile'}</span>
                <span>·</span>
                <span>v${p.version}</span>
                <span>·</span>
                <span>${p.lastSyncedAt ? `Synced ${formatRelativeTime(p.lastSyncedAt)}` : 'Not synced yet'}</span>
              </div>
            </div>
          </div>
          <div style="display:flex;gap:2px;">
            <button type="button" class="btn btn-icon sm btn-ghost" data-p-edit="${escapeHtml(p.id)}" title="Edit profile settings" aria-label="Edit profile ${escapeHtml(p.name)}">${ICONS.edit}</button>
            <button type="button" class="btn btn-icon sm btn-ghost" data-p-delete="${escapeHtml(p.id)}" title="Delete profile" aria-label="Delete profile ${escapeHtml(p.name)}">${ICONS.trash}</button>
          </div>
        </div>

        ${p.description ? `<p class="profile-desc">${escapeHtml(p.description)}</p>` : ''}

        <div class="profile-stats-row">
          <span class="chip">${p.bookmarkCount} bookmarks</span>
          <span class="chip">${p.folderCount} folders</span>
          ${p.originalSnapshotId ? `<span class="chip chip-ok">Original backed up</span>` : (isBrowser ? `<span class="chip chip-warn">No original yet</span>` : '')}
          ${p.snapshotCount ? `<span class="chip">${p.snapshotCount} snapshot${p.snapshotCount === 1 ? '' : 's'}</span>` : ''}
        </div>

        ${isBrowser ? `
          <div class="sync-binding-bar ${isBoundCustom ? 'is-custom' : ''}">
            <span class="binding-label">
              ${ICONS.link}
              <span>Sync pulls:</span>
              <strong>${escapeHtml(isBoundCustom ? p.syncTargetProfileName : 'Own Backup (Original)')}</strong>
            </span>
            <button type="button" class="btn btn-xs ${isBoundCustom ? '' : 'btn-subtle'}" data-p-bind="${escapeHtml(p.id)}">Change</button>
          </div>
        ` : ''}

        <div class="profile-card-actions">
          <button type="button" class="btn btn-sm btn-primary" data-p-open-builder="${escapeHtml(p.id)}">${ICONS.edit}<span>${isBrowser ? 'Inspect / Edit' : 'Open Builder'}</span></button>
          <button type="button" class="btn btn-sm" data-p-open-mockup="${escapeHtml(p.id)}">Preview Bar</button>
          <button type="button" class="btn btn-sm" data-p-snaps="${escapeHtml(p.id)}">${ICONS.history}<span>Restore</span></button>
          <button type="button" class="btn btn-sm" data-p-import="${escapeHtml(p.id)}" title="Import native bookmark file">${ICONS.upload}<span>Import</span></button>
          <button type="button" class="btn btn-sm" data-p-export="${escapeHtml(p.id)}" title="Download native bookmark file">${ICONS.download}<span>Export</span></button>
        </div>
      </article>
    `;
  };

  const eventLabel = (action) => {
    const map = {
      push: ['PUSH', 'chip-ok'],
      pull: ['PULL', 'chip-info'],
      restore: ['RESTORE', 'chip-warn'],
      save: ['SAVE', 'chip-accent'],
      bind: ['BIND', 'chip-info'],
      import: ['IMPORT', 'chip-ok'],
      export: ['EXPORT', ''],
      snapshot: ['SNAP', ''],
      add: ['ADD', 'chip-accent'],
    };
    return map[action] || [action.toUpperCase(), ''];
  };

  container.innerHTML = `
    <div class="page-header">
      <div>
        <h1 id="profiles-heading">Profiles &amp; Sync</h1>
        <p class="page-subtitle">Each browser keeps its own backed-up profile so originals can always be restored. Build custom profiles and push them directly into any browser's bookmarks bar.</p>
      </div>
      <div class="header-actions">
        <button type="button" class="btn" id="btn-new-browser-profile">${ICONS.plus}<span>Add Browser Profile</span></button>
        <button type="button" class="btn btn-primary" id="btn-new-custom-profile">${ICONS.plus}<span>New Custom Profile</span></button>
      </div>
    </div>

    <div class="stats-strip">
      <div class="stat-tile">
        <div class="stat-label">Browser Profiles</div>
        <div class="stat-value">${browsers.length}</div>
        <div class="stat-note">${browsers.filter((b) => b.originalSnapshotId).length} with original backup</div>
      </div>
      <div class="stat-tile">
        <div class="stat-label">Custom Profiles</div>
        <div class="stat-value">${customs.length}</div>
        <div class="stat-note">${boundCustomCount} actively bound to browsers</div>
      </div>
      <div class="stat-tile">
        <div class="stat-label">Unique Bookmarks</div>
        <div class="stat-value">${totalUnique}</div>
        <div class="stat-note">Across ${appState.categories.length} auto-tagged topics</div>
      </div>
      <div class="stat-tile">
        <div class="stat-label">Server Connection</div>
        <div class="stat-value" style="color:${appState.healthOk ? 'var(--ok)' : 'var(--danger)'};">${appState.healthOk ? 'Connected' : 'Unreachable'}</div>
        <div class="stat-note">${appState.healthOk
          ? `API reachable · access token ${hasToken() ? 'stored in this browser' : 'not stored'}`
          : 'Could not reach the MarkBridge API'}</div>
      </div>
    </div>

    <div class="section-bar">
      <h2>Browser Profiles <span class="count-pill">${browsers.length}</span></h2>
      <span class="text-muted" style="font-size:12.5px;">Dedicated per-browser sync &amp; restore targets</span>
    </div>
    <div class="profiles-grid">
      ${browsers.map(renderCard).join('') || `<div class="empty-state"><strong>No browser profiles</strong>Add a browser profile or connect the MarkBridge extension to create one.</div>`}
    </div>

    <div class="section-bar">
      <h2>Custom Profiles <span class="count-pill">${customs.length}</span></h2>
      <span class="text-muted" style="font-size:12.5px;">Curated cross-browser bookmark bars &amp; folders</span>
    </div>
    <div class="profiles-grid">
      ${customs.map(renderCard).join('') || `<div class="empty-state"><strong>No custom profiles</strong>Create one to merge bookmarks from multiple browsers with checkmarks.</div>`}
    </div>

    <div class="activity-card">
      <div class="activity-head">
        <h2>Recent Sync Activity</h2>
        <button type="button" class="btn btn-xs btn-ghost" id="btn-refresh-events">${ICONS.sync}<span>Refresh</span></button>
      </div>
      <ul class="activity-list">
        ${appState.events.slice(0, 8).map((ev) => {
          const [lbl, cls] = eventLabel(ev.action);
          return `
            <li>
              <div class="activity-main">
                <span class="chip ${cls}" style="font-size:10px;padding:1px 6px;">${lbl}</span>
                <span class="activity-text">${escapeHtml(ev.summary)}</span>
              </div>
              <span class="activity-time">${escapeHtml(ev.source)} · ${formatRelativeTime(ev.createdAt)}</span>
            </li>
          `;
        }).join('') || `<li><span class="text-muted">No sync activity recorded yet.</span></li>`}
      </ul>
    </div>
  `;

  container.querySelector('#btn-new-browser-profile')?.addEventListener('click', () => openProfileDialog(null, 'browser'));
  container.querySelector('#btn-new-custom-profile')?.addEventListener('click', () => openProfileDialog(null, 'custom'));
  container.querySelector('#btn-refresh-events')?.addEventListener('click', async () => {
    try {
      await loadAllData();
      renderCurrentView();
      showToast('Refreshed sync status', 'info', 1800);
    } catch (err) {
      showToast(`Refresh failed: ${err.message}`, 'error');
    }
  });

  container.querySelectorAll('[data-p-open-builder]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (await switchActiveProfile(btn.dataset.pOpenBuilder)) switchView('builder');
    });
  });
  container.querySelectorAll('[data-p-open-mockup]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (await switchActiveProfile(btn.dataset.pOpenMockup)) switchView('mockup');
    });
  });
  container.querySelectorAll('[data-p-snaps]').forEach((btn) => {
    btn.addEventListener('click', () => openSnapshotsDialog(btn.dataset.pSnaps));
  });
  container.querySelectorAll('[data-p-bind]').forEach((btn) => {
    btn.addEventListener('click', () => openBindDialog(btn.dataset.pBind));
  });
  container.querySelectorAll('[data-p-import]').forEach((btn) => {
    btn.addEventListener('click', () => openImportDialog(btn.dataset.pImport));
  });
  container.querySelectorAll('[data-p-export]').forEach((btn) => {
    btn.addEventListener('click', () => openExportMenu(btn.dataset.pExport));
  });
  container.querySelectorAll('[data-p-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = appState.profiles.find((x) => x.id === btn.dataset.pEdit);
      if (p) openProfileDialog(p);
    });
  });
  container.querySelectorAll('[data-p-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = appState.profiles.find((x) => x.id === btn.dataset.pDelete);
      if (!p) return;
      const dirtyNote = p.id === appState.activeProfileId && appState.dirty
        ? ' Your unsaved changes to it will also be discarded.'
        : '';
      const ok = await confirmAction({
        title: 'Delete Profile',
        message: `Delete "${p.name}" and all of its saved snapshots? This cannot be undone.${dirtyNote}`,
        confirmLabel: 'Delete Profile',
      });
      if (!ok) return;
      try {
        try {
          await api.deleteProfile(p.id);
        } catch (err) {
          if (err.code !== 'HAS_ORIGINAL' && err.status !== 409) throw err;
          const forceOk = await confirmAction({
            title: 'Original Backup Will Be Deleted',
            message: `"${p.name}" has an original backup snapshot. Deleting this profile will permanently delete that original backup too, so the pre-sync bookmarks cannot be restored from MarkBridge. Delete anyway?`,
            confirmLabel: 'Delete Including Original',
          });
          if (!forceOk) return;
          await api.deleteProfile(p.id, true);
        }
        await loadAllData({ resetWorking: p.id === appState.activeProfileId });
        renderCurrentView();
        showToast(`Deleted "${p.name}".`, 'success');
      } catch (err) {
        showToast(`Failed: ${err.message}`, 'error');
      }
    });
  });
}

/* ------------------------------------------------------------------ */
/* Modals                                                             */
/* ------------------------------------------------------------------ */

function openProfileDialog(profile = null, defaultType = 'custom') {
  const dialog = document.getElementById('dialog-profile');
  const title = document.getElementById('dialog-profile-title');
  const submitBtn = document.getElementById('profile-submit-btn');

  document.getElementById('profile-id-input').value = profile?.id || '';
  document.getElementById('profile-name-input').value = profile?.name || '';
  document.getElementById('profile-type-select').value = profile?.type || defaultType;
  document.getElementById('profile-type-select').disabled = Boolean(profile);
  document.getElementById('profile-browser-select').value = profile?.browserKind || (defaultType === 'browser' ? 'chrome' : 'custom');
  document.getElementById('profile-desc-input').value = profile?.description || '';
  document.getElementById('profile-path-input').value = profile?.sourcePath || '';

  title.textContent = profile ? `Edit "${profile.name}"` : (defaultType === 'browser' ? 'Add Browser Profile' : 'Create Custom Profile');
  submitBtn.textContent = profile ? 'Save Changes' : 'Create Profile';
  document.getElementById('profile-source-path-wrap').style.display = (profile?.type || defaultType) === 'browser' ? 'flex' : 'none';
  openDialog(dialog);
}

async function openSnapshotsDialog(profileId) {
  const p = appState.profiles.find((x) => x.id === profileId);
  if (!p) return;
  const dialog = document.getElementById('dialog-snapshots');
  const body = document.getElementById('snapshots-body');
  document.getElementById('dialog-snapshots-title').textContent = `Snapshots & Restore — ${p.name}`;
  body.innerHTML = `<p class="text-muted">Loading snapshots…</p>`;
  openDialog(dialog);

  try {
    const { snapshots } = await api.listSnapshots(profileId);
    body.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
        <p class="modal-lead" style="margin:0;">Restoring a snapshot resets <strong>${escapeHtml(p.name)}</strong>'s bookmarks and sets its sync target back to itself so the browser loads the restored bar on the next sync.</p>
        <button type="button" class="btn btn-sm btn-primary" id="btn-create-snap-now">${ICONS.plus}<span>Take Snapshot</span></button>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;">
        ${snapshots.map((s) => `
          <div class="snapshot-row ${s.isOriginal ? 'is-original' : ''}">
            <div class="snapshot-info">
              <strong>
                ${escapeHtml(s.label)}
                ${s.isOriginal ? `<span class="chip chip-ok" style="font-size:10px;">Original</span>` : ''}
              </strong>
              <span>${s.bookmarkCount} bookmarks · ${s.folderCount} folders · ${new Date(s.createdAt).toLocaleString()}</span>
            </div>
            <button type="button" class="btn btn-sm" data-restore-snap="${escapeHtml(s.id)}">${ICONS.history}<span>Restore</span></button>
          </div>
        `).join('') || `<p class="text-muted">No snapshots saved yet.</p>`}
      </div>
    `;

    body.querySelector('#btn-create-snap-now')?.addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      try {
        if (!(await gateSavedState(profileId, 'Snapshot'))) return;
        await api.createSnapshot(profileId, `Manual Backup (${new Date().toLocaleTimeString()})`);
        showToast('Snapshot saved.', 'success', 2200);
        await openSnapshotsDialog(profileId);
      } catch (err) {
        showToast(`Snapshot failed: ${err.message}`, 'error');
      } finally {
        if (e.currentTarget.isConnected) e.currentTarget.disabled = false;
      }
    });

    body.querySelectorAll('[data-restore-snap]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const snapId = btn.dataset.restoreSnap;
        const snap = snapshots.find((s) => s.id === snapId);
        dialog.close();
        const dirtyNote = profileId === appState.activeProfileId && appState.dirty
          ? ' Your unsaved changes will be discarded.'
          : '';
        const ok = await confirmAction({
          title: 'Restore Snapshot',
          message: `Restore "${p.name}" to "${snap?.label}" (${snap?.bookmarkCount} bookmarks)? A safety snapshot of the current saved state will be saved automatically.${dirtyNote}`,
          confirmLabel: 'Restore Bookmarks',
        });
        if (!ok) return;
        try {
          await api.restoreSnapshot(profileId, snapId);
          await loadAllData({ resetWorking: profileId === appState.activeProfileId });
          renderCurrentView();
          showToast(`Restored "${p.name}" to "${snap?.label}". Pull in your browser to apply!`, 'success');
        } catch (err) {
          showToast(`Restore failed: ${err.message}`, 'error');
        }
      });
    });
  } catch (err) {
    body.innerHTML = `<p style="color:var(--danger);">Failed to load snapshots: ${escapeHtml(err.message)}</p>`;
  }
}

function openImportDialog(profileId) {
  const p = appState.profiles.find((x) => x.id === profileId);
  if (!p) return;
  document.getElementById('dialog-import-title').textContent = `Import Bookmarks into "${p.name}"`;
  document.getElementById('import-profile-id').value = profileId;
  document.getElementById('import-file-input').value = '';
  document.getElementById('import-format-select').value = 'auto';
  openDialog('dialog-import');
}

async function openExportMenu(profileId) {
  const p = appState.profiles.find((x) => x.id === profileId);
  if (!p) return;
  if (!(await gateSavedState(profileId, 'Export'))) return;
  const dialog = document.getElementById('dialog-snapshots');
  document.getElementById('dialog-snapshots-title').textContent = `Export Native Bookmark File — ${p.name}`;
  const body = document.getElementById('snapshots-body');
  const formats = [
    ['chromium', 'Chromium <code>Bookmarks</code> JSON', 'Direct drop-in replacement for Chrome, Edge, Brave, Arc, and Vivaldi (with valid MD5 checksum).', true],
    ['netscape', 'Netscape Bookmark HTML', 'Universal format supported by Safari, Firefox, Chrome, Edge, and every major browser.', false],
    ['firefox', 'Firefox JSON Backup', 'Restore directly via Firefox Bookmark Manager → Import and Backup → Restore → Choose File.', false],
    ['json', 'MarkBridge Portable JSON', 'Preserves custom categories, tags, and metadata for re-importing into any MarkBridge instance.', false],
  ];
  body.innerHTML = `
    <p class="modal-lead">Download a ready-to-replace bookmark file for your browser, or use the <code>cli/sync-file.mjs</code> helper to atomically back up and swap the file on disk.</p>
    <div style="display:grid;gap:10px;">
      ${formats.map(([format, title, desc, primary]) => `
      <div class="snapshot-row">
        <div class="snapshot-info">
          <strong>${title}</strong>
          <span>${desc}</span>
        </div>
        <button type="button" class="btn btn-sm ${primary ? 'btn-primary' : ''}" data-export-format="${format}">${ICONS.download}<span>Download</span></button>
      </div>`).join('')}
    </div>
  `;
  body.querySelectorAll('[data-export-format]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api.downloadExport(profileId, btn.dataset.exportFormat);
        showToast('Export downloaded.', 'success', 2200);
      } catch (err) {
        showToast(`Export failed: ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });
  openDialog(dialog);
}

function openBindDialog(browserProfileId) {
  const bp = appState.profiles.find((p) => p.id === browserProfileId);
  if (!bp) return;
  const dialog = document.getElementById('dialog-bind');
  const body = document.getElementById('bind-body');
  document.getElementById('dialog-bind-title').textContent = `Sync Source for ${bp.name}`;

  const customs = appState.profiles.filter((p) => p.type === 'custom');
  const others = appState.profiles.filter((p) => p.type === 'browser' && p.id !== bp.id);

  body.innerHTML = `
    <input type="hidden" id="bind-browser-id" value="${escapeHtml(bp.id)}">
    <p class="modal-lead">When <strong>${escapeHtml(bp.name)}</strong> pulls from MarkBridge (via the browser add-on or native file CLI), which profile should replace its bookmarks bar?</p>
    <div class="field">
      <label for="bind-target-select">Target profile to load into ${escapeHtml(bp.name)}</label>
      <select id="bind-target-select">
        <option value="" ${!bp.syncTargetProfileId ? 'selected' : ''}>Its own backup profile (${escapeHtml(bp.name)} — restore original)</option>
        ${customs.length ? `<optgroup label="Custom Profiles">${customs.map((c) => `<option value="${escapeHtml(c.id)}" ${bp.syncTargetProfileId === c.id ? 'selected' : ''}>${escapeHtml(c.name)} (${c.bookmarkCount} bookmarks)</option>`).join('')}</optgroup>` : ''}
        ${others.length ? `<optgroup label="Mirror Another Browser">${others.map((o) => `<option value="${escapeHtml(o.id)}" ${bp.syncTargetProfileId === o.id ? 'selected' : ''}>${escapeHtml(o.name)} (${o.bookmarkCount} bookmarks)</option>`).join('')}</optgroup>` : ''}
      </select>
    </div>
  `;
  openDialog(dialog);
}

function openPushCustomToBrowserDialog(customProfile) {
  const browsers = appState.profiles.filter((p) => p.type === 'browser');
  if (!browsers.length) {
    showToast('Add a browser profile first to bind this custom profile.', 'info');
    return;
  }
  const dialog = document.getElementById('dialog-snapshots');
  document.getElementById('dialog-snapshots-title').textContent = `Sync "${customProfile.name}" to Browsers`;
  const body = document.getElementById('snapshots-body');
  body.innerHTML = `
    <p class="modal-lead">Choose which browsers should receive <strong>${escapeHtml(customProfile.name)}</strong> directly into their native bookmarks bar on the next sync pull:</p>
    <div style="display:flex;flex-direction:column;gap:8px;">
      ${browsers.map((b) => {
        const isBound = b.syncTargetProfileId === customProfile.id;
        return `
          <div class="snapshot-row">
            <div class="snapshot-info">
              <strong>${escapeHtml(b.name)} ${isBound ? `<span class="chip chip-ok" style="font-size:10px;">Active</span>` : ''}</strong>
              <span>Currently pulling: ${escapeHtml(b.syncTargetProfileName || 'Own Backup')}</span>
            </div>
            <button type="button" class="btn btn-sm ${isBound ? 'btn-subtle' : 'btn-primary'}" data-toggle-bind="${escapeHtml(b.id)}" data-bound="${isBound ? '1' : '0'}">
              ${isBound ? 'Restore Own Backup' : 'Sync Here'}
            </button>
          </div>
        `;
      }).join('')}
    </div>
  `;
  body.querySelectorAll('[data-toggle-bind]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const bid = btn.dataset.toggleBind;
      const isBound = btn.dataset.bound === '1';
      btn.disabled = true;
      try {
        await api.updateProfile(bid, { syncTargetProfileId: isBound ? null : customProfile.id });
        await loadAllData();
        renderCurrentView();
        const fresh = appState.profiles.find((x) => x.id === customProfile.id) || customProfile;
        openPushCustomToBrowserDialog(fresh);
      } catch (err) {
        showToast(`Failed to update sync binding: ${err.message}`, 'error');
        if (btn.isConnected) btn.disabled = false;
      }
    });
  });
  openDialog(dialog);
}

function openItemDialog({ mode, root = 'bar', parentId = null, node = null, bookmark = null }) {
  const dialog = document.getElementById('dialog-item');
  const titleEl = document.getElementById('dialog-item-title');
  const urlWrap = document.getElementById('item-url-wrap');
  const metaWrap = document.getElementById('item-meta-wrap');
  const catSelect = document.getElementById('item-category-select');

  const srcCategory = (bookmark || node)?.category;
  const categoryOptions = [...appState.categories];
  if (srcCategory && !categoryOptions.includes(srcCategory)) categoryOptions.push(srcCategory);
  catSelect.innerHTML = categoryOptions.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');

  const noteEl = document.getElementById('item-note');
  if (noteEl) {
    const sourceCount = bookmark?.sources?.length || 1;
    if (mode === 'edit-global-bookmark' && sourceCount > 1) {
      noteEl.textContent = `This edits only the copy in "${bookmark.profileName}". The other ${sourceCount - 1} cop${sourceCount - 1 === 1 ? 'y' : 'ies'} in other profiles will remain unchanged.`;
      noteEl.hidden = false;
    } else {
      noteEl.textContent = '';
      noteEl.hidden = true;
    }
  }

  document.getElementById('item-mode').value = mode;
  document.getElementById('item-target-root').value = root || 'bar';
  document.getElementById('item-target-folder').value = parentId || '';
  document.getElementById('item-id').value = node?.id || bookmark?.id || '';
  document.getElementById('item-profile-id').value = bookmark?.profileId || appState.activeProfileId || '';

  const isFolder = mode === 'add-folder' || mode === 'edit-folder';
  urlWrap.style.display = isFolder ? 'none' : 'flex';
  metaWrap.style.display = isFolder ? 'none' : 'grid';
  document.getElementById('item-url-input').required = !isFolder;

  if (mode === 'add-folder') {
    titleEl.textContent = parentId ? 'New Subfolder' : 'New Folder';
    document.getElementById('item-title-input').value = '';
  } else if (mode === 'edit-folder') {
    titleEl.textContent = 'Rename Folder';
    document.getElementById('item-title-input').value = node?.title || '';
  } else if (mode === 'add-bookmark') {
    titleEl.textContent = 'Add Bookmark';
    document.getElementById('item-title-input').value = '';
    document.getElementById('item-url-input').value = '';
    catSelect.value = categoryOptions.includes('General') ? 'General' : categoryOptions[0] || '';
    document.getElementById('item-tags-input').value = '';
  } else {
    const src = bookmark || node;
    titleEl.textContent = 'Edit Bookmark';
    document.getElementById('item-title-input').value = src?.title || '';
    document.getElementById('item-url-input').value = src?.url || '';
    catSelect.value = src?.category || (categoryOptions.includes('General') ? 'General' : categoryOptions[0] || '');
    document.getElementById('item-tags-input').value = (src?.tags || []).join(', ');
  }

  openDialog(dialog);
}

function openSyncGuideDialog() {
  const origin = window.location.origin;
  const firstBrowser = appState.profiles.find((p) => p.type === 'browser');
  const sampleId = firstBrowser?.id || 'prof_chrome_work';
  const dialog = document.getElementById('dialog-sync-guide');
  document.getElementById('sync-guide-body').innerHTML = `
    <div class="guide-card">
      <h3>Option 1: Load the MarkBridge Browser Add-on (Chrome, Edge, Brave, Firefox)</h3>
      <p>Directly reads and replaces your browser's <strong>real native bookmarks bar</strong> via the <code>bookmarks</code> API — no separate bookmark popup needed.</p>
      <p>The server requires an access token: open the pairing link printed by the server (it stores the token in this browser), or paste the token when prompted. The extension and CLI need the same token.</p>
      <ol>
        <li>Open <code>chrome://extensions</code> (or <code>edge://extensions</code> / <code>brave://extensions</code>) and enable <strong>Developer mode</strong>.</li>
        <li>Click <strong>Load unpacked</strong> and select the <code>markbridge/extension</code> folder.</li>
        <li>Click the MarkBridge toolbar icon, set Server URL to <code>${escapeHtml(origin)}</code>, pick this browser's dedicated profile, and click <strong>Push My Bookmarks</strong> (saves your original backup automatically!).</li>
        <li>Whenever you bind a Custom Profile in the Web UI, click <strong>Pull &amp; Replace Bookmarks Bar</strong> (or enable Auto-Sync) to update your real bar directly.</li>
      </ol>
    </div>
    <div class="guide-card">
      <h3>Option 2: Direct Native Bookmark File Replacement (CLI)</h3>
      <p>Prefer replacing the literal Chromium <code>Bookmarks</code> JSON file on disk? Close the browser and run the zero-dependency CLI helper (it always writes a timestamped <code>.bak</code> backup first and recalculates Chromium's MD5 checksum):</p>
      <pre class="code-block" role="region" aria-label="Native file sync CLI commands" tabindex="0"><code># 1. Detect local browser bookmark files
node cli/sync-file.mjs detect

# 2. Push your browser's current file into its backup profile
node cli/sync-file.mjs push --server ${escapeHtml(origin)} --profile ${escapeHtml(sampleId)}

# 3. Replace the browser's Bookmarks file with its bound profile (custom or original)
node cli/sync-file.mjs pull --server ${escapeHtml(origin)} --profile ${escapeHtml(sampleId)}</code></pre>
    </div>
    <div class="guide-card">
      <h3>Note on Browser File Locking</h3>
      <p>While Chrome, Edge, or Brave is open, it keeps bookmarks in memory and overwrites the <code>Bookmarks</code> file on exit. Use the <strong>browser add-on</strong> for live syncing while browsing, and the <strong>CLI file replacer</strong> when the browser is closed.</p>
    </div>
  `;
  openDialog(dialog);
}

/* ------------------------------------------------------------------ */
/* Form Submissions                                                   */
/* ------------------------------------------------------------------ */

function bindForms() {
  document.getElementById('profile-type-select').addEventListener('change', (e) => {
    document.getElementById('profile-source-path-wrap').style.display = e.target.value === 'browser' ? 'flex' : 'none';
  });

  document.getElementById('form-profile').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('profile-id-input').value.trim();
    const payload = {
      name: document.getElementById('profile-name-input').value.trim(),
      type: document.getElementById('profile-type-select').value,
      browserKind: document.getElementById('profile-browser-select').value,
      description: document.getElementById('profile-desc-input').value.trim(),
      sourcePath: document.getElementById('profile-path-input').value.trim(),
    };
    try {
      let createdId = null;
      if (id) {
        await api.updateProfile(id, payload);
        showToast(`Updated "${payload.name}".`, 'success');
      } else {
        const res = await api.createProfile(payload);
        createdId = res.profile.id;
        showToast(`Created "${res.profile.name}".`, 'success');
      }
      document.getElementById('dialog-profile').close();
      await loadAllData();
      if (createdId && !appState.dirty) {
        resetWorkingTree(createdId);
      } else if (createdId) {
        showToast('Kept your unsaved changes open instead of switching to the new profile.', 'info', 4200);
      }
      renderCurrentView();
    } catch (err) {
      showToast(`Failed: ${err.message}`, 'error');
    }
  });

  document.getElementById('form-import').addEventListener('submit', async (e) => {
    e.preventDefault();
    const profileId = document.getElementById('import-profile-id').value;
    const fileInput = document.getElementById('import-file-input');
    const file = fileInput.files?.[0];
    if (!file) return;
    const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
    if (file.size > MAX_IMPORT_BYTES) {
      showToast(`Import file is ${(file.size / 1024 / 1024).toFixed(1)} MB — the limit is 25 MB.`, 'error', 5200);
      return;
    }
    if (profileId === appState.activeProfileId && !(await guardDirty('Importing into it'))) return;
    const payload = {
      content: null,
      format: document.getElementById('import-format-select').value,
      treatAsPush: document.getElementById('import-treat-original').checked,
    };
    try {
      payload.content = await file.text();
      let res;
      try {
        res = await api.importFile(profileId, payload);
      } catch (err) {
        if (err.code !== 'EMPTY_TREE' && err.status !== 422) throw err;
        const forceOk = await confirmAction({
          title: 'Import Contains No Bookmarks',
          message: 'This file produced an empty bookmark tree. Importing it would replace the profile with zero bookmarks. Import anyway?',
          confirmLabel: 'Import Empty Tree',
        });
        if (!forceOk) return;
        res = await api.importFile(profileId, { ...payload, force: true });
      }
      document.getElementById('dialog-import').close();
      await loadAllData({ resetWorking: profileId === appState.activeProfileId });
      renderCurrentView();
      showToast(`Imported ${res.profile.bookmarkCount} bookmarks (${res.formatDetected} format).`, 'success');
    } catch (err) {
      showToast(`Import failed: ${err.message}`, 'error');
    }
  });

  document.getElementById('form-bind').addEventListener('submit', async (e) => {
    e.preventDefault();
    const browserId = document.getElementById('bind-browser-id').value;
    const targetId = document.getElementById('bind-target-select').value || null;
    try {
      await api.updateProfile(browserId, { syncTargetProfileId: targetId });
      document.getElementById('dialog-bind').close();
      await loadAllData();
      renderCurrentView();
      showToast('Updated browser sync binding!', 'success');
    } catch (err) {
      showToast(`Failed: ${err.message}`, 'error');
    }
  });

  document.getElementById('form-item').addEventListener('submit', async (e) => {
    e.preventDefault();
    const mode = document.getElementById('item-mode').value;
    const title = document.getElementById('item-title-input').value.trim();
    const url = document.getElementById('item-url-input').value.trim();
    const category = document.getElementById('item-category-select').value;
    const tags = document.getElementById('item-tags-input').value
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const id = document.getElementById('item-id').value;
    const root = document.getElementById('item-target-root').value || 'bar';
    const parentId = document.getElementById('item-target-folder').value || null;

    if (mode === 'edit-global-bookmark') {
      const profileId = document.getElementById('item-profile-id').value;
      if (profileId === appState.activeProfileId && !(await guardDirty('Editing it from All Bookmarks'))) return;
      try {
        await api.updateBookmark(profileId, id, { title, url, category, tags });
        document.getElementById('dialog-item').close();
        await loadAllData({ resetWorking: profileId === appState.activeProfileId });
        renderCurrentView();
        showToast(`Updated "${title}".`, 'success');
      } catch (err) {
        showToast(`Failed: ${err.message}`, 'error');
      }
      return;
    }

    document.getElementById('dialog-item').close();
    if (mode === 'add-folder') {
      mutateWorkingTree((draft) => addNode(draft, {
        root,
        parentFolderId: parentId,
        node: { id: genClientId('f'), type: 'folder', title, children: [], dateAdded: Date.now() },
      }), `Created folder "${title}"`);
    } else if (mode === 'edit-folder') {
      mutateWorkingTree((draft) => {
        const loc = findNodeLocation(draft, id);
        if (!loc) return false;
        loc.node.title = title;
        return true;
      }, `Renamed folder to "${title}"`);
    } else if (mode === 'add-bookmark') {
      mutateWorkingTree((draft) => addNode(draft, {
        root,
        parentFolderId: parentId,
        node: { id: genClientId('b'), type: 'bookmark', title, url, category, tags, dateAdded: Date.now() },
      }), `Added "${title}"`);
    } else if (mode === 'edit-bookmark') {
      mutateWorkingTree((draft) => {
        const loc = findNodeLocation(draft, id);
        if (!loc) return false;
        loc.node.title = title;
        loc.node.url = url;
        loc.node.category = category;
        loc.node.tags = tags;
        return true;
      }, `Updated "${title}"`);
    }
  });
}

/* ------------------------------------------------------------------ */
/* Bootstrap                                                          */
/* ------------------------------------------------------------------ */

async function init() {
  setupDialogFallbacks();
  setupThemeToggle();
  bindForms();

  window.addEventListener('beforeunload', (e) => {
    if (!appState.dirty) return;
    e.preventDefault();
    e.returnValue = '';
  });

  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod || e.altKey) return;
    const target = e.target;
    if (target?.closest?.('input, textarea, select, [contenteditable]')) return;
    if (document.querySelector('dialog[open]')) return;
    const key = e.key.toLowerCase();
    if (key === 'z' && !e.shiftKey) {
      e.preventDefault();
      undoWorkingTree();
    } else if ((key === 'z' && e.shiftKey) || key === 'y') {
      e.preventDefault();
      redoWorkingTree();
    }
  });

  document.querySelectorAll('.nav-tab').forEach((tab) => {
    tab.addEventListener('click', () => switchView(tab.dataset.view));
  });
  document.getElementById('btn-open-sync-guide')?.addEventListener('click', openSyncGuideDialog);

  try {
    await loadAllData();
    renderCurrentView();
  } catch (err) {
    appState.healthOk = false;
    const hint = err.status === 401
      ? 'An access token is required — open the pairing link printed by the server, or reload and paste the token when prompted.'
      : 'Make sure <code>node server.js</code> is running.';
    document.getElementById('view-profiles').innerHTML = `
      <div class="empty-state">
        <strong>Could not reach MarkBridge backend</strong>
        ${escapeHtml(err.message)} — ${hint}
      </div>
    `;
  }
}

init();
