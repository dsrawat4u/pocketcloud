import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryStorageDriver,
  VaultStore,
  buildZipBlob,
  normalizeFolderPath,
  sanitizeName
} from '../src/storage.js';
import { sha256Hex } from '../src/crypto.js';

test('normalizeFolderPath prevents traversal and normalizes slashes', () => {
  assert.equal(normalizeFolderPath(''), '/');
  assert.equal(normalizeFolderPath('Photos\\2026/'), '/Photos/2026');
  assert.throws(() => normalizeFolderPath('/Photos/../secret'), /Invalid folder path/);
});

test('sanitizeName strips path separators and unsafe characters', () => {
  assert.equal(sanitizeName('../photo:1.jpg'), '.._photo_1.jpg');
  assert.equal(sanitizeName('..'), 'untitled');
});

test('VaultStore handles folders, verified uploads, rename, and delete', async () => {
  const driver = new MemoryStorageDriver();
  const store = new VaultStore(driver);
  await store.init();

  await store.createFolder('/Photos/Trip');
  const bytes = new TextEncoder().encode('photo-bytes-here');
  const hash = await sha256Hex(bytes);

  const saved = await store.putFile({
    name: 'beach.jpg',
    folder: '/Photos/Trip',
    mimeType: 'image/jpeg',
    size: bytes.length,
    data: bytes,
    expectedSha256: hash
  });

  assert.equal(saved.folder, '/Photos/Trip');
  assert.equal(saved.sha256, hash);

  const listing = await store.list('/Photos/Trip');
  assert.equal(listing.items.length, 1);
  assert.equal(listing.items[0].name, 'beach.jpg');

  const renamed = await store.renameFile(saved.id, 'sunset.jpg');
  assert.equal(renamed.name, 'sunset.jpg');

  const fetched = await store.getFile(saved.id);
  assert.equal(await fetched.blob.text(), 'photo-bytes-here');

  const deleted = await store.deleteFile(saved.id);
  assert.equal(deleted, true);
  assert.equal((await store.list('/Photos/Trip')).items.length, 0);
});

test('VaultStore rejects corrupted uploads with mismatched checksum', async () => {
  const store = new VaultStore(new MemoryStorageDriver());
  const bytes = new TextEncoder().encode('real-data');
  await assert.rejects(
    () =>
      store.putFile({
        name: 'corrupt.bin',
        folder: '/',
        size: bytes.length,
        data: bytes,
        expectedSha256: '0'.repeat(64)
      }),
    /Checksum mismatch/
  );
});

test('buildZipBlob produces valid PKZIP local and end-of-central-directory headers', async () => {
  const blob = buildZipBlob([
    { path: 'Photos/test.txt', bytes: new TextEncoder().encode('hello zip') }
  ]);
  const buf = new Uint8Array(await blob.arrayBuffer());
  assert.equal(buf[0], 0x50); // 'P'
  assert.equal(buf[1], 0x4b); // 'K'
  assert.equal(buf[2], 0x03);
  assert.equal(buf[3], 0x04);
  const eocdOffset = buf.length - 22;
  assert.equal(buf[eocdOffset], 0x50);
  assert.equal(buf[eocdOffset + 1], 0x4b);
  assert.equal(buf[eocdOffset + 2], 0x05);
  assert.equal(buf[eocdOffset + 3], 0x06);
});
