import { deriveVaultSecrets, normalizeVaultName } from './crypto.js';
import {
  DirectoryStorageDriver,
  VaultStore,
  buildZipBlob,
  createBrowserStorageDriver,
  normalizeFolderPath
} from './storage.js';
import { generateThumbnail } from './thumbnails.js';
import { RemoteClientSession, VaultHostSession } from './webrtc.js';

const STORAGE_KEYS = {
  VAULT_CONFIG: 'pocketcloud:vault-config:v1',
  SAVED_VAULTS: 'pocketcloud:saved-vaults:v1',
  NET_CONFIG: 'pocketcloud:net-config:v1',
  LAST_MODE: 'pocketcloud:last-mode:v1'
};

const el = (id) => document.getElementById(id);

const state = {
  mode: 'remote',
  vaultStore: null,
  vaultSession: null,
  remoteSession: null,
  currentFolder: '/',
  remoteListing: null,
  viewMode: 'grid',
  searchQuery: '',
  previewContext: null, // { source: 'remote' | 'local', item }
  wakeLock: null,
  clockTimer: null,
  logs: []
};

function showToast(message) {
  const toast = el('toast');
  toast.textContent = message;
  toast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => toast.classList.add('hidden'), 3200);
}

function setGlobalStatus(dotState, text) {
  const dot = el('globalStatusDot');
  dot.className = `dot ${dotState || ''}`.trim();
  el('globalStatusText').textContent = text;
}

function formatBytes(bytes) {
  if (bytes == null || Number.isNaN(bytes)) return '0 B';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function fileExtensionBadge(name, mimeType) {
  const ext = String(name || '').split('.').pop();
  if (ext && ext !== name && ext.length <= 5) return ext.toUpperCase();
  if (mimeType?.startsWith('image/')) return 'IMG';
  if (mimeType?.startsWith('video/')) return 'VID';
  if (mimeType?.startsWith('audio/')) return 'AUD';
  return 'FILE';
}

function readJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors on localStorage
  }
}

