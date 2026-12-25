import { api, CHROMIUM_KINDS, detectBrowserKind } from '../lib/sync-core.js';

const browserKind = detectBrowserKind();
let profilesCache = [];
let currentConfig = null;
let localCounts = null;
let localUnsafe = { bookmarklets: 0, separators: 0, total: 0 };
let configLoaded = false;
let running = false;
// Inputs the user has typed into since last save; refreshStatus must never
// overwrite them (or a focused field) with stored config.
const dirtyInputs = new Set();

const $ = (id) => document.getElementById(id);
const ACTION_BUTTON_IDS = [
  'btn-connect', 'btn-push', 'btn-pull',
  'btn-restore-prepull', 'btn-restore-original', 'btn-open-web',
];

function setStatus(text, kind = '') {
  const el = $('status-msg');
  el.textContent = text;
  el.className = `message ${kind ? `is-${kind}` : ''}`;
  el.hidden = !text;
}

function validateServerUrl(raw) {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Please enter a valid URL (e.g. http://localhost:3847).');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Server URL must start with http:// or https:// (got ${parsed.protocol}//).`);
  }
  return { value, parsed };
}

/** Bookmark total from a profile summary, tolerating several shapes. */
function profileBookmarkCount(profile) {
  if (!profile) return null;
  const candidates = [
    profile.counts?.total,
    profile.counts?.bookmarks,
    profile.bookmarkCount,
    profile.totalBookmarks,
    profile.total,
  ];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
  }
  // counts may be per-root only: {bar, other, mobile, menu}
  const perRoot = ['bar', 'other', 'mobile', 'menu']
    .map((k) => profile.counts?.[k])
    .filter((v) => typeof v === 'number');
  if (perRoot.length) return perRoot.reduce((a, b) => a + b, 0);
  return null;
}

function isCustomProfile(profile) {
  return profile?.type === 'custom' || profile?.browserKind === 'custom';
}

function profileMatchesBrowser(profile) {
  if (isCustomProfile(profile)) return true;
  if (profile?.browserKind === browserKind) return true;
  // Chromium-family browsers share the bookmarks API and tree shape, and
  // some (Arc) cannot be detected reliably — family profiles stay visible
  // and selectable. Firefox <-> Chromium is the mismatch that matters.
  return CHROMIUM_KINDS.has(browserKind) && CHROMIUM_KINDS.has(profile?.browserKind);
}

function selectedProfile() {
  const id = $('profile-select').value || currentConfig?.profileId || '';
  return profilesCache.find((p) => p.id === id) || null;
}

/** The profile a pull would actually serve (sync target if bound). */
function pullSourceProfile() {
  const prof = selectedProfile();
  if (!prof) return null;
  if (prof.syncTargetId) {
    return profilesCache.find((p) => p.id === prof.syncTargetId) || prof;
  }
  return prof;
}

function pullSourceName() {
  const prof = selectedProfile();
  if (!prof) return 'Not selected';
  if (prof.syncTargetProfileName) return prof.syncTargetProfileName;
  const source = pullSourceProfile();
  if (source && source.id !== prof.id) return source.name;
  return `${prof.name} (own)`;
}

function updateTargetSummary() {
  const prof = selectedProfile();
  const targetEl = $('target-name');
  if (!prof) {
    targetEl.textContent = 'Not selected';
    return;
  }
  const count = profileBookmarkCount(pullSourceProfile());
  targetEl.textContent = pullSourceName() + (count != null ? ` · ${count} bookmarks` : '');
}

function updateButtonStates() {
  const hasProfile = Boolean($('profile-select').value || currentConfig?.profileId);
  const base = !configLoaded || running;
  $('btn-connect').disabled = running;
  $('btn-open-web').disabled = base;
  $('btn-push').disabled = base || !hasProfile;
  $('btn-pull').disabled = base || !hasProfile;
  $('btn-restore-prepull').disabled = base || !currentConfig?.prePullBackup?.exists;
  $('btn-restore-original').disabled = base || !currentConfig?.originalBackup?.exists;
  $('profile-select').disabled = base;
  $('auto-sync-cb').disabled = base;
}

