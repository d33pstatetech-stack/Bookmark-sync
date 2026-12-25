const TOKEN_KEY = 'markbridge.token';
const TIMEOUT_MS = 15000;

// Pairing: ?token= in the URL is stored, then stripped from the address bar.
try {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get('token');
  if (fromUrl) {
    try { localStorage.setItem(TOKEN_KEY, fromUrl); } catch {}
    url.searchParams.delete('token');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
} catch {}

export function getToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}

export function hasToken() {
  return Boolean(getToken());
}

function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {}
}

let tokenPromptPromise = null;

function promptForToken() {
  if (tokenPromptPromise) return tokenPromptPromise;
  tokenPromptPromise = new Promise((resolve) => {
    let dialog = document.getElementById('dialog-token');
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.id = 'dialog-token';
      dialog.className = 'modal modal-sm';
      dialog.setAttribute('aria-labelledby', 'dialog-token-title');
      dialog.innerHTML = `
        <form method="dialog" class="modal-form">
          <div class="modal-header"><h1 id="dialog-token-title">Pair with MarkBridge</h1></div>
          <div class="modal-body">
            <p class="modal-lead">This server requires an access token. Paste the token printed by the server (or open the pairing link it printed).</p>
            <div class="field">
              <label for="token-input">Access token</label>
              <input type="password" id="token-input" autocomplete="off" spellcheck="false">
            </div>
          </div>
          <div class="modal-footer">
            <button value="cancel" class="btn btn-subtle">Cancel</button>
            <button value="save" class="btn btn-primary" id="token-save-btn">Save Token</button>
          </div>
        </form>`;
      document.body.appendChild(dialog);
    }
    const input = dialog.querySelector('#token-input');
    if (input) input.value = '';
    const onClose = () => {
      dialog.removeEventListener('close', onClose);
      const token = dialog.returnValue === 'save' ? (input?.value || '').trim() : '';
      dialog.returnValue = '';
      tokenPromptPromise = null;
      if (token) setToken(token);
      resolve(token || null);
    };
    dialog.addEventListener('close', onClose);
    if (!dialog.open) {
      try { dialog.showModal(); } catch { resolve(null); tokenPromptPromise = null; }
    }
    input?.focus();
  });
  return tokenPromptPromise;
}

function makeError(message, status, data) {
  const err = new Error(message);
  err.status = status;
  err.code = typeof data?.code === 'string' ? data.code : null;
  err.data = data && typeof data === 'object' ? data : null;
  if (typeof data?.currentVersion === 'number') err.currentVersion = data.currentVersion;
  return err;
}

async function rawFetch(path, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), TIMEOUT_MS);
  const callerSignal = options.signal;
  const onCallerAbort = () => controller.abort(callerSignal.reason);
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  try {
    // Caller headers first; auth/content-type are set after so they cannot be clobbered.
    const headers = new Headers(options.headers || {});
    headers.set('X-MarkBridge-Source', 'webui');
    if (options.body != null && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const token = getToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    else headers.delete('Authorization');
    return await fetch(path, { ...options, headers, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted && !callerSignal?.aborted) {
      throw makeError(`Request timed out after ${TIMEOUT_MS / 1000}s`, 0, { code: 'TIMEOUT' });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener?.('abort', onCallerAbort);
  }
}

async function request(path, options = {}, retried = false) {
  const res = await rawFetch(path, options);
  if (res.status === 401 && !retried) {
    const token = await promptForToken();
    if (token) return request(path, options, true);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const msg = typeof data?.error === 'string' && data.error
      ? data.error
      : `Request failed (${res.status})`;
    throw makeError(msg, res.status, data);
  }
  return data;
}

async function downloadExport(id, format = 'chromium', retried = false) {
  const path = `/api/profiles/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}`;
  const res = await rawFetch(path, { method: 'GET' });
  if (res.status === 401 && !retried) {
    const token = await promptForToken();
    if (token) return downloadExport(id, format, true);
  }
  if (!res.ok) {
    let data = null;
    try { data = await res.json(); } catch {}
    const msg = typeof data?.error === 'string' && data.error
      ? data.error
      : `Export failed (${res.status})`;
    throw makeError(msg, res.status, data);
  }
  const blob = await res.blob();
  let filename = `markbridge-${format}`;
  const disposition = res.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
  if (match) {
    try { filename = decodeURIComponent(match[1].replace(/"$/, '')); } catch { filename = match[1]; }
  }
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 4000);
  return filename;
}

export const api = {
  health: () => request('/api/health'),
  listProfiles: () => request('/api/profiles'),
  getProfile: (id) => request(`/api/profiles/${encodeURIComponent(id)}`),
  createProfile: (payload) => request('/api/profiles', { method: 'POST', body: JSON.stringify(payload) }),
  updateProfile: (id, payload) => request(`/api/profiles/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteProfile: (id, force = false) =>
    request(`/api/profiles/${encodeURIComponent(id)}${force ? '?force=1' : ''}`, { method: 'DELETE' }),
  saveTree: (id, tree, { snapshotLabel = null, expectedVersion = null } = {}) =>
    request(`/api/profiles/${encodeURIComponent(id)}/tree`, {
      method: 'PUT',
      body: JSON.stringify({ tree, snapshotLabel, source: 'webui', expectedVersion }),
    }),
  listSnapshots: (id) => request(`/api/profiles/${encodeURIComponent(id)}/snapshots`),
  createSnapshot: (id, label, isOriginal = false) =>
    request(`/api/profiles/${encodeURIComponent(id)}/snapshots`, {
      method: 'POST',
      body: JSON.stringify({ label, isOriginal }),
    }),
  restoreSnapshot: (id, snapId) =>
    request(`/api/profiles/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapId)}/restore`, {
      method: 'POST',
    }),
  importFile: (id, { content, format, treatAsPush, force = false }) =>
    request(`/api/profiles/${encodeURIComponent(id)}/import`, {
      method: 'POST',
      body: JSON.stringify({ content, format, treatAsPush, force }),
    }),
  bulkAdd: (id, { root, folderId, items }) =>
    request(`/api/profiles/${encodeURIComponent(id)}/bookmarks/bulk-add`, {
      method: 'POST',
      body: JSON.stringify({ root, folderId, items }),
    }),
  listBookmarks: ({ dedupe = true, profileId = '' } = {}) => {
    const q = new URLSearchParams({ dedupe: dedupe ? '1' : '0' });
    if (profileId) q.set('profileId', profileId);
    return request(`/api/bookmarks?${q}`);
  },
  updateBookmark: (profileId, bookmarkId, patch) =>
    request(`/api/profiles/${encodeURIComponent(profileId)}/bookmarks/${encodeURIComponent(bookmarkId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteBookmark: (profileId, bookmarkId) =>
    request(`/api/profiles/${encodeURIComponent(profileId)}/bookmarks/${encodeURIComponent(bookmarkId)}`, {
      method: 'DELETE',
    }),
  listEvents: (limit = 25) => request(`/api/sync-events?limit=${limit}`),
  downloadExport,
};