function getNetConfig() {
  return readJsonStorage(STORAGE_KEYS.NET_CONFIG, {});
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function appendVaultLog(msg) {
  const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  state.logs.unshift(`[${time}] ${msg}`);
  if (state.logs.length > 50) state.logs.pop();
  el('vaultLogBox').textContent = state.logs.join('\n');
}

function switchMode(mode) {
  state.mode = mode === 'vault' ? 'vault' : 'remote';
  writeJsonStorage(STORAGE_KEYS.LAST_MODE, state.mode);
  el('tabRemote').classList.toggle('active', state.mode === 'remote');
  el('tabVault').classList.toggle('active', state.mode === 'vault');
  el('remoteView').classList.toggle('hidden', state.mode !== 'remote');
  el('vaultView').classList.toggle('hidden', state.mode !== 'vault');
  if (state.mode === 'vault') {
    refreshLocalVaultUI();
  }
}

/* ---------------- HOME VAULT MODE ---------------- */

async function ensureVaultStore() {
  if (!state.vaultStore) {
    const driver = await createBrowserStorageDriver();
    state.vaultStore = new VaultStore(driver);
    await state.vaultStore.init();
  }
  return state.vaultStore;
}

async function refreshLocalVaultUI() {
  const store = await ensureVaultStore();
  const listing = await store.list('/');
  const allItems = await store.getAllItems();
  const stats = listing.storageStats;

  el('vaultFileCount').textContent = String(stats.fileCount);
  const quotaText = stats.browserQuota ? ` / ${formatBytes(stats.browserQuota)}` : '';
  el('vaultStorageUsed').textContent = `${formatBytes(stats.vaultBytes)}${quotaText}`;
  el('vaultDriverLabel').textContent = `${stats.driver.toUpperCase()}${stats.persisted ? ' (Persisted)' : ''}`;
  el('screensaverMeta').textContent = `${stats.fileCount} files • ${formatBytes(stats.vaultBytes)} used`;

  const pct = stats.browserQuota ? Math.min(100, Math.round((stats.vaultBytes / stats.browserQuota) * 100)) : 0;
  el('vaultStorageBar').style.width = `${pct}%`;

  renderFileCollection({
    container: el('vaultLocalFiles'),
    items: allItems.sort((a, b) => b.createdAt - a.createdAt),
    viewMode: 'list',
    onSelect: (item) => openPreviewModal('local', item)
  });
}

async function startHomeVault() {
  const vaultName = el('vaultNameInput').value;
  const password = el('vaultPasswordInput').value;
  const deviceName = el('vaultDeviceNameInput').value.trim() || detectDeviceLabel();
  const autoStart = el('vaultAutoStartCheck').checked;

  try {
    const netConfig = getNetConfig();
    const { normalizedName, peerId, authKeyBytes, relayKeyBytes } = await deriveVaultSecrets(vaultName, password);
    writeJsonStorage(STORAGE_KEYS.VAULT_CONFIG, {
      vaultName: normalizedName,
      password: autoStart ? password : '',
      deviceName,
      autoStart
    });

    const store = await ensureVaultStore();
    if (state.remoteSession) {
      disconnectRemoteVault();
    }
    if (state.vaultSession) {
      state.vaultSession.stop();
    }

    state.vaultSession = new VaultHostSession({
      peerId,
      authKeyBytes,
      relayKeyBytes,
      enableRelay: netConfig.enableRelay !== false,
      vaultLabel: normalizedName,
      deviceName,
      vaultStore: store,
      netConfig,
      onStatus: ({ state: s, message, activeClients }) => {
        setGlobalStatus(s, s === 'online' ? `Vault Online (${activeClients} connected)` : message);
        el('vaultStateLabel').textContent =
          s === 'online' ? `Online (${activeClients} client${activeClients === 1 ? '' : 's'})` : message;
        el('screensaverStatus').textContent = s === 'online' ? `Vault Online • ${normalizedName}` : message;
      },
      onLog: appendVaultLog,
      onVaultChange: () => refreshLocalVaultUI()
    });

    state.vaultSession.onScreenStateChange = (active) => {
      el('shareScreenBtn').classList.toggle('hidden', active);
      el('stopScreenBtn').classList.toggle('hidden', !active);
    };

    state.vaultSession.start();
    el('startVaultBtn').classList.add('hidden');
    el('stopVaultBtn').classList.remove('hidden');
    el('dimScreenBtn').classList.remove('hidden');
    el('shareScreenBtn').classList.remove('hidden');
    el('stopScreenBtn').classList.add('hidden');
    await requestWakeLock();
    await refreshLocalVaultUI();
  } catch (err) {
    showToast(err.message);
  }
}

function stopHomeVault() {
  if (state.vaultSession) {
    state.vaultSession.stop();
    state.vaultSession = null;
  }
  releaseWakeLock();
  el('vaultStateLabel').textContent = 'Stopped';
  el('startVaultBtn').classList.remove('hidden');
  el('stopVaultBtn').classList.add('hidden');
  el('dimScreenBtn').classList.add('hidden');
  el('shareScreenBtn').classList.add('hidden');
  el('stopScreenBtn').classList.add('hidden');
  setGlobalStatus('', 'Ready');
}

async function startDeviceScreenShare() {
  if (!state.vaultSession) {
    showToast('Start Home Vault first');
    return;
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    showToast('ScreenTime in browser requires iOS 18+ Safari or a Desktop browser.');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 10, max: 15 }, width: { max: 1280 } },
      audio: false
    });
    state.vaultSession.startScreenShare(stream);
    showToast('ScreenTime started — helper can now view your screen');
  } catch (err) {
    if (err?.name === 'AbortError' || err?.name === 'NotAllowedError') {
      showToast('ScreenTime permission cancelled or denied.');
    } else {
      showToast('ScreenTime is not supported on this mobile browser (Android Chrome blocks getDisplayMedia; use iOS 18+ Safari or Desktop).');
    }
  }
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    state.wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    // WakeLock may require direct user gesture or newer iOS/Android
  }
}

function releaseWakeLock() {
  if (state.wakeLock) {
    state.wakeLock.release().catch(() => {});
    state.wakeLock = null;
  }
}

function enterScreensaver() {
  requestWakeLock();
  const overlay = el('screensaverOverlay');
  overlay.classList.remove('hidden');
  const tick = () => {
    el('screensaverClock').textContent = new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit'
    });
  };
  tick();
  clearInterval(state.clockTimer);
  state.clockTimer = setInterval(tick, 15_000);
}

function exitScreensaver() {
  el('screensaverOverlay').classList.add('hidden');
  clearInterval(state.clockTimer);
}

async function linkLocalDirectory() {
  if (typeof window.showDirectoryPicker !== 'function') {
    showToast('Folder linking is not supported on this browser; use Share Photos / Add Files.');
    return;
  }
  try {
    const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    const driver = new DirectoryStorageDriver(dirHandle);
    state.vaultStore = new VaultStore(driver);
    await state.vaultStore.init();
    if (state.vaultSession) {
      state.vaultSession.vaultStore = state.vaultStore;
      state.vaultSession.notifyClientsUpdated();
    }
    appendVaultLog(`Linked local folder: ${dirHandle.name}`);
    await refreshLocalVaultUI();
    showToast(`Linked folder "${dirHandle.name}"`);
  } catch (err) {
    if (err?.name !== 'AbortError') {
      showToast(err.message || 'Could not access folder');
    }
  }
}

