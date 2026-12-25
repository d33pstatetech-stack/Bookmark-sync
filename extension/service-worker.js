import {
  api,
  countTree,
  countTreeByRoot,
  findUnsafeItems,
  hashTree,
  readNativeBookmarksTree,
  replaceNativeBookmarksTree,
} from './lib/sync-core.js';

const ALARM_NAME = 'markbridge-auto-sync';
const DEFAULT_SERVER_URL = 'http://localhost:3847';

// ---------------------------------------------------------------------------
// Stored state (chrome.storage.local)
//   serverUrl, serverToken, profileId, autoSync, autoIntervalMinutes
//   originalBackupTree / originalBackupAt   - write-once, never overwritten
//   prePullBackupTree  / prePullBackupAt    - rolling, updated before every
//                                             pull/restore replaces anything
//   lastPulledVersion / lastPulledHash / lastPulledProfileId
//                                           - sync baseline for auto-pull
//                                             gating + divergence detection
//   pushedProfiles: { [profileId]: timestamp of last successful push }
//   lastSyncAt, lastAction, lastServedProfileName, lastAutoStatus, lastAutoAt
// Legacy keys localBackupTree/localBackupAt are migrated on first read.
// ---------------------------------------------------------------------------

const STORAGE_DEFAULTS = {
  serverUrl: DEFAULT_SERVER_URL,
  serverToken: '',
  profileId: '',
  autoSync: false,
  autoIntervalMinutes: 15,
  lastSyncAt: null,
  lastAction: '',
  lastServedProfileName: '',
  lastAutoStatus: '',
  lastAutoAt: null,
  originalBackupTree: null,
  originalBackupAt: null,
  prePullBackupTree: null,
  prePullBackupAt: null,
  lastPulledVersion: null,
  lastPulledHash: '',
  lastPulledProfileId: '',
  pushedProfiles: {},
};

function codedError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function validateServerUrl(raw) {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw codedError(`Invalid server URL "${raw}". Use http://localhost:3847 or similar.`, 'BAD_SERVER_URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw codedError(`Server URL must start with http:// or https:// (got ${parsed.protocol}//).`, 'BAD_SERVER_URL');
  }
  return value;
}

async function loadState() {
  const stored = await api.storage.local.get({
    ...STORAGE_DEFAULTS,
    localBackupTree: null,
    localBackupAt: null,
  });

  // Migration: adopt the legacy single backup slot. If there is no original
  // yet, the legacy tree becomes the (write-once) original; it also seeds
  // the rolling pre-pull slot if that is empty, so Restore keeps working.
  if (stored.localBackupTree) {
    const patch = {};
    if (!stored.originalBackupTree) {
      stored.originalBackupTree = stored.localBackupTree;
      stored.originalBackupAt = stored.localBackupAt || Date.now();
      patch.originalBackupTree = stored.originalBackupTree;
      patch.originalBackupAt = stored.originalBackupAt;
    }
    if (!stored.prePullBackupTree) {
      stored.prePullBackupTree = stored.localBackupTree;
      stored.prePullBackupAt = stored.localBackupAt || Date.now();
      patch.prePullBackupTree = stored.prePullBackupTree;
      patch.prePullBackupAt = stored.prePullBackupAt;
    }
    if (Object.keys(patch).length) await api.storage.local.set(patch);
    await api.storage.local.remove(['localBackupTree', 'localBackupAt']);
  }

  stored.serverUrl = validateServerUrl(stored.serverUrl || DEFAULT_SERVER_URL);
  stored.serverToken = String(stored.serverToken || '');
  if (!stored.pushedProfiles || typeof stored.pushedProfiles !== 'object') stored.pushedProfiles = {};
  return stored;
}

// ---------------------------------------------------------------------------
// Operation lock: one push/pull/restore at a time, manual or automatic.
// ---------------------------------------------------------------------------

let opInFlight = null;

async function withOpLock(name, fn) {
  if (opInFlight) {
    throw codedError(
      `Another MarkBridge operation (${opInFlight}) is already running. Wait for it to finish.`,
      'OP_IN_PROGRESS'
    );
  }
  opInFlight = name;
  try {
    return await fn();
  } finally {
    opInFlight = null;
  }
}

// ---------------------------------------------------------------------------
// Server API (every /api/* call carries the bearer token)
// ---------------------------------------------------------------------------

