import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { deriveVaultSecrets } from '../src/crypto.js';
import { MemoryStorageDriver, VaultStore } from '../src/storage.js';
import { RemoteClientSession, VaultHostSession } from '../src/webrtc.js';

function installMockRelayFetch() {
  const originalFetch = globalThis.fetch;
  const presence = new Map();
  const mailboxes = new Map();

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), 'https://example.netlify.app');
    const action = url.searchParams.get('action');
    const vault = url.searchParams.get('vault');

    if (action === 'heartbeat') {
      const body = JSON.parse(init.body || '{}');
      presence.set(vault, { ts: Date.now(), ...body });
      const prefix = `${vault}/host/`;
      let pending = 0;
      for (const k of mailboxes.keys()) {
        if (k.startsWith(prefix)) pending += 1;
      }
      return new Response(JSON.stringify({ ok: true, pending }), { status: 200 });
    }

    if (action === 'presence') {
      const p = presence.get(vault);
      const online = Boolean(p && Date.now() - p.ts < 45_000);
      return new Response(JSON.stringify({ online, ...p }), { status: 200 });
    }

    if (action === 'send') {
      const to = url.searchParams.get('to');
      const clientId = url.searchParams.get('clientId');
      const seq = String(url.searchParams.get('seq') || '0').padStart(10, '0');
      const key = `${vault}/${to}/${clientId}/${Date.now()}-${seq}-${Math.random().toString(36).slice(2, 6)}`;
      mailboxes.set(key, String(init.body));
      return new Response(JSON.stringify({ ok: true, key }), { status: 200 });
    }

    if (action === 'poll') {
      const role = url.searchParams.get('role');
      const clientId = url.searchParams.get('clientId');
      const prefix = role === 'host' ? `${vault}/host/` : `${vault}/client/${clientId}/`;
      const messages = [];
      for (const key of Array.from(mailboxes.keys()).sort()) {
        if (!key.startsWith(prefix)) continue;
        messages.push({
          key,
          clientId: key.split('/')[2],
          payload: mailboxes.get(key)
        });
      }
      return new Response(JSON.stringify({ messages, hasMore: false }), { status: 200 });
    }

    if (action === 'ack') {
      const body = JSON.parse(init.body || '{}');
      for (const k of body.keys || []) mailboxes.delete(k);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    return new Response('Not found', { status: 404 });
  };

  return () => {
    globalThis.fetch = originalFetch;
  };
}

function installFailingWebRtcPeer() {
  class FailingPeer extends EventEmitter {
    constructor(id) {
      super();
      this.id = id || 'cli';
      queueMicrotask(() => this.emit('open', this.id));
    }
    connect(targetId) {
      const conn = new EventEmitter();
      conn.close = () => {};
      queueMicrotask(() => conn.emit('error', new Error(`Negotiation of connection to ${targetId} failed.`)));
      return conn;
    }
    destroy() {}
  }
  globalThis.Peer = FailingPeer;
  return () => {
    delete globalThis.Peer;
  };
}

test('RemoteClientSession automatically falls back to Encrypted Relay when WebRTC negotiation fails', async () => {
  const restoreFetch = installMockRelayFetch();
  const restorePeer = installFailingWebRtcPeer();

  try {
    const secrets = await deriveVaultSecrets('sim-iphone', 'strong-pass-123');
    const store = new VaultStore(new MemoryStorageDriver());
    await store.init();

    const host = new VaultHostSession({
      peerId: secrets.peerId,
      authKeyBytes: secrets.authKeyBytes,
      relayKeyBytes: secrets.relayKeyBytes,
      enableRelay: true,
      vaultLabel: secrets.normalizedName,
      deviceName: 'iPhone SIM',
      vaultStore: store
    });
    host.start();
    // Speed up host relay polling slightly in test
    await new Promise((r) => setTimeout(r, 30));

    const client = new RemoteClientSession({
      targetPeerId: secrets.peerId,
      authKeyBytes: secrets.authKeyBytes,
      relayKeyBytes: secrets.relayKeyBytes,
      enableRelay: true,
      clientName: 'MacBook Wi-Fi'
    });

    // Trigger host fast-poll once knock arrives via relay
    const connectPromise = client.connect();
    await new Promise((r) => setTimeout(r, 80));
    await host.relayLoop.pollOnce();
    await new Promise((r) => setTimeout(r, 50));
    await host.relayLoop.pollOnce();

    const authInfo = await connectPromise;
    assert.equal(authInfo.transport, 'relay');
    assert.equal(authInfo.deviceName, 'iPhone SIM');

    const payload = new Uint8Array(1200 * 1024); // > 1 MB relay chunk so exercises multi-chunk relay upload/download
    for (let i = 0; i < payload.length; i++) payload[i] = i % 241;
    const file = new Blob([payload], { type: 'image/jpeg' });
    file.name = 'sim-photo.jpg';

    const up = await client.uploadFile({ file, folder: '/Photos' });
    assert.equal(up.ok, true);

    const downloaded = await client.downloadFile(up.item.id);
    const out = new Uint8Array(await downloaded.blob.arrayBuffer());
    assert.deepEqual(out, payload);

    client.disconnect();
    host.stop();
  } finally {
    restorePeer();
    restoreFetch();
  }
});