async function shareVaultLink(targetMode) {
  const rawName = el('vaultNameInput').value;
  const vaultName = normalizeVaultName(rawName);
  if (!vaultName) {
    showToast('Enter a Vault Name first');
    el('vaultNameInput').focus();
    return;
  }
  const baseUrl = `${window.location.origin}${window.location.pathname}`;
  const shareUrl = `${baseUrl}#mode=${targetMode}&vault=${encodeURIComponent(vaultName)}`;
  const title =
    targetMode === 'remote'
      ? `PocketCloud — Connect to ${vaultName}`
      : `PocketCloud — Setup ${vaultName}`;

  if (navigator.share) {
    try {
      await navigator.share({ title, url: shareUrl });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }

  try {
    await navigator.clipboard.writeText(shareUrl);
    showToast('Link copied! Send it to your other device.');
  } catch {
    prompt('Copy this link:', shareUrl);
  }
}

async function handleLocalVaultUploads(files) {
  if (!files || files.length === 0) return;
  const store = await ensureVaultStore();
  for (const file of files) {
    const thumbnail = await generateThumbnail(file);
    await store.putFile({
      name: file.name,
      folder: '/',
      mimeType: file.type || 'application/octet-stream',
      size: file.size,
      data: file,
      thumbnail
    });
    appendVaultLog(`Added local file: ${file.name}`);
  }
  await refreshLocalVaultUI();
  state.vaultSession?.notifyClientsUpdated();
  showToast(`Saved ${files.length} file(s) to Home Vault`);
}

async function exportVaultAsZip() {
  const store = await ensureVaultStore();
  const items = await store.getAllItems();
  if (items.length === 0) {
    showToast('Vault is empty');
    return;
  }
  showToast('Preparing ZIP backup...');
  const entries = [];
  for (const item of items) {
    const res = await store.getFile(item.id);
    if (!res) continue;
    const bytes = new Uint8Array(await res.blob.arrayBuffer());
    const folderPrefix = item.folder === '/' ? '' : `${item.folder.replace(/^\/+/, '')}/`;
    entries.push({ path: `${folderPrefix}${item.name}`, bytes });
  }
  const zipBlob = buildZipBlob(entries);
  triggerDownload(zipBlob, `pocketcloud-backup-${new Date().toISOString().slice(0, 10)}.zip`);
}

/* ---------------- REMOTE CLIENT MODE ---------------- */

function renderSavedVaults() {
  const list = readJsonStorage(STORAGE_KEYS.SAVED_VAULTS, []);
  const container = el('savedVaultsList');
  container.innerHTML = '';
  if (!list.length) {
    container.classList.add('hidden');
    return;
  }
  container.classList.remove('hidden');

  for (const entry of list) {
    const chip = document.createElement('div');
    chip.className = 'vault-chip';

    const label = document.createElement('span');
    label.textContent = entry.vaultName;
    chip.appendChild(label);

    const remove = document.createElement('span');
    remove.className = 'remove-chip';
    remove.textContent = '×';
    remove.title = 'Remove shortcut';
    remove.addEventListener('click', (e) => {
      e.stopPropagation();
      const updated = readJsonStorage(STORAGE_KEYS.SAVED_VAULTS, []).filter(
        (v) => v.vaultName !== entry.vaultName
      );
      writeJsonStorage(STORAGE_KEYS.SAVED_VAULTS, updated);
      renderSavedVaults();
    });
    chip.appendChild(remove);

    chip.addEventListener('click', () => {
      el('remoteVaultName').value = entry.vaultName;
      el('remotePassword').value = entry.password || '';
      if (entry.password) {
        connectToRemoteVault();
      } else {
        el('remotePassword').focus();
      }
    });

    container.appendChild(chip);
  }
}

function saveVaultShortcut(vaultName, password) {
  const list = readJsonStorage(STORAGE_KEYS.SAVED_VAULTS, []).filter((v) => v.vaultName !== vaultName);
  list.unshift({ vaultName, password });
  writeJsonStorage(STORAGE_KEYS.SAVED_VAULTS, list.slice(0, 6));
  renderSavedVaults();
}

async function connectToRemoteVault() {
  const vaultName = el('remoteVaultName').value;
  const password = el('remotePassword').value;
  const remember = el('rememberVaultCheck').checked;

  const btn = el('connectVaultBtn');
  const errBox = el('remoteConnectError');
  errBox.classList.add('hidden');
  errBox.textContent = '';
  btn.disabled = true;
  btn.textContent = 'Connecting...';

  try {
    const netConfig = getNetConfig();
    const { normalizedName, peerId, authKeyBytes, relayKeyBytes } = await deriveVaultSecrets(vaultName, password);
    if (state.vaultSession?.peerId === peerId) {
      stopHomeVault();
    }
    if (state.remoteSession) {
      state.remoteSession.disconnect();
    }

    state.remoteSession = new RemoteClientSession({
      targetPeerId: peerId,
      authKeyBytes,
      relayKeyBytes,
      enableRelay: netConfig.enableRelay !== false,
      clientName: detectDeviceLabel(),
      netConfig,
      onVaultUpdated: () => {
        refreshRemoteFolder(state.currentFolder).catch(() => {});
      },
      onScreenStream: (stream) => {
        const video = el('remoteScreenVideo');
        const img = el('remoteScreenImg');
        img.classList.add('hidden');
        img.removeAttribute('src');
        video.srcObject = stream;
        video.classList.remove('hidden');
        video.play().catch(() => {});
        el('remoteScreenMode').textContent = 'ScreenTime • Direct P2P';
        el('remoteScreenCard').classList.remove('hidden');
      },
      onScreenFrame: (dataUrl) => {
        const video = el('remoteScreenVideo');
        const img = el('remoteScreenImg');
        video.classList.add('hidden');
        video.srcObject = null;
        img.src = dataUrl;
        img.classList.remove('hidden');
        el('remoteScreenMode').textContent = 'ScreenTime • Encrypted Relay';
        el('remoteScreenCard').classList.remove('hidden');
      },
      onScreenStop: (reason) => {
        hideRemoteScreenMirror();
        showToast(
          reason === 'ended'
            ? 'ScreenTime stopped (device minimized browser or ended broadcast)'
            : 'Device stopped ScreenTime'
        );
      },
      onStatus: ({ state: s, message, storageStats, latencyMs }) => {
        setGlobalStatus(s === 'connected' ? 'connected' : s, message || s);
        if (storageStats) {
          updateRemoteStatsLabel(storageStats, latencyMs);
        }
        if (s === 'disconnected' && !el('remoteBrowserArea').classList.contains('hidden')) {
          showToast('Disconnected from Home Vault');
        }
      }
    });

    const authInfo = await state.remoteSession.connect();
    if (remember) {
      saveVaultShortcut(normalizedName, password);
    }

    const modeBadge = authInfo.transport === 'relay' ? ' • Encrypted Relay' : ' • Direct P2P';
    el('connectedVaultTitle').textContent = `${authInfo.deviceName} (${authInfo.vaultLabel})${modeBadge}`;
    updateRemoteStatsLabel(authInfo.storageStats);
    el('remoteConnectCard').classList.add('hidden');
    el('remoteBrowserArea').classList.remove('hidden');

    state.currentFolder = '/';
    await refreshRemoteFolder('/');
    showToast(`Connected to ${authInfo.deviceName}`);
  } catch (err) {
    const msg = err.message || 'Failed to connect';
    errBox.textContent = msg;
    errBox.classList.remove('hidden');
    showToast(msg);
    setGlobalStatus('error', 'Connection failed');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Connect to Vault';
  }
}

function hideRemoteScreenMirror() {
  const video = el('remoteScreenVideo');
  const img = el('remoteScreenImg');
  video.srcObject = null;
  video.classList.add('hidden');
  img.removeAttribute('src');
  img.classList.add('hidden');
  el('remoteScreenCard').classList.add('hidden');
}

function disconnectRemoteVault() {
  if (state.remoteSession) {
    state.remoteSession.disconnect();
    state.remoteSession = null;
  }
  hideRemoteScreenMirror();
  state.remoteListing = null;
  el('remoteBrowserArea').classList.add('hidden');
  el('remoteConnectCard').classList.remove('hidden');
  setGlobalStatus('', 'Ready');
}

function updateRemoteStatsLabel(stats, latencyMs) {
  if (!stats) return;
  const quota = stats.browserQuota ? ` / ${formatBytes(stats.browserQuota)}` : '';
  const ping = typeof latencyMs === 'number' ? ` • ${latencyMs}ms` : '';
  el('connectedVaultStats').textContent = `${stats.fileCount} files • ${formatBytes(stats.vaultBytes)}${quota}${ping}`;
}

async function refreshRemoteFolder(folder = state.currentFolder) {
  if (!state.remoteSession) return;
  const target = normalizeFolderPath(folder);
  state.currentFolder = target;
  const listing = await state.remoteSession.listFiles(target);
  state.remoteListing = listing;
  updateRemoteStatsLabel(listing.storageStats);
  renderRemoteBrowser();
}

function renderRemoteBrowser() {
  const listing = state.remoteListing;
  if (!listing) return;

  // Breadcrumbs
  const crumbs = el('remoteBreadcrumbs');
  crumbs.innerHTML = '';
  const parts = listing.folder.split('/').filter(Boolean);

  const rootBtn = document.createElement('button');
  rootBtn.className = 'crumb-btn';
  rootBtn.textContent = 'Home';
  rootBtn.addEventListener('click', () => refreshRemoteFolder('/'));
  crumbs.appendChild(rootBtn);

  let built = '';
  for (const part of parts) {
    built += `/${part}`;
    const sep = document.createElement('span');
    sep.textContent = '/';
    sep.style.color = 'var(--muted)';
    crumbs.appendChild(sep);

    const pathSnapshot = built;
    const btn = document.createElement('button');
    btn.className = 'crumb-btn';
    btn.textContent = part;
    btn.addEventListener('click', () => refreshRemoteFolder(pathSnapshot));
    crumbs.appendChild(btn);
  }

  // Child folders
  const folderRow = el('remoteFolders');
  folderRow.innerHTML = '';
  if (listing.folders.length > 0) {
    folderRow.classList.remove('hidden');
    for (const folderPath of listing.folders) {
      const folderName = folderPath.split('/').pop();
      const pill = document.createElement('button');
      pill.className = 'folder-pill';
      pill.type = 'button';
      pill.textContent = `📁 ${folderName}`;
      pill.addEventListener('click', () => refreshRemoteFolder(folderPath));
      folderRow.appendChild(pill);
    }
  } else {
    folderRow.classList.add('hidden');
  }

  const query = state.searchQuery.trim().toLowerCase();
  const filtered = query
    ? listing.items.filter((it) => it.name.toLowerCase().includes(query))
    : listing.items;

  renderFileCollection({
    container: el('remoteFilesContainer'),
    items: filtered,
    viewMode: state.viewMode,
    onSelect: (item) => openPreviewModal('remote', item)
  });
}

function renderFileCollection({ container, items, viewMode, onSelect }) {
  container.innerHTML = '';
  if (!items || items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No files in this folder yet. Drop or upload photos, videos, or documents above.';
    container.appendChild(empty);
    return;
  }

  if (viewMode === 'list') {
    const list = document.createElement('div');
    list.className = 'files-list';
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'file-list-row';

      const left = document.createElement('div');
      left.style.minWidth = '0';
      const title = document.createElement('div');
      title.className = 'file-name';
      title.textContent = item.name;
      const sub = document.createElement('div');
      sub.className = 'file-sub';
      sub.textContent = `${item.folder} • ${formatBytes(item.size)} • ${formatDate(item.createdAt)}`;
      left.appendChild(title);
      left.appendChild(sub);

      const badge = document.createElement('span');
      badge.className = 'file-badge';
      badge.textContent = fileExtensionBadge(item.name, item.mimeType);

      row.appendChild(left);
      row.appendChild(badge);
      row.addEventListener('click', () => onSelect(item));
      list.appendChild(row);
    }
    container.appendChild(list);
    return;
  }

  const grid = document.createElement('div');
  grid.className = 'files-grid';
  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'file-card';

    const thumb = document.createElement('div');
    thumb.className = 'file-thumb';
    if (item.thumbnail) {
      const img = document.createElement('img');
      img.src = item.thumbnail;
      img.alt = item.name;
      img.loading = 'lazy';
      thumb.appendChild(img);
    } else {
      const badge = document.createElement('span');
      badge.className = 'file-badge';
      badge.textContent = fileExtensionBadge(item.name, item.mimeType);
      thumb.appendChild(badge);
    }

    const meta = document.createElement('div');
    meta.className = 'file-meta';
    const name = document.createElement('div');
    name.className = 'file-name';
    name.textContent = item.name;
    const sub = document.createElement('div');
    sub.className = 'file-sub';
    sub.textContent = `${formatBytes(item.size)} • ${formatDate(item.createdAt)}`;
    meta.appendChild(name);
    meta.appendChild(sub);

    card.appendChild(thumb);
    card.appendChild(meta);
    card.addEventListener('click', () => onSelect(item));
    grid.appendChild(card);
  }
  container.appendChild(grid);
}