async function apiFetch(cfg, path, { method = 'GET', body } = {}) {
  const headers = { 'X-MarkBridge-Source': 'extension' };
  if (cfg.serverToken) headers.Authorization = `Bearer ${cfg.serverToken}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(`${cfg.serverUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw codedError(`Could not reach MarkBridge server at ${cfg.serverUrl}: ${err?.message || err}`, 'NETWORK');
  }

  const text = await res.text().catch(() => '');
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { /* non-JSON error body */ }
  }

  if (!res.ok) {
    const serverError = data?.error || text.slice(0, 200) || `HTTP ${res.status}`;
    if (res.status === 401) {
      throw codedError(
        `Unauthorized (401) — check token: paste the server token into the popup's Server Token field and click Connect. (${serverError})`,
        'UNAUTHORIZED',
        { status: 401 }
      );
    }
    if (res.status === 409 && data?.code === 'VERSION_CONFLICT') {
      throw codedError(
        `Version conflict: the server profile changed since your last sync (server is at version ${data.currentVersion ?? '?'}). ` +
        'Pull first, or force the push to overwrite.',
        'VERSION_CONFLICT',
        { status: 409, currentVersion: data.currentVersion ?? null }
      );
    }
    if (res.status === 422 && data?.code === 'EMPTY_TREE') {
      throw codedError(
        `Server refused an empty bookmark tree (${serverError}). Force only if you really mean to empty the profile.`,
        'EMPTY_TREE',
        { status: 422 }
      );
    }
    throw codedError(serverError, data?.code || 'HTTP_ERROR', { status: res.status });
  }
  return data || {};
}

// ---------------------------------------------------------------------------
// Backup helpers
// ---------------------------------------------------------------------------

/**
 * Mint the write-once original backup if absent. Never overwrites an
 * existing original, and never mints one from an empty tree (an empty
 * "original" would defeat the first-pull gate).
 */
async function ensureOriginalBackup(cfg, tree) {
  if (cfg.originalBackupTree) return false;
  if (countTree(tree).bookmarks === 0) return false;
  const now = Date.now();
  await api.storage.local.set({ originalBackupTree: tree, originalBackupAt: now });
  cfg.originalBackupTree = tree;
  cfg.originalBackupAt = now;
  return true;
}

/** Rolling snapshot taken immediately before any replace. */
async function snapshotPrePull(tree) {
  const now = Date.now();
  await api.storage.local.set({ prePullBackupTree: tree, prePullBackupAt: now });
  return now;
}

function unsafeRefusalMessage(unsafe) {
  const parts = [];
  if (unsafe.bookmarklets) parts.push(`${unsafe.bookmarklets} bookmarklet(s) (javascript:/place:/data:)`);
  if (unsafe.separators) parts.push(`${unsafe.separators} separator(s)`);
  const examples = unsafe.items.slice(0, 3).map((i) => `"${i.title}"`).join(', ');
  return (
    `Pull refused: your local bookmarks contain ${parts.join(' and ')}${examples ? ` (e.g. ${examples})` : ''}. ` +
    'The MarkBridge server cannot store bookmarklets or separators, so replacing your bookmarks would ' +
    'permanently delete them. Move or delete them first, then pull again. Nothing was changed.'
  );
}

async function notifyUser(title, message) {
  try {
    await api.notifications.create({
      type: 'basic',
      iconUrl: api.runtime.getURL('icons/icon-128.png'),
      title,
      message,
    });
  } catch (err) {
    console.warn('Notification skipped:', err);
  }
}

async function syncAlarmSchedule() {
  const cfg = await loadState();
  await api.alarms.clear(ALARM_NAME);
  if (cfg.autoSync && cfg.profileId) {
    const period = Math.max(1, Number(cfg.autoIntervalMinutes) || 15);
    await api.alarms.create(ALARM_NAME, { periodInMinutes: period });
  }
}

async function setAutoStatus(text) {
  console.warn(`[MarkBridge auto-pull] ${text}`);
  try {
    await api.storage.local.set({ lastAutoStatus: text, lastAutoAt: Date.now() });
  } catch { /* status logging must never break sync */ }
}

// ---------------------------------------------------------------------------
// Push
// ---------------------------------------------------------------------------

