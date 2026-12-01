import { createId } from './protocol.js';
import { sha256Hex } from './crypto.js';

const INDEX_FILE = 'pocketcloud-index.json';
const FILES_DIR = 'pocketcloud-files';

/**
 * Normalize folder path to canonical form: "/" or "/Folder/Subfolder".
 * Rejects path traversal segments.
 * @param {string} folder
 * @returns {string}
 */
export function normalizeFolderPath(folder) {
  const raw = String(folder || '/').trim().replace(/\\/g, '/');
  const parts = raw
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.');

  for (const part of parts) {
    if (part === '..') {
      throw new Error('Invalid folder path');
    }
  }
  return parts.length === 0 ? '/' : `/${parts.join('/')}`;
}

/**
 * Sanitize a file or folder name (single path segment).
 * @param {string} name
 * @returns {string}
 */
export function sanitizeName(name) {
  const clean = String(name || '')
    .trim()
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, '_');
  if (!clean || clean === '.' || clean === '..') {
    return 'untitled';
  }
  return clean;
}

/**
 * In-memory storage driver (useful for unit tests and non-persistent fallback).
 */
export class MemoryStorageDriver {
  constructor(quota = 1024 * 1024 * 1024) {
    this.kind = 'memory';
    this.index = null;
    this.files = new Map();
    this.quota = quota;
  }

  async readIndex() {
    return this.index ? structuredClone(this.index) : null;
  }

  async writeIndex(data) {
    this.index = structuredClone(data);
  }

  async writeFileBytes(id, blobOrBytes) {
    let bytes;
    if (blobOrBytes instanceof Uint8Array) {
      bytes = new Uint8Array(blobOrBytes);
    } else if (blobOrBytes instanceof ArrayBuffer) {
      bytes = new Uint8Array(blobOrBytes);
    } else if (blobOrBytes && typeof blobOrBytes.arrayBuffer === 'function') {
      bytes = new Uint8Array(await blobOrBytes.arrayBuffer());
    } else {
      throw new Error('Unsupported file data');
    }
    this.files.set(id, bytes);
  }

  async readFileBlob(id, mimeType = 'application/octet-stream') {
    const bytes = this.files.get(id);
    if (!bytes) return null;
    return new Blob([bytes], { type: mimeType });
  }

  async deleteFileBytes(id) {
    this.files.delete(id);
  }

  async estimate() {
    let used = 0;
    for (const buf of this.files.values()) {
      used += buf.byteLength;
    }
    return { usage: used, quota: this.quota, driver: this.kind, persisted: false };
  }
}

/**
 * OPFS (Origin Private File System) driver — works in iOS Safari 15.2+, Android Chrome, and Desktop.
 */
export class OPFSStorageDriver {
  constructor() {
    this.kind = 'opfs';
    this.rootPromise = null;
  }

  async getRoot() {
    if (!this.rootPromise) {
      this.rootPromise = navigator.storage.getDirectory();
    }
    return this.rootPromise;
  }

  async getFilesDir() {
    const root = await this.getRoot();
    return root.getDirectoryHandle(FILES_DIR, { create: true });
  }

  async readIndex() {
    const root = await this.getRoot();
    try {
      const handle = await root.getFileHandle(INDEX_FILE);
      const file = await handle.getFile();
      const text = await file.text();
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  }

  async writeIndex(data) {
    const root = await this.getRoot();
    const handle = await root.getFileHandle(INDEX_FILE, { create: true });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify(data));
    await writable.close();
  }

  async writeFileBytes(id, blobOrChunks) {
    const dir = await this.getFilesDir();
    const handle = await dir.getFileHandle(id, { create: true });
    const writable = await handle.createWritable();
    try {
      if (Array.isArray(blobOrChunks)) {
        for (const chunk of blobOrChunks) {
          await writable.write(chunk);
        }
      } else {
        await writable.write(blobOrChunks);
      }
    } finally {
      await writable.close();
    }
  }

  async readFileBlob(id, mimeType = 'application/octet-stream') {
    const dir = await this.getFilesDir();
    try {
      const handle = await dir.getFileHandle(id);
      const file = await handle.getFile();
      if (file.type === mimeType) return file;
      return new Blob([file], { type: mimeType });
    } catch {
      return null;
    }
  }

  async deleteFileBytes(id) {
    const dir = await this.getFilesDir();
    try {
      await dir.removeEntry(id);
    } catch {
      // Ignore if already deleted
    }
  }