async function handleRemoteUploads(fileList) {
  if (!state.remoteSession || !fileList?.length) return;
  const files = Array.from(fileList);
  const queueEl = el('remoteQueue');
  queueEl.classList.remove('hidden');

  for (const file of files) {
    const row = document.createElement('div');
    row.className = 'queue-item';

    const header = document.createElement('div');
    header.className = 'row-wrap';
    header.style.justifyContent = 'space-between';

    const nameEl = document.createElement('span');
    nameEl.textContent = file.name;
    const statusEl = document.createElement('span');
    statusEl.style.color = 'var(--muted)';
    statusEl.textContent = 'Hashing & preparing...';

    header.appendChild(nameEl);
    header.appendChild(statusEl);

    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = 'progress-fill';
    track.appendChild(fill);

    row.appendChild(header);
    row.appendChild(track);
    queueEl.prepend(row);

    try {
      const thumbnail = await generateThumbnail(file);
      await state.remoteSession.uploadFile({
        file,
        folder: state.currentFolder,
        thumbnail,
        onProgress: (sent, total) => {
          const pct = total ? Math.round((sent / total) * 100) : 100;
          fill.style.width = `${pct}%`;
          statusEl.textContent = `${pct}% (${formatBytes(sent)} / ${formatBytes(total)})`;
        }
      });
      fill.style.width = '100%';
      statusEl.style.color = 'var(--ok)';
      statusEl.textContent = 'Verified & saved (safe to delete locally)';
    } catch (err) {
      statusEl.style.color = 'var(--danger)';
      statusEl.textContent = err.message || 'Upload failed';
    }
  }

  await refreshRemoteFolder(state.currentFolder);
}