async function handlePush({ force = false } = {}) {
  return withOpLock('push', async () => {
    const cfg = await loadState();
    if (!cfg.profileId) throw codedError('Select a browser profile first.', 'NO_PROFILE');

    const { tree, unsafe } = await readNativeBookmarksTree();
    const counts = countTree(tree);
    if (counts.bookmarks === 0 && !force) {
      throw codedError(
        'Your local bookmarks are empty; refusing to push an empty tree over the server profile. ' +
        'Force only if you really mean to empty it.',
        'EMPTY_TREE'
      );
    }

    // Preserve the original before anything else can replace local state.
    await ensureOriginalBackup(cfg, tree);

    const body = { tree, source: 'extension' };
    if (force) body.force = true;
    else if (cfg.lastPulledProfileId === cfg.profileId && cfg.lastPulledVersion != null) {
      body.expectedVersion = cfg.lastPulledVersion;
    }

    const data = await apiFetch(cfg, `/api/profiles/${encodeURIComponent(cfg.profileId)}/sync/push`, {
      method: 'POST',
      body,
    });

    const version = data.version ?? data.profile?.version ?? null;
    const warnings = [];
    if (unsafe.total > 0) {
      warnings.push(
        `${unsafe.bookmarklets} bookmarklet(s) and ${unsafe.separators} separator(s) exist locally; ` +
        'the server cannot store them, so they were not backed up to the profile ' +
        '(they remain in this browser and in the local original backup).'
      );
    }

    await api.storage.local.set({
      lastSyncAt: Date.now(),
      lastAction: `Pushed ${counts.bookmarks} bookmarks`,
      lastServedProfileName: data.profile?.name || cfg.lastServedProfileName || '',
      pushedProfiles: { ...cfg.pushedProfiles, [cfg.profileId]: Date.now() },
      // A successful push makes local state the new sync baseline, so
      // auto-pull will not treat these bookmarks as local divergence.
      ...(version != null
        ? {
            lastPulledVersion: version,
            lastPulledHash: hashTree(tree),
            lastPulledProfileId: cfg.profileId,
          }
        : {}),
    });
    return { ok: true, counts, profile: data.profile || null, version, warnings };
  });
}

// ---------------------------------------------------------------------------
// Pull (manual + auto). Auto-pull is gated so it can never destroy local
// edits: first-pull gate, unsafe items, unchanged version, and local
// divergence all skip it. Manual pull always runs after popup confirm,
// except unsafe local items, which are refused outright.
// ---------------------------------------------------------------------------

async function handlePull({ auto = false, force = false, notify = false } = {}) {
  return withOpLock(auto ? 'auto-pull' : 'pull', async () => {
    const cfg = await loadState();
    if (!cfg.profileId) {
      if (auto) { await setAutoStatus('Skipped: no profile selected.'); return { ok: true, skipped: true }; }
      throw codedError('Select a browser profile first.', 'NO_PROFILE');
    }

    const current = await readNativeBookmarksTree();
    const localCounts = countTree(current.tree);
    const hasPushedThisProfile = Boolean(cfg.pushedProfiles[cfg.profileId]);
    const firstPullGate = !cfg.originalBackupTree && !hasPushedThisProfile;

    if (current.unsafe.total > 0) {
      const message = unsafeRefusalMessage(current.unsafe);
      if (auto) { await setAutoStatus(`Skipped: ${message}`); return { ok: true, skipped: true }; }
      throw codedError(message, 'UNSAFE_LOCAL_ITEMS', { unsafe: current.unsafe });
    }

    if (firstPullGate) {
      if (auto) {
        await setAutoStatus('Skipped: no original backup and no successful push for this profile yet. Push first, or pull manually once.');
        return { ok: true, skipped: true };
      }
      if (!force) {
        throw codedError(
          'First pull for this profile: there is no local original backup and you have never pushed ' +
          'this browser\'s bookmarks to the server. Pulling now replaces your current bookmarks bar, ' +
          'other, mobile, and menu bookmarks. Push first to back them up, or confirm to pull anyway ' +
          '(a local original backup will be saved before replacing).',
          'NEEDS_CONFIRM'
        );
      }
    }

    if (auto && cfg.lastPulledProfileId !== cfg.profileId) {
      await setAutoStatus('Skipped: no sync baseline for the selected profile yet. Pull or push manually once to establish one.');
      return { ok: true, skipped: true };
    }

    const data = await apiFetch(cfg, `/api/profiles/${encodeURIComponent(cfg.profileId)}/sync/pull`);
    const incomingTree = data.tree || { bar: [], other: [], mobile: [], menu: [] };
    const incomingCounts = countTree(incomingTree);
    const version = data.version ?? null;
    const servedProfileName = data.servedProfileName || data.profile?.name || '';

    if (auto) {
      if (version != null && cfg.lastPulledVersion != null && version === cfg.lastPulledVersion) {
        await setAutoStatus(`Skipped: server version ${version} unchanged since last sync.`);
        return { ok: true, skipped: true, version };
      }
      if (cfg.lastPulledHash && hashTree(current.tree) !== cfg.lastPulledHash) {
        await setAutoStatus('Skipped: local bookmarks changed since the last sync (local divergence). Auto-pull never overwrites local edits; pull or push manually.');
        return { ok: true, skipped: true, version };
      }
      if (incomingCounts.bookmarks === 0 && localCounts.bookmarks > 0) {
        await setAutoStatus('Skipped: server profile is empty but local bookmarks are not. Refusing to auto-empty this browser.');
        return { ok: true, skipped: true, version };
      }
    } else if (incomingCounts.bookmarks === 0 && localCounts.bookmarks > 0 && !force) {
      throw codedError(
        `The server profile "${servedProfileName || cfg.profileId}" contains 0 bookmarks, but this browser has ` +
        `${localCounts.bookmarks}. Pulling would empty your bookmarks. Confirm again only if that is intended.`,
        'EMPTY_TREE',
        { servedProfileName }
      );
    }

    // Backups BEFORE replacing: original is write-once, pre-pull rolls.
    await ensureOriginalBackup(cfg, current.tree);
    await snapshotPrePull(current.tree);

    const result = await replaceNativeBookmarksTree(incomingTree, {
      allowUnsafeUrls: false,
      rollbackTree: current.tree,
    });

    // Baseline = what is actually in the browser now (accounts for skipped
    // items and menu/mobile merging into Other on browsers without those
    // roots), so divergence detection compares like with like.
    const after = await readNativeBookmarksTree();
    await api.storage.local.set({
      lastSyncAt: Date.now(),
      lastAction: `Replaced bookmarks from "${servedProfileName}" (${result.created} bookmarks created` +
        `${result.skipped.length ? `, ${result.skipped.length} skipped` : ''})`,
      lastServedProfileName: servedProfileName,
      lastPulledVersion: version,
      lastPulledHash: hashTree(after.tree),
      lastPulledProfileId: cfg.profileId,
      ...(auto ? { lastAutoStatus: `Pulled version ${version ?? '?'} from "${servedProfileName}".`, lastAutoAt: Date.now() } : {}),
    });

    // Best-effort completion report; the pull already succeeded locally.
    try {
      await apiFetch(cfg, `/api/profiles/${encodeURIComponent(cfg.profileId)}/sync/pull-complete`, {
        method: 'POST',
        body: { version, created: result.created, skipped: result.skipped.length },
      });
    } catch (err) {
      console.warn('pull-complete report failed (ignored):', err?.message || err);
    }

    if (notify) {
      await notifyUser(
        'MarkBridge Synced',
        `Updated native bookmarks from "${servedProfileName}" (${result.created} bookmarks).`
      );
    }
    return {
      ok: true,
      created: result.created,
      createdFolders: result.createdFolders,
      skipped: result.skipped,
      warnings: result.warnings,
      counts: result.counts,
      incomingCounts,
      version,
      servedProfileId: data.servedProfileId || null,
      servedProfileName,
    };
  });
}

