import { api } from '../lib/sync-core.js';

let profilesCache = [];
let currentConfig = null;

function setStatus(text, kind = '') {
  const el = document.getElementById('status-msg');
  el.textContent = text;
  el.className = `message ${kind ? `is-${kind}` : ''}`;
  el.hidden = !text;
}

async function fetchProfiles(serverUrl) {
  const dot = document.getElementById('conn-dot');
  const sel = document.getElementById('profile-select');
  try {
    const cleanUrl = serverUrl.replace(/\/+$/, '');
    const res = await fetch(`${cleanUrl}/api/profiles`);
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    profilesCache = data.profiles || [];
    dot.className = 'status-dot is-ok';

    sel.innerHTML = `<option value="">Select profile...</option>` + profilesCache
      .map((p) => {
        const label = `${p.name} (${p.type === 'custom' ? 'Custom' : p.browserKind})`;
        return `<option value="${p.id}" ${p.id === currentConfig?.profileId ? 'selected' : ''}>${label}</option>`;
      }).join('');

    updateTargetSummary();
    return true;
  } catch (err) {
    dot.className = 'status-dot is-err';
    setStatus(`Could not reach backend: ${err.message}`, 'err');
    return false;
  }
}

function updateTargetSummary() {
  const profId = document.getElementById('profile-select').value;
  const prof = profilesCache.find((p) => p.id === profId);
  const targetEl = document.getElementById('target-name');
  if (!prof) {
    targetEl.textContent = 'Not selected';
    return;
  }
  targetEl.textContent = prof.syncTargetProfileName || `${prof.name} (own)`;
}

async function refreshStatus() {
  const res = await api.runtime.sendMessage({ type: 'GET_STATUS' });
  if (!res?.ok) {
    setStatus(res?.error || 'Could not read extension state.', 'err');
    return;
  }
  currentConfig = res.config;
  document.getElementById('server-url').value = currentConfig.serverUrl;
  document.getElementById('auto-sync-cb').checked = Boolean(currentConfig.autoSync);
  document.getElementById('local-count').textContent = `${res.localCounts.bookmarks} bookmarks, ${res.localCounts.folders} folders`;
  document.getElementById('last-action').textContent = currentConfig.lastAction || 'Never';
  document.getElementById('btn-restore').disabled = !currentConfig.localBackupTree;
  await fetchProfiles(currentConfig.serverUrl);
}

async function runAction(btn, type, busyLabel) {
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = busyLabel;
  setStatus('');
  try {
    const res = await api.runtime.sendMessage({ type });
    if (!res?.ok) throw new Error(res?.error || 'Operation failed');
    await refreshStatus();
    if (type === 'PUSH_BOOKMARKS') {
      setStatus(`Backed up ${res.counts.bookmarks} bookmarks to "${res.profile?.name}".`, 'ok');
    } else if (type === 'PULL_AND_REPLACE') {
      setStatus(`Replaced native bookmarks bar from "${res.servedProfileName}" (${res.counts.bookmarks} bookmarks).`, 'ok');
    } else if (type === 'RESTORE_LOCAL_BACKUP') {
      setStatus(`Restored local safety backup (${res.counts.bookmarks} bookmarks).`, 'ok');
    }
  } catch (err) {
    setStatus(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  await refreshStatus();

  document.getElementById('btn-connect').addEventListener('click', async () => {
    const url = document.getElementById('server-url').value.trim().replace(/\/+$/, '');
    if (!url) return;
    // Request host permission if connecting to a remote/cloud backend
    try {
      const parsed = new URL(url);
      if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
        const originPattern = `${parsed.protocol}//${parsed.hostname}/*`;
        const granted = await api.permissions.request({ origins: [originPattern] });
        if (!granted) {
          setStatus('Host permission denied for that server URL.', 'err');
          return;
        }
      }
    } catch {
      setStatus('Please enter a valid URL (e.g. http://localhost:3847).', 'err');
      return;
    }

    await api.runtime.sendMessage({ type: 'SAVE_CONFIG', patch: { serverUrl: url } });
    const ok = await fetchProfiles(url);
    if (ok) setStatus('Connected to MarkBridge backend.', 'ok');
  });

  document.getElementById('profile-select').addEventListener('change', async (e) => {
    const profileId = e.target.value;
    await api.runtime.sendMessage({ type: 'SAVE_CONFIG', patch: { profileId } });
    if (currentConfig) currentConfig.profileId = profileId;
    updateTargetSummary();
  });

  document.getElementById('auto-sync-cb').addEventListener('change', async (e) => {
    await api.runtime.sendMessage({ type: 'SAVE_CONFIG', patch: { autoSync: e.target.checked } });
    setStatus(e.target.checked ? 'Auto-sync enabled (every 15 min).' : 'Auto-sync disabled.', 'ok');
  });

  document.getElementById('btn-push').addEventListener('click', (e) =>
    runAction(e.currentTarget, 'PUSH_BOOKMARKS', 'Pushing...'));

  document.getElementById('btn-pull').addEventListener('click', (e) =>
    runAction(e.currentTarget, 'PULL_AND_REPLACE', 'Replacing bar...'));

  document.getElementById('btn-restore').addEventListener('click', (e) =>
    runAction(e.currentTarget, 'RESTORE_LOCAL_BACKUP', 'Restoring...'));

  document.getElementById('btn-open-web').addEventListener('click', async () => {
    const url = document.getElementById('server-url').value.trim() || 'http://localhost:3847';
    await api.tabs.create({ url });
  });
});