  async estimate() {
    let usage = null;
    let quota = null;
    let persisted = false;
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      usage = est.usage ?? null;
      quota = est.quota ?? null;
    }
    if (navigator.storage?.persisted) {
      try {
        persisted = await navigator.storage.persisted();
      } catch {
        persisted = false;
      }
    }
    return { usage, quota, driver: this.kind, persisted };
  }
}

/**
 * IndexedDB fallback driver for browsers without OPFS support.
 */
export class IndexedDBStorageDriver {
  constructor(dbName = 'pocketcloud-vault-db') {
    this.kind = 'indexeddb';
    this.dbName = dbName;
    this.dbPromise = null;
  }

  openDb() {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.dbPromise;
  }

  async readIndex() {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('meta', 'readonly');
      const req = tx.objectStore('meta').get('index');
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  }

  async writeIndex(data) {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put(data, 'index');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async writeFileBytes(id, blobOrChunks) {
    const blob = Array.isArray(blobOrChunks)
      ? new Blob(blobOrChunks)
      : blobOrChunks instanceof Blob
        ? blobOrChunks
        : new Blob([blobOrChunks]);
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').put(blob, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async readFileBlob(id, mimeType = 'application/octet-stream') {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('files', 'readonly');
      const req = tx.objectStore('files').get(id);
      req.onsuccess = () => {
        const blob = req.result;
        if (!blob) return resolve(null);
        resolve(blob.type === mimeType ? blob : new Blob([blob], { type: mimeType }));
      };
      req.onerror = () => reject(req.error);
    });
  }

  async deleteFileBytes(id) {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async estimate() {
    let usage = null;
    let quota = null;
    let persisted = false;
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      usage = est.usage ?? null;
      quota = est.quota ?? null;
    }
    if (navigator.storage?.persisted) {
      try {
        persisted = await navigator.storage.persisted();
      } catch {
        persisted = false;
      }
    }
    return { usage, quota, driver: this.kind, persisted };
  }
}

/**
 * Linked real-folder driver using File System Access API (Chrome/Edge on Desktop & Android).
 * Exposes existing files & folders directly without duplicating them into OPFS.
 */
export class DirectoryStorageDriver {
  constructor(rootHandle) {
    this.kind = 'directory';
    this.rootHandle = rootHandle;
  }

  async resolveDir(folder, create = false) {
    const clean = normalizeFolderPath(folder);
    const parts = clean.split('/').filter(Boolean);
    let dir = this.rootHandle;
    for (const part of parts) {
      dir = await dir.getDirectoryHandle(part, { create });
    }
    return dir;
  }

  splitId(id) {
    const clean = String(id || '').replace(/^\/+/, '');
    const idx = clean.lastIndexOf('/');
    if (idx === -1) return { folder: '/', name: clean };
    return { folder: `/${clean.slice(0, idx)}`, name: clean.slice(idx + 1) };
  }

  async readIndex() {
    const folders = ['/'];
    const items = [];

    const walk = async (dirHandle, currentPath, depth) => {
      if (depth > 6) return;
      for await (const [name, handle] of dirHandle.entries()) {
        if (name.startsWith('.')) continue;
        if (handle.kind === 'directory') {
          const nextPath = currentPath === '/' ? `/${name}` : `${currentPath}/${name}`;
          folders.push(nextPath);
          await walk(handle, nextPath, depth + 1);
        } else if (handle.kind === 'file') {
          try {
            const file = await handle.getFile();
            const id = currentPath === '/' ? `/${name}` : `${currentPath}/${name}`;
            items.push({
              id,
              name,
              folder: currentPath,
              mimeType: file.type || guessMimeType(name),
              size: file.size,
              sha256: '',
              thumbnail: null,
              createdAt: file.lastModified || Date.now()
            });
          } catch {
            // Skip unreadable entry
          }
        }
      }
    };

    await walk(this.rootHandle, '/', 0);
    return { version: 1, folders, items };
  }

  async writeIndex(data) {
    // Ensure any newly created folders exist on disk
    for (const folder of data?.folders || []) {
      if (folder && folder !== '/') {
        await this.resolveDir(folder, true).catch(() => {});
      }
    }
  }

