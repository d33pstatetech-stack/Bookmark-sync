import {
  api,
  countTree,
  readNativeBookmarksTree,
  replaceNativeBookmarksTree,
} from './lib/sync-core.js';

const ALARM_NAME = 'markbridge-auto-sync';

async function getConfig() {
  const stored = await api.storage.local.get({
    serverUrl: 'http://localhost:3847',
    profileId: '',
    autoSync: false,
    autoIntervalMinutes: 15,
    lastSyncAt: null,
    lastServedProfileName: '',
    lastAction: '',
    localBackupTree: null,
    localBackupAt: null,
  });
  stored.serverUrl = (stored.serverUrl || 'http://localhost:3847').replace(/\/+$/, '');
  return stored;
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
  const cfg = await getConfig();
  await api.alarms.clear(ALARM_NAME);
  if (cfg.autoSync && cfg.profileId) {
    const period = Math.max(1, Number(cfg.autoIntervalMinutes) || 15);
    await api.alarms.create(ALARM_NAME, { periodInMinutes: period });
  }
}

async function handlePush() {
  const cfg = await getConfig();
  if (!cfg.profileId) throw new Error('Select a browser profile first.');

  const { tree } = await readNativeBookmarksTree();
  // Save local safety snapshot if we don't have one yet
  if (!cfg.localBackupTree) {
    await api.storage.local.set({
      localBackupTree: tree,
      localBackupAt: Date.now(),
    });
  }

  const res = await fetch(`${cfg.serverUrl}/api/profiles/${encodeURIComponent(cfg.profileId)}/sync/push`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-MarkBridge-Source': 'extension',
    },
    body: JSON.stringify({ tree, source: 'extension' }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `Push failed (${res.status})`);

  const counts = countTree(tree);
  await api.storage.local.set({
    lastSyncAt: Date.now(),
    lastAction: `Pushed ${counts.bookmarks} bookmarks`,
    lastServedProfileName: data.profile?.name || '',
  });
  return { ok: true, counts, profile: data.profile };
}

async function handlePull({ notify = false } = {}) {
  const cfg = await getConfig();
  if (!cfg.profileId) throw new Error('Select a browser profile first.');

  // Always preserve a local backup of current native bar before replacing it
  const current = await readNativeBookmarksTree();
  await api.storage.local.set({
    localBackupTree: current.tree,
    localBackupAt: Date.now(),
  });

  const res = await fetch(`${cfg.serverUrl}/api/profiles/${encodeURIComponent(cfg.profileId)}/sync/pull`, {
    headers: { 'X-MarkBridge-Source': 'extension' },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `Pull failed (${res.status})`);

  const counts = await replaceNativeBookmarksTree(data.tree);
  await api.storage.local.set({
    lastSyncAt: Date.now(),
    lastAction: `Replaced bar with "${data.servedProfileName}" (${counts.bookmarks} bookmarks)`,
    lastServedProfileName: data.servedProfileName || '',
  });

  if (notify) {
    await notifyUser(
      'MarkBridge Synced',
      `Updated native bookmarks bar from "${data.servedProfileName}" (${counts.bookmarks} bookmarks).`
    );
  }
  return { ok: true, counts, servedProfileName: data.servedProfileName };
}

async function handleLocalRestore() {
  const cfg = await getConfig();
  if (!cfg.localBackupTree) {
    throw new Error('No local emergency backup saved yet.');
  }
  const counts = await replaceNativeBookmarksTree(cfg.localBackupTree);
  await api.storage.local.set({
    lastSyncAt: Date.now(),
    lastAction: `Restored local backup (${counts.bookmarks} bookmarks)`,
  });
  return { ok: true, counts };
}

// Register all listeners synchronously at top level
api.runtime.onInstalled.addListener(async () => {
  await syncAlarmSchedule();
});

api.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  try {
    await handlePull({ notify: false });
  } catch (err) {
    console.warn('Auto-sync pull failed:', err);
  }
});

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (message?.type === 'GET_STATUS') {
        const cfg = await getConfig();
        const { tree } = await readNativeBookmarksTree();
        sendResponse({ ok: true, config: cfg, localCounts: countTree(tree) });
        return;
      }
      if (message?.type === 'SAVE_CONFIG') {
        await api.storage.local.set(message.patch || {});
        await syncAlarmSchedule();
        sendResponse({ ok: true, config: await getConfig() });
        return;
      }
      if (message?.type === 'PUSH_BOOKMARKS') {
        sendResponse(await handlePush());
        return;
      }
      if (message?.type === 'PULL_AND_REPLACE') {
        sendResponse(await handlePull({ notify: true }));
        return;
      }
      if (message?.type === 'RESTORE_LOCAL_BACKUP') {
        sendResponse(await handleLocalRestore());
        return;
      }
      sendResponse({ ok: false, error: 'Unknown message type.' });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
