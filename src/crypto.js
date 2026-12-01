const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Normalize a user-provided vault name so minor spacing/casing differences match across devices.
 * @param {string} name
 * @returns {string}
 */
export function normalizeVaultName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-');
}

/**
 * Convert bytes to lowercase hex string.
 * @param {ArrayBuffer | Uint8Array} bytes
 * @returns {string}
 */
export function bytesToHex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < view.length; i++) {
    out += view[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Convert a hex string to Uint8Array.
 * @param {string} hex
 * @returns {Uint8Array}
 */
export function hexToBytes(hex) {
  const clean = String(hex || '').trim();
  if (clean.length % 2 !== 0) {
    throw new Error('Invalid hex length');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Constant-time equality check for hex or byte strings.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

/**
 * Derive deterministic PeerJS signaling ID and HMAC auth key from vault name + password.
 * Both the Home Vault and Remote Client derive the exact same Peer ID without exposing the password.
 * @param {string} vaultName
 * @param {string} password
 * @returns {Promise<{ normalizedName: string, peerId: string, authKeyBytes: Uint8Array }>}
 */
export async function deriveVaultSecrets(vaultName, password) {
  const normalizedName = normalizeVaultName(vaultName);
  if (!normalizedName) {
    throw new Error('Vault name is required');
  }
  if (!password || password.length < 4) {
    throw new Error('Master password must be at least 4 characters');
  }

  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API is unavailable (requires HTTPS or localhost)');
  }

  const baseKey = await subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const salt = encoder.encode(`pocketcloud:v1:${normalizedName}`);
  const derivedBits = await subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations: 100_000,
      hash: 'SHA-256'
    },
    baseKey,
    512
  );

  const derived = new Uint8Array(derivedBits);
  const peerMaterial = derived.slice(0, 32);
  const authKeyBytes = derived.slice(32, 64);

  const peerDigest = await subtle.digest(
    'SHA-256',
    new Uint8Array([...encoder.encode('peer-id:'), ...peerMaterial])
  );
  const peerId = `pc-${bytesToHex(peerDigest).slice(0, 24)}`;

  return { normalizedName, peerId, authKeyBytes };
}

/**
 * Generate a random hex nonce for challenge-response auth.
 * @param {number} [byteLength=24]
 * @returns {string}
 */
export function createNonce(byteLength = 24) {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/**
 * Sign a nonce string using HMAC-SHA256.
 * @param {Uint8Array} authKeyBytes
 * @param {string} nonce
 * @returns {Promise<string>}
 */
export async function signChallenge(authKeyBytes, nonce) {
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey(
    'raw',
    authKeyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await subtle.sign('HMAC', key, encoder.encode(nonce));
  return bytesToHex(sig);
}

/**
 * Verify an HMAC-SHA256 challenge signature.
 * @param {Uint8Array} authKeyBytes
 * @param {string} nonce
 * @param {string} signatureHex
 * @returns {Promise<boolean>}
 */
export async function verifyChallenge(authKeyBytes, nonce, signatureHex) {
  const expected = await signChallenge(authKeyBytes, nonce);
  return timingSafeEqualStr(expected, String(signatureHex || ''));
}

/**
 * Compute SHA-256 hex digest of an ArrayBuffer, Uint8Array, or Blob.
 * @param {ArrayBuffer | Uint8Array | Blob} input
 * @returns {Promise<string>}
 */
export async function sha256Hex(input) {
  let bytes;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (input && typeof input.arrayBuffer === 'function') {
    bytes = new Uint8Array(await input.arrayBuffer());
  } else {
    throw new Error('Unsupported input for sha256Hex');
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return bytesToHex(digest);
}

export { decoder };
