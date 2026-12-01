import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeChunkFrame,
  encodeChunkFrame,
  isBinaryChunkFrame,
  parseControlMessage
} from '../src/protocol.js';

test('encodeChunkFrame and decodeChunkFrame round-trip binary chunks', () => {
  const payload = new Uint8Array([1, 2, 3, 250, 255]);
  const frame = encodeChunkFrame('tx-42', 7, payload);

  assert.equal(isBinaryChunkFrame(frame), true);
  assert.equal(isBinaryChunkFrame(frame.buffer), true);
  assert.equal(isBinaryChunkFrame('{"type":"PING"}'), false);

  const decoded = decodeChunkFrame(frame);
  assert.equal(decoded.transferId, 'tx-42');
  assert.equal(decoded.chunkIndex, 7);
  assert.deepEqual(Array.from(decoded.payload), [1, 2, 3, 250, 255]);
});

test('parseControlMessage rejects malformed payloads', () => {
  assert.equal(parseControlMessage('not-json'), null);
  assert.equal(parseControlMessage('{"hello":1}'), null);
  assert.deepEqual(parseControlMessage('{"type":"PING","ts":123}'), { type: 'PING', ts: 123 });
});
