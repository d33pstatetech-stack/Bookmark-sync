async function request(path, options = {}) {
  const res = await fetch(path, {
    headers: {
      'Content-Type': 'application/json',
      'X-MarkBridge-Source': 'webui',
      ...(options.headers || {}),
    },
    ...options,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(data?.error || `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  health: () => request('/api/health'),
  listProfiles: () => request('/api/profiles'),
  getProfile: (id) => request(`/api/profiles/${encodeURIComponent(id)}`),
  createProfile: (payload) => request('/api/profiles', { method: 'POST', body: JSON.stringify(payload) }),
  updateProfile: (id, payload) => request(`/api/profiles/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteProfile: (id) => request(`/api/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  saveTree: (id, tree, snapshotLabel = null) =>
    request(`/api/profiles/${encodeURIComponent(id)}/tree`, {
      method: 'PUT',
      body: JSON.stringify({ tree, snapshotLabel, source: 'webui' }),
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
  importFile: (id, { content, format, treatAsPush }) =>
    request(`/api/profiles/${encodeURIComponent(id)}/import`, {
      method: 'POST',
      body: JSON.stringify({ content, format, treatAsPush }),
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
  exportUrl: (id, format = 'chromium') => `/api/profiles/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}`,
};