// ---------------------------------------------------------------------------
// Restore from a local backup slot ('original' | 'prePull')
// ---------------------------------------------------------------------------

async function handleLocalRestore({ kind = 'prePull' } = {}) {
  return withOpLock('restore', async () => {
    const cfg = await loadState();
    const targetTree = kind === 'original' ? cfg.originalBackupTree : cfg.prePullBackupTree;
    if (!targetTree) {
      throw codedError(
        kind === 'original'
          ? 'No original backup saved yet. It is created automatically before your first push or pull.'
          : 'No pre-pull backup saved yet. It is created automatically before every pull or restore.',
        'NO_BACKUP'
      );
    }

    const current = await readNativeBookmarksTree();
    // Snapshot current state first so this restore is itself undoable
    // (restoring the pre-pull slot swaps current <-> pre-pull).
    await ensureOriginalBackup(cfg, current.tree);
    await snapshotPrePull(current.tree);

    const result = await replaceNativeBookmarksTree(targetTree, {
      allowUnsafeUrls: true, // local backups may legitimately hold bookmarklets
      rollbackTree: current.tree,
    });

    const label = kind === 'original' ? 'original backup' : 'pre-pull backup';
    await api.storage.local.set({
      lastSyncAt: Date.now(),
      lastAction: `Restored ${label} (${result.created} bookmarks created` +
        `${result.skipped.length ? `, ${result.skipped.length} skipped` : ''})`,
    });
    // Deliberately do NOT update the sync baseline: restored state diverges
    // from the server, and auto-pull must keep skipping until a manual
    // pull/push re-establishes the baseline.
    return {
      ok: true,
      kind,
      created: result.created,
      createdFolders: result.createdFolders,
      skipped: result.skipped,
      warnings: result.warnings,
      counts: result.counts,
    };
  });
}