/* ---------------- PREVIEW MODAL ---------------- */

async function openPreviewModal(source, item) {
  state.previewContext = { source, item, objectUrl: null, blob: null };
  el('previewTitle').textContent = item.name;
  el('previewMeta').textContent = `${formatBytes(item.size)} • SHA-256: ${item.sha256.slice(0, 12)}...`;

  const body = el('previewBody');
  body.innerHTML = '';

  const loading = document.createElement('div');
  loading.className = 'empty-state';
  loading.textContent = source === 'remote' ? 'Streaming from Home Vault...' : 'Loading from device storage...';
  body.appendChild(loading);
  el('previewModal').classList.remove('hidden');

  try {
    let blob;
    if (source === 'local') {
      const store = await ensureVaultStore();
      const res = await store.getFile(item.id);
      if (!res) throw new Error('File missing from storage');
      blob = res.blob;
    } else {
      const res = await state.remoteSession.downloadFile(item.id, (got, total) => {
        const pct = total ? Math.round((got / total) * 100) : 0;
        loading.textContent = `Streaming from Home Vault... ${pct}%`;
      });
      blob = res.blob;
    }

    if (!state.previewContext || state.previewContext.item.id !== item.id) return;
    state.previewContext.blob = blob;
    const url = URL.createObjectURL(blob);
    state.previewContext.objectUrl = url;
    body.innerHTML = '';

    const mime = item.mimeType || '';
    if (mime.startsWith('image/')) {
      const img = document.createElement('img');
      img.src = url;
      img.className = 'preview-media';
      body.appendChild(img);
    } else if (mime.startsWith('video/')) {
      const video = document.createElement('video');
      video.src = url;
      video.controls = true;
      video.playsInline = true;
      video.className = 'preview-media';
      body.appendChild(video);
    } else if (mime.startsWith('audio/')) {
      const audio = document.createElement('audio');
      audio.src = url;
      audio.controls = true;
      audio.style.width = '100%';
      body.appendChild(audio);
    } else if (mime.startsWith('text/') || mime === 'application/json') {
      const pre = document.createElement('pre');
      pre.className = 'log-box';
      pre.style.maxHeight = '45dvh';
      pre.textContent = (await blob.text()).slice(0, 40_000);
      body.appendChild(pre);
    } else {
      const info = document.createElement('div');
      info.className = 'empty-state';
      info.textContent = `Ready to download (${mime || 'binary file'}).`;
      body.appendChild(info);
    }
  } catch (err) {
    body.innerHTML = '';
    const errDiv = document.createElement('div');
    errDiv.className = 'empty-state';
    errDiv.textContent = err.message || 'Could not load preview';
    body.appendChild(errDiv);
  }
}