  async writeFileBytes(id, blobOrChunks, meta = {}) {
    const folder = meta.folder || '/';
    const name = meta.name || id;
    const dir = await this.resolveDir(folder, true);
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      if (Array.isArray(blobOrChunks)) {
        for (const chunk of blobOrChunks) {
          await writable.write(chunk);
        }
      } else {
        await writable.write(blobOrChunks);
      }
    } finally {
      await writable.close();
    }
  }

  async readFileBlob(id, mimeType = 'application/octet-stream') {
    const { folder, name } = this.splitId(id);
    try {
      const dir = await this.resolveDir(folder, false);
      const handle = await dir.getFileHandle(name);
      const file = await handle.getFile();
      if (file.type) return file;
      return new Blob([file], { type: mimeType });
    } catch {
      return null;
    }
  }

  async renameFileEntry(id, folder, newName) {
    const blob = await this.readFileBlob(id);
    if (!blob) throw new Error('File not found on disk');
    await this.writeFileBytes(newName, blob, { folder, name: newName });
    await this.deleteFileBytes(id);
    return folder === '/' ? `/${newName}` : `${folder}/${newName}`;
  }

  async deleteFileBytes(id) {
    const { folder, name } = this.splitId(id);
    try {
      const dir = await this.resolveDir(folder, false);
      await dir.removeEntry(name);
    } catch {
      // Ignore if already removed
    }
  }

  async estimate() {
    let usage = 0;
    try {
      const idx = await this.readIndex();
      usage = idx.items.reduce((sum, item) => sum + (item.size || 0), 0);
    } catch {
      usage = 0;
    }
    return { usage, quota: null, driver: this.kind, persisted: true };
  }
}

function guessMimeType(name) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  const map = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    heic: 'image/heic',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    pdf: 'application/pdf',
    txt: 'text/plain',
    json: 'application/json'
  };
  return map[ext] || 'application/octet-stream';
}

/**
 * Pick the best available browser storage driver and request persistent storage.
 * @returns {Promise<OPFSStorageDriver | IndexedDBStorageDriver | MemoryStorageDriver>}
 */
export async function createBrowserStorageDriver() {
  if (navigator.storage?.persist) {
    try {
      await navigator.storage.persist();
    } catch {
      // Best-effort persistence request
    }
  }

  if (navigator.storage?.getDirectory) {
    try {
      const driver = new OPFSStorageDriver();
      const root = await driver.getRoot();
      const testHandle = await root.getFileHandle('.pocketcloud-probe', { create: true });
      if (typeof testHandle.createWritable === 'function') {
        const w = await testHandle.createWritable();
        await w.close();
        await root.removeEntry('.pocketcloud-probe').catch(() => {});
        return driver;
      }
    } catch {
      // Fall back to IndexedDB (e.g. private browsing or older WebKit)
    }
  }

  if (typeof indexedDB !== 'undefined') {
    return new IndexedDBStorageDriver();
  }

  return new MemoryStorageDriver();
}

/**
 * High-level vault store managing folders, files, checksums, and storage metrics.
 */
export class VaultStore {
  /**
   * @param {{ readIndex: Function, writeIndex: Function, writeFileBytes: Function, readFileBlob: Function, deleteFileBytes: Function, estimate: Function }} driver
   */
  constructor(driver) {
    this.driver = driver;
    this.index = {
      version: 1,
      folders: ['/', '/Photos', '/Documents'],
      items: []
    };
    this.loaded = false;
  }

  async init() {
    if (this.loaded) return;
    const saved = await this.driver.readIndex();
    if (saved && Array.isArray(saved.items)) {
      const folders = new Set(['/', ...(saved.folders || [])]);
      for (const item of saved.items) {
        folders.add(normalizeFolderPath(item.folder || '/'));
      }
      this.index = {
        version: 1,
        folders: Array.from(folders).sort(),
        items: saved.items
      };
    } else {
      await this.driver.writeIndex(this.index);
    }
    this.loaded = true;
  }

  async saveIndex() {
    await this.driver.writeIndex(this.index);
  }

