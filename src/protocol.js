const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const CHUNK_SIZE = 64 * 1024; // 64 KB chunks stay safe across Safari/Android WebRTC DataChannels
export const CHUNK_MAGIC = [0x50, 0x43, 0x43, 0x48]; // "PCCH"

export const MSG = {
  RELAY_HELLO: 'RELAY_HELLO',
  AUTH_CHALLENGE: 'AUTH_CHALLENGE',
  AUTH_RESPONSE: 'AUTH_RESPONSE',
  AUTH_OK: 'AUTH_OK',
  AUTH_FAIL: 'AUTH_FAIL',
  LIST_FILES: 'LIST_FILES',
  FILES_LIST: 'FILES_LIST',
  MKDIR: 'MKDIR',
  MKDIR_OK: 'MKDIR_OK',
  DELETE_FILE: 'DELETE_FILE',
  DELETE_OK: 'DELETE_OK',
  RENAME_FILE: 'RENAME_FILE',
  RENAME_OK: 'RENAME_OK',
  UPLOAD_START: 'UPLOAD_START',
  UPLOAD_ACK: 'UPLOAD_ACK',
  UPLOAD_COMPLETE: 'UPLOAD_COMPLETE',
  UPLOAD_VERIFIED: 'UPLOAD_VERIFIED',
  DOWNLOAD_START: 'DOWNLOAD_START',
  DOWNLOAD_META: 'DOWNLOAD_META',
  DOWNLOAD_COMPLETE: 'DOWNLOAD_COMPLETE',
  VAULT_UPDATED: 'VAULT_UPDATED',
  SCREEN_START: 'SCREEN_START',
  SCREEN_STOP: 'SCREEN_STOP',
  SCREEN_SUBSCRIBE: 'SCREEN_SUBSCRIBE',
  SCREEN_FRAME: 'SCREEN_FRAME',
  ERROR: 'ERROR',
  PING: 'PING',
  PONG: 'PONG'
};

/**
 * Create a unique transfer or message ID.
 * @returns {string}
 */
export function createId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Encode a binary chunk frame:
 * [4B magic "PCCH"][1B transferIdLen][transferId UTF-8][4B uint32BE chunkIndex][payload bytes]
 * @param {string} transferId
 * @param {number} chunkIndex
 * @param {Uint8Array | ArrayBuffer} payload
 * @returns {Uint8Array}
 */
export function encodeChunkFrame(transferId, chunkIndex, payload) {
  const idBytes = encoder.encode(transferId);
  if (idBytes.length === 0 || idBytes.length > 255) {
    throw new Error('transferId must be 1..255 UTF-8 bytes');
  }
  const data = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const frame = new Uint8Array(4 + 1 + idBytes.length + 4 + data.byteLength);
  frame.set(CHUNK_MAGIC, 0);
  frame[4] = idBytes.length;
  frame.set(idBytes, 5);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(5 + idBytes.length, chunkIndex >>> 0, false);
  frame.set(data, 5 + idBytes.length + 4);
  return frame;
}

/**
 * Check whether an incoming WebRTC message is a PocketCloud binary chunk frame.
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isBinaryChunkFrame(raw) {
  let bytes = null;
  if (raw instanceof Uint8Array) {
    bytes = raw;
  } else if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw);
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (!bytes || bytes.byteLength < 10) return false;
  return (
    bytes[0] === CHUNK_MAGIC[0] &&
    bytes[1] === CHUNK_MAGIC[1] &&
    bytes[2] === CHUNK_MAGIC[2] &&
    bytes[3] === CHUNK_MAGIC[3]
  );
}

/**
 * Decode a binary chunk frame into transferId, chunkIndex, and payload Uint8Array.
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} raw
 * @returns {{ transferId: string, chunkIndex: number, payload: Uint8Array }}
 */
export function decodeChunkFrame(raw) {
  let bytes;
  if (raw instanceof Uint8Array) {
    bytes = raw;
  } else if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw);
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else {
    throw new Error('Expected binary frame');
  }

  if (!isBinaryChunkFrame(bytes)) {
    throw new Error('Invalid chunk frame magic');
  }
  const idLen = bytes[4];
  const headerLen = 5 + idLen + 4;
  if (idLen === 0 || bytes.byteLength < headerLen) {
    throw new Error('Truncated chunk frame');
  }

  const transferId = decoder.decode(bytes.subarray(5, 5 + idLen));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunkIndex = view.getUint32(5 + idLen, false);
  const payload = bytes.subarray(headerLen);

  return { transferId, chunkIndex, payload };
}

/**
 * Parse an incoming JSON control message safely.
 * @param {string} raw
 * @returns {Record<string, any> | null}
 */
export function parseControlMessage(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