function closePreviewModal() {
  if (state.previewContext?.objectUrl) {
    URL.revokeObjectURL(state.previewContext.objectUrl);
  }
  state.previewContext = null;
  el('previewBody').innerHTML = '';
  el('previewModal').classList.add('hidden');
}

/* ---------------- SETTINGS & BOOTSTRAP ---------------- */

function loadSettingsIntoForm() {
  const cfg = getNetConfig();
  el('cfgEnableRelay').checked = cfg.enableRelay !== false;
  el('cfgTurnUrl').value = cfg.turnUrl || '';
  el('cfgTurnUser').value = cfg.turnUser || '';
  el('cfgTurnPass').value = cfg.turnPass || '';
  el('cfgPeerHost').value = cfg.peerHost || '';
  el('cfgPeerPort').value = cfg.peerPort || '';
  el('cfgPeerPath').value = cfg.peerPath || '';
}

function detectDeviceLabel() {
  const ua = navigator.userAgent || '';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/Android/i.test(ua)) return 'Android Device';
  if (/Macintosh/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows PC';
  return 'Web Browser';
}

function wireEvents() {
  el('tabRemote').addEventListener('click', () => switchMode('remote'));
  el('tabVault').addEventListener('click', () => switchMode('vault'));

  el('connectVaultBtn').addEventListener('click', connectToRemoteVault);
  el('disconnectVaultBtn').addEventListener('click', disconnectRemoteVault);
  el('remoteRefreshBtn').addEventListener('click', () => refreshRemoteFolder(state.currentFolder));

  el('remoteSearchInput').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderRemoteBrowser();
  });

  el('remoteViewToggleBtn').addEventListener('click', () => {
    state.viewMode = state.viewMode === 'grid' ? 'list' : 'grid';
    el('remoteViewToggleBtn').textContent = state.viewMode === 'grid' ? 'List View' : 'Grid View';
    renderRemoteBrowser();
  });

  el('remoteNewFolderBtn').addEventListener('click', async () => {
    const name = prompt('New folder name:');
    if (!name || !state.remoteSession) return;
    const base = state.currentFolder === '/' ? '' : state.currentFolder;
    await state.remoteSession.createFolder(`${base}/${name}`);
    await refreshRemoteFolder(state.currentFolder);
  });

  el('remoteFileInput').addEventListener('change', (e) => {
    handleRemoteUploads(e.target.files);
    e.target.value = '';
  });

  const dropzone = el('remoteDropzone');
  ['dragenter', 'dragover'].forEach((evt) =>
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    })
  );
  ['dragleave', 'drop'].forEach((evt) =>
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
    })
  );
  dropzone.addEventListener('drop', (e) => handleRemoteUploads(e.dataTransfer?.files));

  // Home Vault controls
  el('shareAccessLinkBtn').addEventListener('click', () => shareVaultLink('remote'));
  el('shareSetupLinkBtn').addEventListener('click', () => shareVaultLink('vault'));
  if (typeof window.showDirectoryPicker === 'function') {
    el('linkFolderBtn').classList.remove('hidden');
    el('linkFolderBtn').addEventListener('click', linkLocalDirectory);
  }
  el('startVaultBtn').addEventListener('click', startHomeVault);
  el('shareScreenBtn').addEventListener('click', startDeviceScreenShare);
  el('stopScreenBtn').addEventListener('click', () => state.vaultSession?.stopScreenShare());
  el('stopVaultBtn').addEventListener('click', stopHomeVault);
  el('remoteScreenHideBtn').addEventListener('click', hideRemoteScreenMirror);
  el('remoteScreenFullscreenBtn').addEventListener('click', () => {
    const stage = el('remoteScreenStage');
    stage.requestFullscreen?.().catch(() => {});
  });
  el('dimScreenBtn').addEventListener('click', enterScreensaver);
  el('screensaverOverlay').addEventListener('click', exitScreensaver);
  el('vaultLocalPhotoInput').addEventListener('change', (e) => {
    handleLocalVaultUploads(e.target.files);
    e.target.value = '';
  });
  el('vaultLocalUploadInput').addEventListener('change', (e) => {
    handleLocalVaultUploads(e.target.files);
    e.target.value = '';
  });
  el('vaultExportZipBtn').addEventListener('click', exportVaultAsZip);

  // Preview modal actions
  el('closePreviewBtn').addEventListener('click', closePreviewModal);
  el('previewDownloadBtn').addEventListener('click', () => {
    if (!state.previewContext?.blob) return;
    triggerDownload(state.previewContext.blob, state.previewContext.item.name);
  });
  el('previewDeleteBtn').addEventListener('click', async () => {
    const ctx = state.previewContext;
    if (!ctx || !confirm(`Delete "${ctx.item.name}" from vault?`)) return;
    if (ctx.source === 'local') {
      const store = await ensureVaultStore();
      await store.deleteFile(ctx.item.id);
      closePreviewModal();
      await refreshLocalVaultUI();
    } else if (state.remoteSession) {
      await state.remoteSession.deleteFile(ctx.item.id);
      closePreviewModal();
      await refreshRemoteFolder(state.currentFolder);
    }
  });
  el('previewRenameBtn').addEventListener('click', async () => {
    const ctx = state.previewContext;
    if (!ctx) return;
    const nextName = prompt('New file name:', ctx.item.name);
    if (!nextName || nextName === ctx.item.name) return;
    if (ctx.source === 'local') {
      const store = await ensureVaultStore();
      await store.renameFile(ctx.item.id, nextName);
      closePreviewModal();
      await refreshLocalVaultUI();
    } else if (state.remoteSession) {
      await state.remoteSession.renameFile(ctx.item.id, nextName);
      closePreviewModal();
      await refreshRemoteFolder(state.currentFolder);
    }
  });

  // Settings & Guide modals
  el('openSettingsBtn').addEventListener('click', () => {
    loadSettingsIntoForm();
    el('settingsModal').classList.remove('hidden');
  });
  el('closeSettingsBtn').addEventListener('click', () => el('settingsModal').classList.add('hidden'));
  el('saveSettingsBtn').addEventListener('click', () => {
    writeJsonStorage(STORAGE_KEYS.NET_CONFIG, {
      enableRelay: el('cfgEnableRelay').checked,
      turnUrl: el('cfgTurnUrl').value.trim(),
      turnUser: el('cfgTurnUser').value.trim(),
      turnPass: el('cfgTurnPass').value,
      peerHost: el('cfgPeerHost').value.trim(),
      peerPort: el('cfgPeerPort').value.trim(),
      peerPath: el('cfgPeerPath').value.trim()
    });
    el('settingsModal').classList.add('hidden');
    showToast('Network settings saved');
  });
  el('resetSettingsBtn').addEventListener('click', () => {
    writeJsonStorage(STORAGE_KEYS.NET_CONFIG, { enableRelay: true });
    loadSettingsIntoForm();
    showToast('Reset to $0 default STUN/Relay');
  });

  el('openGuideBtn').addEventListener('click', () => el('guideModal').classList.remove('hidden'));
  el('closeGuideBtn').addEventListener('click', () => el('guideModal').classList.add('hidden'));

  // Re-acquire wake lock when returning to tab if Home Vault is running
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.vaultSession) {
      requestWakeLock();
    }
  });
}

