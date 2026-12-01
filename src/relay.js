import { decryptRelayEnvelope, encryptRelayEnvelope } from './crypto.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const RELAY_ENDPOINT = '/.netlify/functions/relay';
export const RELAY_CHUNK_SIZE = 1024 * 1024; // 1 MB encrypted chunks fit comfortably inside Netlify's 6 MB limit

function packFrame(data) {
  if (typeof data === 'string') {
    const strBytes = encoder.encode(data);
    const out = new Uint8Array(1 + strBytes.length);
    out[0] = 0x01;
    out.set(strBytes, 1);
    return out;
  }
  const raw = data instanceof Uint8Array ? data : new Uint8Array(data);
  const out = new Uint8Array(1 + raw.byteLength);
  out[0] = 0x02;
  out.set(raw, 1);
  return out;
}

function unpackFrame(bytes) {
  if (!bytes || bytes.byteLength < 1) {
    throw new Error('Empty relay frame');
  }
  const tag = bytes[0];
  const body = bytes.subarray(1);
  if (tag === 0x01) {
    return decoder.decode(body);
  }
  if (tag === 0x02) {
    return new Uint8Array(body);
  }
  throw new Error('Unknown relay frame tag');
}

/**
 * Virtual DataConnection backed by AES-256-GCM encrypted HTTP relay messages.
 */
export class RelayConnection {
  constructor({ vaultId, clientId, toRole, relayKeyBytes, endpoint = RELAY_ENDPOINT }) {
    this.vaultId = vaultId;
    this.clientId = clientId;
    this.toRole = toRole; // 'host' or 'client'
    this.relayKeyBytes = relayKeyBytes;
    this.endpoint = endpoint;
    this.chunkSize = RELAY_CHUNK_SIZE;
    this.open = false;
    this.dataChannel = null; // No WebRTC DataChannel backpressure needed; send() awaits sequentially
    this.seq = 0;
    this.sendChain = Promise.resolve();
    this.listeners = new Map();
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
  }