async function fetchProfiles(serverUrl, serverToken) {
  const dot = $('conn-dot');
  const sel = $('profile-select');
  try {
    const { value: cleanUrl } = validateServerUrl(serverUrl);
    const headers = { 'X-MarkBridge-Source': 'extension' };
    if (serverToken) headers.Authorization = `Bearer ${serverToken}`;
    const res = await fetch(`${cleanUrl}/api/profiles`, { headers });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const data = await res.json();
        if (data?.error) detail = data.error;
      } catch { /* keep HTTP status */ }
      if (res.status === 401) {
        throw new Error(`Unauthorized (401) — check token: paste the server token above and click Connect. (${detail})`);
      }
      throw new Error(detail);
    }
    const data = await res.json();
    profilesCache = Array.isArray(data.profiles) ? data.profiles : [];
    dot.className = 'status-dot is-ok';

    // Filter to this browser kind + custom profiles. A currently-selected
    // profile that no longer matches is kept (with a warning label) so the
    // selection is never silently hidden.
    const selectedId = currentConfig?.profileId || '';
    const visible = profilesCache.filter(
      (p) => profileMatchesBrowser(p) || p.id === selectedId
    );

    sel.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = visible.length
      ? `Select profile (${browserKind})...`
      : `No ${browserKind} or custom profiles on server`;
    sel.appendChild(placeholder);

    for (const profile of visible) {
      const option = document.createElement('option');
      option.value = profile.id;
      const kindLabel = isCustomProfile(profile) ? 'Custom' : (profile.browserKind || 'unknown');
      const count = profileBookmarkCount(profile);
      let label = `${profile.name} (${kindLabel})`;
      if (count != null) label += ` · ${count} bookmarks`;
      if (!profileMatchesBrowser(profile)) label += ' ⚠ different browser';
      option.textContent = label;
      if (profile.id === selectedId) option.selected = true;
      sel.appendChild(option);
    }
    if (selectedId && !visible.some((p) => p.id === selectedId)) sel.value = '';

    updateTargetSummary();
    updateButtonStates();
    return true;
  } catch (err) {
    dot.className = 'status-dot is-err';
    // Common first-run case on LAN/Tailscale: the optional host permission
    // for this origin has not been granted yet, so fetch fails outright.
    // Connect is the user gesture that requests it.
    let hint = '';
    try {
      const { parsed } = validateServerUrl(serverUrl);
      if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
        const granted = await api.permissions.contains({
          origins: [`${parsed.protocol}//${parsed.hostname}/*`],
        });
        if (!granted) hint = ' Host permission for this server is not granted yet — click Connect and approve the browser prompt.';
      }
    } catch { /* hint is best-effort */ }
    setStatus(`Could not reach backend: ${err.message}${hint}`, 'err');
    return false;
  }
}

function backupLabel(backup) {
  if (!backup?.exists) return 'None yet';
  const count = backup.counts?.bookmarks;
  const when = backup.at ? new Date(backup.at).toLocaleString() : '';
  return `${count != null ? `${count} bookmarks` : 'Saved'}${when ? ` · ${when}` : ''}`;
}

async function refreshStatus() {
  const res = await api.runtime.sendMessage({ type: 'GET_STATUS' });
  if (!res?.ok) {
    setStatus(res?.error || 'Could not read extension state.', 'err');
    updateButtonStates();
    return false;
  }
  currentConfig = res.config;
  localCounts = res.localCounts;
  localUnsafe = res.unsafe || localUnsafe;
  configLoaded = true;

  // Never clobber a field the user is typing in.
  const urlInput = $('server-url');
  if (!dirtyInputs.has('server-url') && document.activeElement !== urlInput) {
    urlInput.value = currentConfig.serverUrl;
  }
  const tokenInput = $('server-token');
  if (!dirtyInputs.has('server-token') && document.activeElement !== tokenInput) {
    tokenInput.value = currentConfig.serverToken || '';
  }
  $('auto-sync-cb').checked = Boolean(currentConfig.autoSync);
  $('local-count').textContent =
    `${localCounts.bookmarks} bookmarks, ${localCounts.folders} folders` +
    (localUnsafe.total ? ` · ⚠ ${localUnsafe.bookmarklets} bookmarklet(s), ${localUnsafe.separators} separator(s)` : '');
  $('target-name').textContent = currentConfig.lastServedProfileName || '—';
  $('original-backup').textContent = backupLabel(currentConfig.originalBackup);
  $('prepull-backup').textContent = backupLabel(currentConfig.prePullBackup);
  $('last-action').textContent = currentConfig.lastAction || 'Never';
  $('auto-status').textContent = currentConfig.lastAutoStatus || '—';
  updateButtonStates();

  await fetchProfiles(currentConfig.serverUrl, currentConfig.serverToken);
  return true;
}