// ---------------------------------------------------------------------------
// Status / config messages. GET_STATUS returns booleans and counts for the
// backup slots, never the whole trees.
// ---------------------------------------------------------------------------

async function handleGetStatus() {
  const cfg = await loadState();
  const { tree, unsafe } = await readNativeBookmarksTree();
  const backupSummary = (backupTree, at) => ({
    exists: Boolean(backupTree),
    at: at || null,
    counts: backupTree ? countTree(backupTree) : null,
  });
  return {
    ok: true,
    config: {
      serverUrl: cfg.serverUrl,
      serverToken: cfg.serverToken,
      hasToken: Boolean(cfg.serverToken),
      profileId: cfg.profileId,
      autoSync: Boolean(cfg.autoSync),
      autoIntervalMinutes: cfg.autoIntervalMinutes,
      lastSyncAt: cfg.lastSyncAt,
      lastAction: cfg.lastAction,
      lastServedProfileName: cfg.lastServedProfileName,
      lastAutoStatus: cfg.lastAutoStatus,
      lastAutoAt: cfg.lastAutoAt,
      lastPulledVersion: cfg.lastPulledVersion,
      lastPulledProfileId: cfg.lastPulledProfileId,
      hasPushedCurrentProfile: Boolean(cfg.profileId && cfg.pushedProfiles[cfg.profileId]),
      originalBackup: backupSummary(cfg.originalBackupTree, cfg.originalBackupAt),
      prePullBackup: backupSummary(cfg.prePullBackupTree, cfg.prePullBackupAt),
    },
    localCounts: countTree(tree),
    localRootCounts: countTreeByRoot(tree),
    unsafe: { bookmarklets: unsafe.bookmarklets, separators: unsafe.separators, total: unsafe.total },
    opInFlight,
  };
}

const CONFIG_WHITELIST = ['serverUrl', 'serverToken', 'profileId', 'autoSync', 'autoIntervalMinutes'];

async function handleSaveConfig(patch) {
  const clean = {};
  for (const key of CONFIG_WHITELIST) {
    if (patch && Object.prototype.hasOwnProperty.call(patch, key)) clean[key] = patch[key];
  }
  if ('serverUrl' in clean) clean.serverUrl = validateServerUrl(clean.serverUrl);
  if ('serverToken' in clean) clean.serverToken = String(clean.serverToken || '').trim();
  if ('profileId' in clean) clean.profileId = String(clean.profileId || '');
  if ('autoSync' in clean) clean.autoSync = Boolean(clean.autoSync);
  if ('autoIntervalMinutes' in clean) {
    clean.autoIntervalMinutes = Math.max(1, Number(clean.autoIntervalMinutes) || 15);
  }
  await api.storage.local.set(clean);
  await syncAlarmSchedule();
  const status = await handleGetStatus();
  return { ok: true, config: status.config };
}

// Register all listeners synchronously at top level
api.runtime.onInstalled.addListener(async () => {
  try { await syncAlarmSchedule(); } catch (err) { console.warn('Alarm setup failed:', err); }
});
if (api.runtime.onStartup) {
  api.runtime.onStartup.addListener(async () => {
    try { await syncAlarmSchedule(); } catch (err) { console.warn('Alarm setup failed:', err); }
  });
}

api.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  try {
    await handlePull({ auto: true });
  } catch (err) {
    await setAutoStatus(`Auto-pull failed: ${err?.message || err}`);
  }
});

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case 'GET_STATUS':
          sendResponse(await handleGetStatus());
          return;
        case 'SAVE_CONFIG':
          sendResponse(await handleSaveConfig(message.patch || {}));
          return;
        case 'PUSH_BOOKMARKS':
          sendResponse(await handlePush({ force: Boolean(message.force) }));
          return;
        case 'PULL_AND_REPLACE':
          sendResponse(await handlePull({ force: Boolean(message.force), notify: true }));
          return;
        case 'RESTORE_LOCAL_BACKUP':
          sendResponse(await handleLocalRestore({ kind: message.kind === 'original' ? 'original' : 'prePull' }));
          return;
        default:
          sendResponse({ ok: false, error: 'Unknown message type.', code: 'UNKNOWN_MESSAGE' });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err?.message || String(err),
        code: err?.code || 'ERROR',
        ...(err?.currentVersion !== undefined ? { currentVersion: err.currentVersion } : {}),
        ...(err?.unsafe ? { unsafe: { bookmarklets: err.unsafe.bookmarklets, separators: err.unsafe.separators, total: err.unsafe.total } } : {}),
      });
    }
  })();
  return true;
});

// Re-exported for potential reuse/testing; harmless in the worker.
export { findUnsafeItems };