  emit(event, ...args) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      fn(...args);
    }
  }

  markOpen() {
    if (this.open) return;
    this.open = true;
    this.emit('open');
  }

  send(data) {
    if (!this.open) return;
    const seqNum = ++this.seq;
    this.sendChain = this.sendChain
      .then(async () => {
        if (!this.open) return;
        const packed = packFrame(data);
        const envelope = await encryptRelayEnvelope(this.relayKeyBytes, packed);
        const url = `${this.endpoint}?action=send&vault=${encodeURIComponent(this.vaultId)}&to=${encodeURIComponent(this.toRole)}&clientId=${encodeURIComponent(this.clientId)}&seq=${seqNum}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: envelope
        });
        if (!res.ok) {
          throw new Error(`Relay send failed (${res.status})`);
        }
      })
      .catch((err) => {
        this.emit('error', err);
      });
    return this.sendChain;
  }

  async flush() {
    await this.sendChain;
  }

  async deliverEncrypted(envelopeB64) {
    const plain = await decryptRelayEnvelope(this.relayKeyBytes, envelopeB64);
    const decoded = unpackFrame(plain);
    this.emit('data', decoded);
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.emit('close');
  }
}

/**
 * Host-side relay heartbeat + adaptive poller for Home Vault.
 */
export class RelayHostLoop {
  constructor({ vaultId, relayKeyBytes, deviceName, vaultLabel, endpoint = RELAY_ENDPOINT, onConnection, onLog }) {
    this.vaultId = vaultId;
    this.relayKeyBytes = relayKeyBytes;
    this.deviceName = deviceName;
    this.vaultLabel = vaultLabel;
    this.endpoint = endpoint;
    this.onConnection = onConnection;
    this.onLog = onLog || (() => {});
    this.running = false;
    this.available = true;
    this.loggedReady = false;
    this.connections = new Map(); // clientId -> { conn, lastSeen }
    this.heartbeatTimer = null;
    this.pollTimer = null;
    this.activeUntil = 0;
  }

  start() {
    this.running = true;
    this.sendHeartbeat();
    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), 12_000);
  }

  async sendHeartbeat() {
    if (!this.running || !this.available) return;
    try {
      const url = `${this.endpoint}?action=heartbeat&vault=${encodeURIComponent(this.vaultId)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceName: this.deviceName, vaultLabel: this.vaultLabel })
      });
      if (res.status === 404) {
        this.available = false;
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      if (!this.loggedReady) {
        this.loggedReady = true;
        this.onLog('Encrypted Relay standby active (SIM/Firewall fallback ready)');
      }
      if (data.pending > 0) {
        this.activeUntil = Date.now() + 60_000;
        this.schedulePoll(10);
      }
    } catch {
      // Ignore transient offline heartbeat failures
    }
  }

  schedulePoll(delayMs = 350) {
    if (!this.running || this.pollTimer) return;
    this.pollTimer = setTimeout(async () => {
      this.pollTimer = null;
      await this.pollOnce();
    }, delayMs);
  }

  async pollOnce() {
    if (!this.running || !this.available) return;
    try {
      const url = `${this.endpoint}?action=poll&vault=${encodeURIComponent(this.vaultId)}&role=host`;
      const res = await fetch(url);
      if (!res.ok) return;
      const data = await res.json();
      const ackKeys = [];

      for (const item of data.messages || []) {
        ackKeys.push(item.key);
        let entry = this.connections.get(item.clientId);
        if (!entry) {
          const conn = new RelayConnection({
            vaultId: this.vaultId,
            clientId: item.clientId,
            toRole: 'client',
            relayKeyBytes: this.relayKeyBytes,
            endpoint: this.endpoint
          });
          entry = { conn, lastSeen: Date.now() };
          this.connections.set(item.clientId, entry);
          this.onConnection(conn);
          conn.markOpen();
        }
        entry.lastSeen = Date.now();
        this.activeUntil = Date.now() + 60_000;
        try {
          await entry.conn.deliverEncrypted(item.payload);
        } catch (err) {
          this.onLog(`Relay decrypt failed for ${item.clientId.slice(0, 6)}: ${err.message}`);
        }
      }

      if (ackKeys.length > 0) {
        await fetch(`${this.endpoint}?action=ack&vault=${encodeURIComponent(this.vaultId)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keys: ackKeys })
        }).catch(() => {});
      }

      // Expire idle relay client sessions after 3 minutes of inactivity
      const now = Date.now();
      for (const [cid, entry] of this.connections.entries()) {
        if (now - entry.lastSeen > 3 * 60_000) {
          entry.conn.close();
          this.connections.delete(cid);
        }
      }

      if (data.hasMore) {
        this.schedulePoll(20);
      } else if (Date.now() < this.activeUntil || this.connections.size > 0) {
        this.schedulePoll(400);
      }
    } catch {
      if (Date.now() < this.activeUntil) {
        this.schedulePoll(1500);
      }
    }
  }

  stop() {
    this.running = false;
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.pollTimer);
    this.heartbeatTimer = null;
    this.pollTimer = null;
    for (const entry of this.connections.values()) {
      entry.conn.close();
    }
    this.connections.clear();
  }
}

/**
 * Client-side relay connection poller.
 */
export async function checkRelayPresence(vaultId, endpoint = RELAY_ENDPOINT) {
  try {
    const res = await fetch(`${endpoint}?action=presence&vault=${encodeURIComponent(vaultId)}`);
    if (!res.ok) return { available: false, online: false };
    const data = await res.json();
    return { available: true, ...data };
  } catch {
    return { available: false, online: false };
  }
}

export class RelayClientLoop {
  constructor({ vaultId, clientId, relayKeyBytes, endpoint = RELAY_ENDPOINT }) {
    this.conn = new RelayConnection({
      vaultId,
      clientId,
      toRole: 'host',
      relayKeyBytes,
      endpoint
    });
    this.vaultId = vaultId;
    this.clientId = clientId;
    this.endpoint = endpoint;
    this.running = false;
    this.timer = null;
  }

  start() {
    this.running = true;
    this.conn.markOpen();
    this.conn.send(JSON.stringify({ type: 'RELAY_HELLO' }));
    this.schedulePoll(120);
    return this.conn;
  }

  schedulePoll(delayMs = 350) {
    if (!this.running || this.timer) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      await this.pollOnce();
    }, delayMs);
  }

  async pollOnce() {
    if (!this.running || !this.conn.open) return;
    try {
      const url = `${this.endpoint}?action=poll&vault=${encodeURIComponent(this.vaultId)}&role=client&clientId=${encodeURIComponent(this.clientId)}`;
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        const ackKeys = [];
        for (const item of data.messages || []) {
          ackKeys.push(item.key);
          await this.conn.deliverEncrypted(item.payload);
        }
        if (ackKeys.length > 0) {
          await fetch(`${this.endpoint}?action=ack&vault=${encodeURIComponent(this.vaultId)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ keys: ackKeys })
          }).catch(() => {});
        }
        this.schedulePoll(data.hasMore ? 20 : 350);
        return;
      }
    } catch {
      // Retry slower on transient fetch error
    }
    this.schedulePoll(1200);
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = null;
    this.conn.close();
  }
}
