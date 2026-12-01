import test from 'node:test';
import assert from 'node:assert/strict';
import {
  base64ToBytes,
  bytesToBase64,
  createNonce,
  decryptRelayEnvelope,
  deriveVaultSecrets,
  encryptRelayEnvelope,
  normalizeVaultName,
  sha256Hex,
  signChallenge,
  timingSafeEqualStr,
  verifyChallenge
} from '../src/crypto.js';

test('normalizeVaultName standardizes whitespace and case', () => {
  assert.equal(normalizeVaultName('  Home   iPhone '), 'home-iphone');
});

test('deriveVaultSecrets produces deterministic peerId and working auth key', async () => {
  const a = await deriveVaultSecrets('Home iPhone', 'secret-1234');
  const b = await deriveVaultSecrets('home iphone', 'secret-1234');
  const c = await deriveVaultSecrets('home iphone', 'wrong-pass');

  assert.equal(a.peerId, b.peerId);
  assert.match(a.peerId, /^pc-[0-9a-f]{24}$/);
  assert.notEqual(a.peerId, c.peerId);

  const nonce = createNonce(16);
  const sig = await signChallenge(a.authKeyBytes, nonce);
  assert.equal(await verifyChallenge(b.authKeyBytes, nonce, sig), true);
  assert.equal(await verifyChallenge(c.authKeyBytes, nonce, sig), false);
});

test('timingSafeEqualStr handles equal and unequal strings', () => {
  assert.equal(timingSafeEqualStr('abcd', 'abcd'), true);
  assert.equal(timingSafeEqualStr('abcd', 'abce'), false);
  assert.equal(timingSafeEqualStr('abcd', 'abc'), false);
});

test('sha256Hex matches known digest', async () => {
  const bytes = new TextEncoder().encode('hello');
  const digest = await sha256Hex(bytes);
  assert.equal(digest, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
});

test('encryptRelayEnvelope and decryptRelayEnvelope round-trip large payloads', async () => {
  const { relayKeyBytes } = await deriveVaultSecrets('relay-vault', 'relay-pass-99');
  const other = await deriveVaultSecrets('relay-vault', 'wrong-pass');

  const raw = new Uint8Array(120_000);
  for (let i = 0; i < raw.length; i++) raw[i] = i % 253;

  const b64 = bytesToBase64(raw);
  assert.deepEqual(base64ToBytes(b64), raw);

  const encrypted = await encryptRelayEnvelope(relayKeyBytes, raw);
  const decrypted = await decryptRelayEnvelope(relayKeyBytes, encrypted);
  assert.deepEqual(decrypted, raw);

  await assert.rejects(() => decryptRelayEnvelope(other.relayKeyBytes, encrypted));
});
