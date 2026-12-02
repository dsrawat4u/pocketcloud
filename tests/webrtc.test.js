import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { deriveVaultSecrets } from '../src/crypto.js';
import { MemoryStorageDriver, VaultStore } from '../src/storage.js';
import { RemoteClientSession, VaultHostSession, buildPeerOptions } from '../src/webrtc.js';

class MockConnection extends EventEmitter {
  constructor() {
    super();
    this.open = false;
    this.peer = null;
    this.dataChannel = { bufferedAmount: 0 };
  }
  send(data) {
    if (!this.open || !this.peer) return;
    const clone =
      data instanceof Uint8Array
        ? new Uint8Array(data)
        : data instanceof ArrayBuffer
          ? new Uint8Array(data.slice(0))
          : data;
    queueMicrotask(() => this.peer.emit('data', clone));
  }
  close() {
    if (!this.open) return;
    this.open = false;
    this.emit('close');
    if (this.peer?.open) {
      this.peer.open = false;
      this.peer.emit('close');
    }
  }
}

function installMockPeerNetwork() {
  const peers = new Map();
  class MockPeer extends EventEmitter {
    constructor(id, options) {
      super();
      this.id = id || `client-${Math.random().toString(36).slice(2, 8)}`;
      this.options = options;
      this.open = false;
      this.destroyed = false;
      this.disconnected = false;
      peers.set(this.id, this);
      queueMicrotask(() => {
        this.open = true;
        this.emit('open', this.id);
      });
    }
    connect(targetId) {
      const target = peers.get(targetId);
      const clientConn = new MockConnection();
      const hostConn = new MockConnection();
      clientConn.peer = hostConn;
      hostConn.peer = clientConn;

      if (!target) {
        queueMicrotask(() => {
          const err = new Error('Peer unavailable');
          err.type = 'peer-unavailable';
          this.emit('error', err);
        });
        return clientConn;
      }

      queueMicrotask(() => {
        target.emit('connection', hostConn);
        queueMicrotask(() => {
          clientConn.open = true;
          hostConn.open = true;
          clientConn.emit('open');
          hostConn.emit('open');
        });
      });

      return clientConn;
    }
    destroy() {
      this.destroyed = true;
      peers.delete(this.id);
    }
  }
  globalThis.Peer = MockPeer;
  return () => {
    delete globalThis.Peer;
  };
}

test('buildPeerOptions includes default STUN and optional TURN/PeerHost', () => {
  const def = buildPeerOptions();
  assert.ok(def.config.iceServers.length >= 2);
  assert.equal(def.host, undefined);

  const custom = buildPeerOptions({
    turnUrl: 'turn:turn.example.com:3478',
    turnUser: 'u1',
    turnPass: 'p1',
    peerHost: 'signal.example.com',
    peerPort: 443,
    peerPath: '/pc'
  });
  assert.equal(custom.host, 'signal.example.com');
  assert.equal(custom.port, 443);
  assert.equal(custom.path, '/pc');
  assert.equal(custom.secure, true);
  assert.equal(custom.config.iceServers.at(-1).urls, 'turn:turn.example.com:3478');
});