function applyUrlHash() {
  if (!window.location.hash || window.location.hash.length < 2) return false;
  const params = new URLSearchParams(window.location.hash.slice(1));
  const targetMode = params.get('mode');
  const vault = params.get('vault');

  if (targetMode === 'vault') {
    switchMode('vault');
    if (vault) el('vaultNameInput').value = vault;
    el('vaultPasswordInput').focus();
    return true;
  }
  if (targetMode === 'remote' || vault) {
    switchMode('remote');
    if (vault) el('remoteVaultName').value = vault;
    el('remotePassword').focus();
    return true;
  }
  return false;
}

async function init() {
  if ('serviceWorker' in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !state.vaultSession && !state.remoteSession) {
        window.location.reload();
      }
    });
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then((reg) => {
      reg.update().catch(() => {});
    }).catch(() => {});
  }

  wireEvents();
  renderSavedVaults();

  const savedVaultCfg = readJsonStorage(STORAGE_KEYS.VAULT_CONFIG, null);
  el('vaultDeviceNameInput').value = savedVaultCfg?.deviceName || detectDeviceLabel();
  if (savedVaultCfg?.vaultName) el('vaultNameInput').value = savedVaultCfg.vaultName;
  if (savedVaultCfg?.password) el('vaultPasswordInput').value = savedVaultCfg.password;
  if (savedVaultCfg?.autoStart) el('vaultAutoStartCheck').checked = true;

  const handledHash = applyUrlHash();
  if (!handledHash) {
    const lastMode = readJsonStorage(STORAGE_KEYS.LAST_MODE, 'remote');
    switchMode(lastMode);

    if (savedVaultCfg?.autoStart && savedVaultCfg.vaultName && savedVaultCfg.password) {
      switchMode('vault');
      await startHomeVault();
    }
  }
}

init();