  async createFolder(folderPath) {
    await this.init();
    const normalized = normalizeFolderPath(folderPath);
    const parts = normalized.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current += `/${sanitizeName(part)}`;
      if (!this.index.folders.includes(current)) {
        this.index.folders.push(current);
      }
    }
    this.index.folders.sort();
    await this.saveIndex();
    return current || '/';
  }

  async list(folder = '/') {
    await this.init();
    const target = normalizeFolderPath(folder);
    const prefix = target === '/' ? '/' : `${target}/`;

    const childFolders = this.index.folders.filter((f) => {
      if (f === target || !f.startsWith(prefix)) return false;
      const rest = f.slice(prefix.length);
      return rest.length > 0 && !rest.includes('/');
    });

    const items = this.index.items
      .filter((item) => normalizeFolderPath(item.folder) === target)
      .sort((a, b) => b.createdAt - a.createdAt);

    return {
      folder: target,
      folders: childFolders,
      allFolders: [...this.index.folders],
      items,
      storageStats: await this.getStats()
    };
  }

  /**
   * Save a file from a Blob or chunk array and verify SHA-256 if expectedSha256 is provided.
   */
  async putFile({ name, folder = '/', mimeType = 'application/octet-stream', size, data, expectedSha256 = null, thumbnail = null }) {
    await this.init();
    const safeFolder = await this.createFolder(folder);
    const safeName = sanitizeName(name);
    const blob = Array.isArray(data)
      ? new Blob(data, { type: mimeType })
      : data instanceof Blob
        ? data
        : new Blob([data], { type: mimeType });

    const actualSize = blob.size;
    if (typeof size === 'number' && size !== actualSize) {
      throw new Error(`Size mismatch: expected ${size} bytes, got ${actualSize}`);
    }

    const actualSha256 = await sha256Hex(blob);
    if (expectedSha256 && expectedSha256 !== actualSha256) {
      throw new Error('Checksum mismatch: upload corrupted in transit');
    }

    const id = createId();
    await this.driver.writeFileBytes(id, blob, { name: safeName, folder: safeFolder });

    const item = {
      id: this.driver.kind === 'directory' ? `${safeFolder === '/' ? '' : safeFolder}/${safeName}` : id,
      name: safeName,
      folder: safeFolder,
      mimeType: mimeType || 'application/octet-stream',
      size: actualSize,
      sha256: actualSha256,
      thumbnail: thumbnail || null,
      createdAt: Date.now()
    };

    const existingIdx = this.index.items.findIndex((entry) => entry.id === item.id);
    if (existingIdx >= 0) {
      this.index.items[existingIdx] = item;
    } else {
      this.index.items.push(item);
    }
    await this.saveIndex();
    return item;
  }

  async refreshFromDriver() {
    if (this.driver.kind !== 'directory') return;
    this.loaded = false;
    await this.init();
  }

  async getFile(id) {
    await this.init();
    const item = this.index.items.find((entry) => entry.id === id);
    if (!item) return null;
    const blob = await this.driver.readFileBlob(id, item.mimeType);
    if (!blob) return null;
    if (!item.sha256) {
      item.sha256 = await sha256Hex(blob);
    }
    return { item, blob };
  }

  async renameFile(id, newName) {
    await this.init();
    const item = this.index.items.find((entry) => entry.id === id);
    if (!item) throw new Error('File not found');
    const safeNew = sanitizeName(newName);
    if (typeof this.driver.renameFileEntry === 'function') {
      item.id = await this.driver.renameFileEntry(id, item.folder, safeNew);
    }
    item.name = safeNew;
    await this.saveIndex();
    return item;
  }

  async deleteFile(id) {
    await this.init();
    const idx = this.index.items.findIndex((entry) => entry.id === id);
    if (idx === -1) return false;
    this.index.items.splice(idx, 1);
    await this.driver.deleteFileBytes(id);
    await this.saveIndex();
    return true;
  }

  async getAllItems() {
    await this.init();
    return [...this.index.items];
  }

  async getStats() {
    await this.init();
    const est = await this.driver.estimate();
    const vaultBytes = this.index.items.reduce((sum, item) => sum + (item.size || 0), 0);
    return {
      fileCount: this.index.items.length,
      vaultBytes,
      browserUsage: est.usage,
      browserQuota: est.quota,
      driver: est.driver,
      persisted: est.persisted
    };
  }
}

// CRC32 table for lightweight uncompressed ZIP archive export
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Bytes(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Package vault entries into a standard uncompressed ZIP Blob (STORE method) for easy backup export.
 * @param {Array<{ path: string, bytes: Uint8Array }>} entries
 * @returns {Blob}
 */
export function buildZipBlob(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanPath = String(entry.path || 'file').replace(/^\/+/, '');
    const nameBytes = encoder.encode(cleanPath);
    const data = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
    const crc = crc32Bytes(data);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
}