test('VaultHostSession and RemoteClientSession complete auth, upload, list, and download', async () => {
  const cleanup = installMockPeerNetwork();
  try {
    const secrets = await deriveVaultSecrets('my-home-iphone', 'pass-1234');
    const store = new VaultStore(new MemoryStorageDriver());
    await store.init();

    const host = new VaultHostSession({
      peerId: secrets.peerId,
      authKeyBytes: secrets.authKeyBytes,
      vaultLabel: secrets.normalizedName,
      deviceName: 'Old iPhone',
      vaultStore: store
    });
    host.start();
    await new Promise((r) => setTimeout(r, 20));

    const client = new RemoteClientSession({
      targetPeerId: secrets.peerId,
      authKeyBytes: secrets.authKeyBytes,
      clientName: 'MacBook'
    });
    const authInfo = await client.connect();
    assert.equal(authInfo.deviceName, 'Old iPhone');

    const payloadBytes = new Uint8Array(150 * 1024); // >2 chunks (64 KB each)
    for (let i = 0; i < payloadBytes.length; i++) payloadBytes[i] = i % 251;
    const file = new Blob([payloadBytes], { type: 'application/octet-stream' });
    file.name = 'large-sample.bin';

    const uploadRes = await client.uploadFile({ file, folder: '/Backups' });
    assert.equal(uploadRes.ok, true);
    assert.equal(uploadRes.item.name, 'large-sample.bin');

    const listing = await client.listFiles('/Backups');
    assert.equal(listing.items.length, 1);

    const downloaded = await client.downloadFile(uploadRes.item.id);
    const outBytes = new Uint8Array(await downloaded.blob.arrayBuffer());
    assert.equal(outBytes.length, payloadBytes.length);
    assert.deepEqual(outBytes, payloadBytes);

    client.disconnect();
    host.stop();
  } finally {
    cleanup();
  }
});

test('RemoteClientSession rejects wrong master password', async () => {
  const cleanup = installMockPeerNetwork();
  try {
    const hostSecrets = await deriveVaultSecrets('my-home-iphone', 'correct-pass');
    const badSecrets = await deriveVaultSecrets('my-home-iphone', 'wrong-pass');
    const store = new VaultStore(new MemoryStorageDriver());

    const host = new VaultHostSession({
      peerId: hostSecrets.peerId,
      authKeyBytes: hostSecrets.authKeyBytes,
      vaultLabel: hostSecrets.normalizedName,
      deviceName: 'Old iPhone',
      vaultStore: store
    });
    host.start();
    await new Promise((r) => setTimeout(r, 20));

    // Attacker tries to connect directly to host's peerId with wrong auth key
    const attacker = new RemoteClientSession({
      targetPeerId: hostSecrets.peerId,
      authKeyBytes: badSecrets.authKeyBytes,
      clientName: 'Attacker'
    });

    await assert.rejects(() => attacker.connect(), /Invalid vault password/);
    host.stop();
  } finally {
    cleanup();
  }
});

test('VaultHostSession screen share and vault update notify connected RemoteClientSession', async () => {
  const cleanup = installMockPeerNetwork();
  try {
    const secrets = await deriveVaultSecrets('parent-iphone', 'parent-pass-99');
    const store = new VaultStore(new MemoryStorageDriver());

    const host = new VaultHostSession({
      peerId: secrets.peerId,
      authKeyBytes: secrets.authKeyBytes,
      vaultLabel: secrets.normalizedName,
      deviceName: 'Parent iPhone',
      vaultStore: store
    });
    host.start();
    await new Promise((r) => setTimeout(r, 20));

    let vaultUpdatedCount = 0;
    let screenStopped = false;
    let receivedFrame = null;

    const client = new RemoteClientSession({
      targetPeerId: secrets.peerId,
      authKeyBytes: secrets.authKeyBytes,
      clientName: 'Helper MacBook',
      onVaultUpdated: () => {
        vaultUpdatedCount += 1;
      },
      onScreenFrame: (dataUrl) => {
        receivedFrame = dataUrl;
      },
      onScreenStop: () => {
        screenStopped = true;
      }
    });
    await client.connect();

    host.notifyClientsUpdated();
    const fakeStream = {
      getVideoTracks: () => [{ addEventListener: () => {}, stop: () => {} }],
      getTracks: () => [{ stop: () => {} }]
    };
    host.startScreenShare(fakeStream);
    // Simulate a screen frame message sent to connected client
    for (const [conn] of host.clients.entries()) {
      conn.send(JSON.stringify({ type: 'SCREEN_FRAME', dataUrl: 'data:image/jpeg;base64,abc' }));
    }
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(vaultUpdatedCount, 1);
    assert.equal(receivedFrame, 'data:image/jpeg;base64,abc');

    host.stopScreenShare();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(screenStopped, true);

    client.disconnect();
    host.stop();
  } finally {
    cleanup();
  }
});