function describeResult(res, verb) {
  const lines = [`${verb}: ${res.created} bookmark(s) created` +
    (res.createdFolders ? `, ${res.createdFolders} folder(s)` : '') + '.'];
  if (res.skipped?.length) {
    lines.push(`Skipped ${res.skipped.length}:`);
    for (const item of res.skipped.slice(0, 10)) {
      lines.push(`• ${item.title}${item.url ? ` (${item.url})` : ''} — ${item.reason}`);
    }
    if (res.skipped.length > 10) lines.push(`• …and ${res.skipped.length - 10} more`);
  }
  for (const warning of res.warnings || []) lines.push(`⚠ ${warning}`);
  return lines.join('\n');
}

/**
 * Run an action with ALL action buttons disabled for its duration.
 * `action` returns the success status text.
 */
async function runAction(busyBtn, busyLabel, action) {
  if (running) return;
  running = true;
  const origLabel = busyBtn.textContent;
  busyBtn.textContent = busyLabel;
  updateButtonStates();
  setStatus('');
  let statusText = '';
  let statusKind = 'ok';
  try {
    statusText = await action();
  } catch (err) {
    statusText = err?.message || String(err);
    statusKind = 'err';
  }
  try {
    await refreshStatus();
  } catch { /* keep the action's own status */ }
  running = false;
  busyBtn.textContent = origLabel;
  updateButtonStates();
  if (statusText) setStatus(statusText, statusKind);
}

async function sendOrThrow(message) {
  const res = await api.runtime.sendMessage(message);
  if (!res?.ok) {
    const err = new Error(res?.error || 'Operation failed');
    err.code = res?.code;
    err.currentVersion = res?.currentVersion;
    throw err;
  }
  return res;
}

function localSummary() {
  return localCounts
    ? `${localCounts.bookmarks} bookmark(s), ${localCounts.folders} folder(s)`
    : 'your current bookmarks';
}

async function doPush() {
  if (localUnsafe.total > 0) {
    const ok = confirm(
      `Your local bookmarks contain ${localUnsafe.bookmarklets} bookmarklet(s) and ` +
      `${localUnsafe.separators} separator(s). The server cannot store them, so they will not be ` +
      'backed up to the profile (they stay in this browser and in the local original backup).\n\nPush anyway?'
    );
    if (!ok) return 'Push cancelled.';
  }
  try {
    const res = await sendOrThrow({ type: 'PUSH_BOOKMARKS' });
    const lines = [`Backed up ${res.counts.bookmarks} bookmarks to "${res.profile?.name || 'profile'}".`];
    for (const warning of res.warnings || []) lines.push(`⚠ ${warning}`);
    return lines.join('\n');
  } catch (err) {
    if (err.code === 'VERSION_CONFLICT' || err.code === 'EMPTY_TREE') {
      const ok = confirm(`${err.message}\n\nForce the push and overwrite the server profile?`);
      if (!ok) return 'Push cancelled.';
      const res = await sendOrThrow({ type: 'PUSH_BOOKMARKS', force: true });
      return `Force-pushed ${res.counts.bookmarks} bookmarks to "${res.profile?.name || 'profile'}".`;
    }
    throw err;
  }
}

async function doPull() {
  const sourceName = pullSourceName();
  const sourceCount = profileBookmarkCount(pullSourceProfile());
  const lines = [
    `Pull from "${sourceName}"${sourceCount != null ? ` (${sourceCount} bookmarks on server)` : ''} ` +
    `and REPLACE this browser's bookmarks bar, other, mobile, and menu bookmarks?`,
    '',
    `This browser currently has ${localSummary()}.`,
    'Before replacing, your current bookmarks are saved to the rolling pre-pull backup' +
    (currentConfig?.originalBackup?.exists
      ? ' (your original backup is preserved untouched).'
      : ' and as the write-once original backup.'),
  ];
  if (localUnsafe.total > 0) {
    lines.push(
      '',
      `⚠ You have ${localUnsafe.bookmarklets} bookmarklet(s) and ${localUnsafe.separators} separator(s) locally. ` +
      'The server cannot store them, so the pull will be REFUSED rather than delete them.'
    );
  }
  if (!confirm(lines.join('\n'))) return 'Pull cancelled.';

  let res;
  try {
    res = await sendOrThrow({ type: 'PULL_AND_REPLACE' });
  } catch (err) {
    if (err.code === 'NEEDS_CONFIRM' || err.code === 'EMPTY_TREE') {
      // Explicit extra confirmation for first-pull / empty-profile cases.
      if (!confirm(`${err.message}\n\nContinue with the pull?`)) return 'Pull cancelled.';
      res = await sendOrThrow({ type: 'PULL_AND_REPLACE', force: true });
    } else {
      throw err;
    }
  }
  return describeResult(res, `Replaced bookmarks from "${res.servedProfileName}"`);
}

async function doRestore(kind) {
  const backup = kind === 'original' ? currentConfig?.originalBackup : currentConfig?.prePullBackup;
  const label = kind === 'original' ? 'original backup' : 'pre-pull backup';
  const ok = confirm(
    `Restore the ${label} (${backupLabel(backup)}) and REPLACE this browser's bookmarks bar, ` +
    `other, mobile, and menu bookmarks?\n\nThis browser currently has ${localSummary()}. ` +
    'Your current bookmarks are snapshotted to the pre-pull backup first, so this restore can be undone.'
  );
  if (!ok) return 'Restore cancelled.';
  const res = await sendOrThrow({ type: 'RESTORE_LOCAL_BACKUP', kind });
  return describeResult(res, `Restored ${label}`);
}

document.addEventListener('DOMContentLoaded', async () => {
  for (const id of ['server-url', 'server-token']) {
    $(id).addEventListener('input', () => dirtyInputs.add(id));
  }

  $('btn-connect').addEventListener('click', async () => {
    if (running) return;
    let url;
    let parsed;
    try {
      ({ value: url, parsed } = validateServerUrl($('server-url').value));
    } catch (err) {
      setStatus(err.message, 'err');
      return;
    }
    const token = $('server-token').value.trim();
    // Request host permission if connecting to a remote/cloud backend
    if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      try {
        const originPattern = `${parsed.protocol}//${parsed.hostname}/*`;
        const granted = await api.permissions.request({ origins: [originPattern] });
        if (!granted) {
          setStatus('Host permission denied for that server URL.', 'err');
          return;
        }
      } catch (err) {
        setStatus(`Host permission request failed: ${err?.message || err}`, 'err');
        return;
      }
    }
    const res = await api.runtime.sendMessage({
      type: 'SAVE_CONFIG',
      patch: { serverUrl: url, serverToken: token },
    });
    if (!res?.ok) {
      setStatus(res?.error || 'Could not save config.', 'err');
      return;
    }
    currentConfig = res.config;
    dirtyInputs.delete('server-url');
    dirtyInputs.delete('server-token');
    const ok = await fetchProfiles(url, token);
    if (ok) setStatus('Connected to MarkBridge backend.', 'ok');
    updateButtonStates();
  });

  $('profile-select').addEventListener('change', async (e) => {
    const profileId = e.target.value;
    const res = await api.runtime.sendMessage({ type: 'SAVE_CONFIG', patch: { profileId } });
    if (!res?.ok) {
      setStatus(res?.error || 'Could not save profile selection.', 'err');
      return;
    }
    currentConfig = res.config;
    updateTargetSummary();
    updateButtonStates();
    const prof = selectedProfile();
    if (prof && !profileMatchesBrowser(prof)) {
      setStatus(
        `⚠ "${prof.name}" is a ${prof.browserKind || 'different-browser'} profile, but this is ${browserKind}. ` +
        'Pulling it will replace this browser\'s bookmarks with that profile\'s tree.',
        'err'
      );
    }
  });

  $('auto-sync-cb').addEventListener('change', async (e) => {
    const res = await api.runtime.sendMessage({
      type: 'SAVE_CONFIG',
      patch: { autoSync: e.target.checked },
    });
    if (!res?.ok) {
      setStatus(res?.error || 'Could not save auto-sync setting.', 'err');
      e.target.checked = !e.target.checked;
      return;
    }
    currentConfig = res.config;
    setStatus(
      e.target.checked
        ? 'Auto-pull enabled (every 15 min). It skips when the server is unchanged or local bookmarks were edited.'
        : 'Auto-pull disabled.',
      'ok'
    );
  });

  $('btn-push').addEventListener('click', (e) =>
    runAction(e.currentTarget, 'Pushing...', doPush));
  $('btn-pull').addEventListener('click', (e) =>
    runAction(e.currentTarget, 'Replacing...', doPull));
  $('btn-restore-prepull').addEventListener('click', (e) =>
    runAction(e.currentTarget, 'Restoring...', () => doRestore('prePull')));
  $('btn-restore-original').addEventListener('click', (e) =>
    runAction(e.currentTarget, 'Restoring...', () => doRestore('original')));

  $('btn-open-web').addEventListener('click', async () => {
    let url;
    try {
      ({ value: url } = validateServerUrl($('server-url').value || currentConfig?.serverUrl));
    } catch (err) {
      setStatus(err.message, 'err');
      return;
    }
    await api.tabs.create({ url });
  });

  updateButtonStates(); // everything stays disabled until config loads
  await refreshStatus();
});
