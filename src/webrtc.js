import { createNonce, sha256Hex, signChallenge, verifyChallenge } from './crypto.js';
import {
  CHUNK_SIZE,
  MSG,
  createId,
  decodeChunkFrame,
  encodeChunkFrame,
  isBinaryChunkFrame,
  parseControlMessage
} from './protocol.js';
import { RelayClientLoop, RelayHostLoop, checkRelayPresence } from './relay.js';

export const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' }
];

/**
 * Build PeerJS options using user-configured ICE/TURN and optional custom signaling server.
 * @param {{ turnUrl?: string, turnUser?: string, turnPass?: string, peerHost?: string, peerPort?: number, peerPath?: string }} [netConfig]
 */
export function buildPeerOptions(netConfig = {}) {
  const iceServers = [...DEFAULT_ICE_SERVERS];
  if (netConfig.turnUrl && netConfig.turnUrl.trim()) {
    const turnEntry = { urls: netConfig.turnUrl.trim() };
    if (netConfig.turnUser) turnEntry.username = netConfig.turnUser.trim();
    if (netConfig.turnPass) turnEntry.credential = netConfig.turnPass;
    iceServers.push(turnEntry);
  }

  const options = {
    debug: 1,
    config: { iceServers }
  };

  if (netConfig.peerHost && netConfig.peerHost.trim()) {
    options.host = netConfig.peerHost.trim();
    options.port = Number(netConfig.peerPort) || 443;
    options.path = netConfig.peerPath?.trim() || '/';
    options.secure = options.port === 443;
  }

  return options;
}

/**
 * Send a Blob over a PeerJS DataConnection in 64 KB framed chunks with backpressure handling.
 */
async function sendBlobInChunks(conn, transferId, blob, onProgress) {
  const dc = conn.dataChannel;
  const chunkSize = conn.chunkSize || CHUNK_SIZE;
  const total = blob.size;
  let offset = 0;
  let chunkIndex = 0;

  while (offset < total) {
    if (!conn.open) {
      throw new Error('Connection closed during transfer');
    }

    // Backpressure guard for WebRTC DataChannel (512 KB high-water mark)
    if (dc && dc.bufferedAmount > 512 * 1024) {
      await waitForBufferDrain(dc);
    }

    const end = Math.min(offset + chunkSize, total);
    const slice = await blob.slice(offset, end).arrayBuffer();
    const frame = encodeChunkFrame(transferId, chunkIndex, slice);
    conn.send(frame);

    offset = end;
    chunkIndex += 1;
    onProgress?.(offset, total);

    // Yield periodically to keep UI and heartbeats responsive on mobile Safari
    if (chunkIndex % 16 === 0) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  await conn.flush?.();
}

function waitForBufferDrain(dc) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      dc.removeEventListener?.('bufferedamountlow', done);
      clearTimeout(timer);
      resolve();
    };
    try {
      dc.bufferedAmountLowThreshold = 128 * 1024;
      dc.addEventListener?.('bufferedamountlow', done);
    } catch {
      // Fallback to timer polling
    }
    const timer = setTimeout(done, 40);
  });
}

function ensurePeerLibrary() {
  if (typeof globalThis.Peer !== 'function') {
    throw new Error('PeerJS library failed to load. Check your internet connection.');
  }
}

/**
 * Home Vault Host session — listens for authenticated remote clients and serves files from VaultStore.
 */
export class VaultHostSession {
  constructor({
    peerId,
    authKeyBytes,
    relayKeyBytes = null,
    enableRelay = true,
    vaultLabel,
    deviceName,
    vaultStore,
    netConfig,
    onStatus,
    onLog,
    onVaultChange
  }) {
    this.peerId = peerId;
    this.authKeyBytes = authKeyBytes;
    this.relayKeyBytes = relayKeyBytes;
    this.enableRelay = enableRelay;
    this.vaultLabel = vaultLabel;
    this.deviceName = deviceName;
    this.vaultStore = vaultStore;
    this.netConfig = netConfig || {};
    this.onStatus = onStatus || (() => {});
    this.onLog = onLog || (() => {});
    this.onVaultChange = onVaultChange || (() => {});

    this.peer = null;
    this.relayLoop = null;
    this.destroyed = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.clients = new Map(); // conn -> { authenticated, nonce, clientName, uploads: Map }
    this.screenStream = null;
    this.mediaCalls = new Set();
    this.screenTimer = null;
    this.onScreenStateChange = null;
  }

  start() {
    ensurePeerLibrary();
    this.destroyed = false;
    this.onStatus({ state: 'connecting', message: 'Connecting to signaling network...', activeClients: 0 });

    const options = buildPeerOptions(this.netConfig);
    this.peer = new globalThis.Peer(this.peerId, options);

    if (this.enableRelay && this.relayKeyBytes) {
      this.relayLoop = new RelayHostLoop({
        vaultId: this.peerId,
        relayKeyBytes: this.relayKeyBytes,
        deviceName: this.deviceName,
        vaultLabel: this.vaultLabel,
        onConnection: (conn) => this.handleIncomingConnection(conn),
        onLog: (msg) => this.onLog(msg)
      });
      this.relayLoop.start();
    }

    this.peer.on('open', (id) => {
      this.reconnectAttempts = 0;
      this.onLog(`Home Vault online (ID: ${id.slice(0, 12)}...)`);
      this.emitStatus('online', 'Vault online & waiting for connections');
    });

    this.peer.on('connection', (conn) => {
      this.handleIncomingConnection(conn);
    });

    this.peer.on('disconnected', () => {
      if (this.destroyed) return;
      this.emitStatus('reconnecting', 'Signaling disconnected, reconnecting...');
      this.scheduleReconnect();
    });

    this.peer.on('error', (err) => {
      this.onLog(`Network notice: ${err?.type || err?.message || 'Peer error'}`);
      if (err?.type === 'unavailable-id') {
        this.emitStatus('error', 'This Vault Name+Password is already active on another tab or device.');
      } else if (err?.type === 'network' || err?.type === 'server-error' || err?.type === 'socket-error') {
        this.scheduleReconnect();
      } else {
        this.emitStatus('error', err?.message || 'Connection error');
      }
    });
  }

  scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer) return;
    const delay = Math.min(30_000, 1500 * Math.pow(1.6, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.destroyed || !this.peer) return;
      try {
        if (this.peer.destroyed) {
          this.start();
        } else if (this.peer.disconnected) {
          this.peer.reconnect();
        }
      } catch {
        this.start();
      }
    }, delay);
  }

  emitStatus(state, message) {
    let activeClients = 0;
    for (const ctx of this.clients.values()) {
      if (ctx.authenticated) activeClients += 1;
    }
    this.onStatus({ state, message, activeClients });
  }

  handleIncomingConnection(conn) {
    const ctx = {
      authenticated: false,
      nonce: createNonce(24),
      clientName: 'Remote Device',
      uploads: new Map()
    };
    this.clients.set(conn, ctx);

    conn.on('open', () => {
      conn.send(JSON.stringify({ type: MSG.AUTH_CHALLENGE, nonce: ctx.nonce }));
    });

    conn.on('data', async (raw) => {
      try {
        if (isBinaryChunkFrame(raw)) {
          if (!ctx.authenticated) return;
          const { transferId, payload } = decodeChunkFrame(raw);
          const upload = ctx.uploads.get(transferId);
          if (upload) {
            upload.chunks.push(new Uint8Array(payload));
            upload.received += payload.byteLength;
          }
          return;
        }

        const msg = parseControlMessage(raw);
        if (!msg) return;
        await this.handleControl(conn, ctx, msg);
      } catch (err) {
        conn.send(JSON.stringify({ type: MSG.ERROR, error: err.message || 'Vault error' }));
      }
    });

    const cleanup = () => {
      this.clients.delete(conn);
      this.emitStatus(this.peer?.open ? 'online' : 'reconnecting', 'Vault online & waiting for connections');
    };
    conn.on('close', cleanup);
    conn.on('error', cleanup);
  }

  async handleControl(conn, ctx, msg) {
    if (!ctx.authenticated) {
      if (msg.type === MSG.RELAY_HELLO) {
        return;
      }
      if (msg.type !== MSG.AUTH_RESPONSE) {
        conn.send(JSON.stringify({ type: MSG.AUTH_FAIL, reason: 'Authentication required' }));
        conn.close();
        return;
      }
      const ok = await verifyChallenge(this.authKeyBytes, ctx.nonce, msg.signature);
      if (!ok) {
        this.onLog('Blocked unauthorized connection attempt');
        conn.send(JSON.stringify({ type: MSG.AUTH_FAIL, reason: 'Invalid vault password' }));
        setTimeout(() => conn.close(), 100);
        return;
      }
      ctx.authenticated = true;
      ctx.clientName = String(msg.clientName || 'Remote Device').slice(0, 48);
      this.onLog(`Connected: ${ctx.clientName}`);
      this.emitStatus('online', `Connected to ${ctx.clientName}`);
      conn.send(
        JSON.stringify({
          type: MSG.AUTH_OK,
          vaultLabel: this.vaultLabel,
          deviceName: this.deviceName,
          storageStats: await this.vaultStore.getStats()
        })
      );
      if (this.screenStream) {
        conn.send(JSON.stringify({ type: MSG.SCREEN_START }));
      }
      return;
    }

    switch (msg.type) {
      case MSG.PING: {
        conn.send(
          JSON.stringify({
            type: MSG.PONG,
            ts: msg.ts,
            storageStats: await this.vaultStore.getStats()
          })
        );
        break;
      }
      case MSG.LIST_FILES: {
        await this.vaultStore.refreshFromDriver?.();
        const listing = await this.vaultStore.list(msg.folder || '/');
        conn.send(JSON.stringify({ type: MSG.FILES_LIST, requestId: msg.requestId, ...listing }));
        break;
      }
      case MSG.MKDIR: {
        const path = await this.vaultStore.createFolder(msg.path);
        this.onLog(`Folder created: ${path}`);
        this.onVaultChange();
        conn.send(JSON.stringify({ type: MSG.MKDIR_OK, requestId: msg.requestId, path }));
        break;
      }
      case MSG.DELETE_FILE: {
        const deleted = await this.vaultStore.deleteFile(msg.id);
        if (deleted) {
          this.onLog(`Deleted file ${msg.id.slice(0, 8)}`);
          this.onVaultChange();
        }
        conn.send(JSON.stringify({ type: MSG.DELETE_OK, requestId: msg.requestId, id: msg.id, deleted }));
        break;
      }
      case MSG.RENAME_FILE: {
        const item = await this.vaultStore.renameFile(msg.id, msg.name);
        this.onVaultChange();
        conn.send(JSON.stringify({ type: MSG.RENAME_OK, requestId: msg.requestId, item }));
        break;
      }
      case MSG.UPLOAD_START: {
        ctx.uploads.set(msg.transferId, {
          name: msg.name,
          folder: msg.folder || '/',
          mimeType: msg.mimeType || 'application/octet-stream',
          size: Number(msg.size) || 0,
          sha256: msg.sha256 || null,
          thumbnail: msg.thumbnail || null,
          chunks: [],
          received: 0
        });
        conn.send(JSON.stringify({ type: MSG.UPLOAD_ACK, transferId: msg.transferId, accepted: true }));
        break;
      }
      case MSG.UPLOAD_COMPLETE: {
        const upload = ctx.uploads.get(msg.transferId);
        ctx.uploads.delete(msg.transferId);
        if (!upload) {
          conn.send(
            JSON.stringify({
              type: MSG.UPLOAD_VERIFIED,
              transferId: msg.transferId,
              ok: false,
              error: 'Upload session expired'
            })
          );
          return;
        }
        try {
          const item = await this.vaultStore.putFile({
            name: upload.name,
            folder: upload.folder,
            mimeType: upload.mimeType,
            size: upload.size,
            data: upload.chunks,
            expectedSha256: upload.sha256,
            thumbnail: upload.thumbnail
          });
          this.onLog(`Saved ${item.name} (${formatCompactBytes(item.size)})`);
          this.onVaultChange();
          conn.send(
            JSON.stringify({
              type: MSG.UPLOAD_VERIFIED,
              transferId: msg.transferId,
              ok: true,
              item,
              storageStats: await this.vaultStore.getStats()
            })
          );
        } catch (err) {
          conn.send(
            JSON.stringify({
              type: MSG.UPLOAD_VERIFIED,
              transferId: msg.transferId,
              ok: false,
              error: err.message || 'Failed to save file'
            })
          );
        }
        break;
      }
      case MSG.DOWNLOAD_START: {
        const result = await this.vaultStore.getFile(msg.fileId);
        if (!result) {
          conn.send(
            JSON.stringify({
              type: MSG.DOWNLOAD_META,
              transferId: msg.transferId,
              error: 'File not found in vault'
            })
          );
          return;
        }
        conn.send(JSON.stringify({ type: MSG.DOWNLOAD_META, transferId: msg.transferId, item: result.item }));
        await sendBlobInChunks(conn, msg.transferId, result.blob);
        conn.send(JSON.stringify({ type: MSG.DOWNLOAD_COMPLETE, transferId: msg.transferId }));
        this.onLog(`Sent ${result.item.name} to ${ctx.clientName}`);
        break;
      }
      case MSG.SCREEN_SUBSCRIBE: {
        if (this.screenStream && this.peer?.open && msg.mediaPeerId) {
          try {
            const call = this.peer.call(msg.mediaPeerId, this.screenStream);
            this.mediaCalls.add(call);
            call.on('close', () => this.mediaCalls.delete(call));
            call.on('error', () => this.mediaCalls.delete(call));
            this.onLog(`Streaming live screen video to ${ctx.clientName}`);
          } catch (err) {
            this.onLog(`Screen video call failed: ${err.message}`);
          }
        }
        break;
      }
      default:
        break;
    }
  }

  notifyClientsUpdated() {
    for (const [conn, ctx] of this.clients.entries()) {
      if (ctx.authenticated && conn.open) {
        try {
          conn.send(JSON.stringify({ type: MSG.VAULT_UPDATED }));
        } catch {
          // Ignore send errors on closing connections
        }
      }
    }
  }

  startScreenShare(stream) {
    this.stopScreenShare();
    this.screenStream = stream;
    const track = stream.getVideoTracks()[0];
    if (track) {
      track.addEventListener('ended', () => {
        if (this.screenStream) {
          this.onLog('ScreenTime ended by user or device OS');
          this.stopScreenShare('ended');
        }
      });
    }
    this.onLog('ScreenTime started');
    this.onScreenStateChange?.(true);

    for (const [conn, ctx] of this.clients.entries()) {
      if (ctx.authenticated && conn.open) {
        conn.send(JSON.stringify({ type: MSG.SCREEN_START }));
      }
    }

    // Relay snapshot loop for clients connected via Encrypted Relay (e.g. SIM <-> Wi-Fi)
    if (typeof document !== 'undefined') {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0.01;pointer-events:none;';
      document.body.appendChild(video);
      video.srcObject = stream;
      video.play().catch(() => {});
      this._screenVideoEl = video;

      const canvas = document.createElement('canvas');
      let busy = false;

      const captureAndSend = async () => {
        if (!this.screenStream || busy) return;
        if (video.paused) {
          await video.play().catch(() => {});
        }
        if (video.videoWidth === 0) return;

        const relayClients = Array.from(this.clients.entries()).filter(
          ([c, ctx]) => ctx.authenticated && c.open && !c.dataChannel && typeof c.flush === 'function'
        );
        if (relayClients.length === 0) return;

        busy = true;
        try {
          const scale = Math.min(1, 720 / video.videoWidth);
          canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
          canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
          const ctx2d = canvas.getContext('2d');
          if (ctx2d) {
            ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
            const dataUrl = canvas.toDataURL('image/jpeg', 0.52);
            const payload = JSON.stringify({ type: MSG.SCREEN_FRAME, dataUrl, ts: Date.now() });
            await Promise.all(
              relayClients.map(([c]) => Promise.resolve(c.send(payload)).catch(() => {}))
            );
          }
        } finally {
          busy = false;
        }
      };

      // Use a Web Worker timer when available so backgrounded desktop tabs aren't throttled
      if (typeof Worker === 'function' && typeof Blob === 'function') {
        try {
          const workerCode = 'setInterval(() => postMessage("tick"), 1200);';
          const workerUrl = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }));
          const worker = new Worker(workerUrl);
          worker.onmessage = captureAndSend;
          this._screenWorker = { worker, workerUrl };
          return;
        } catch {
          // Fall back to main-thread interval
        }
      }

      this.screenTimer = setInterval(captureAndSend, 1200);
    }
  }

  stopScreenShare(reason = 'manual') {
    clearInterval(this.screenTimer);
    this.screenTimer = null;
    if (this._screenWorker) {
      try {
        this._screenWorker.worker.terminate();
        URL.revokeObjectURL(this._screenWorker.workerUrl);
      } catch {}
      this._screenWorker = null;
    }
    if (this._screenVideoEl) {
      try {
        this._screenVideoEl.srcObject = null;
        this._screenVideoEl.remove();
      } catch {}
      this._screenVideoEl = null;
    }
    for (const call of this.mediaCalls) {
      try {
        call.close();
      } catch {}
    }
    this.mediaCalls.clear();
    if (this.screenStream) {
      for (const track of this.screenStream.getTracks()) {
        try {
          track.stop();
        } catch {}
      }
      this.screenStream = null;
      this.onLog('ScreenTime stopped');
      this.onScreenStateChange?.(false);
      for (const [conn, ctx] of this.clients.entries()) {
        if (ctx.authenticated && conn.open) {
          try {
            conn.send(JSON.stringify({ type: MSG.SCREEN_STOP, reason }));
          } catch {}
        }
      }
    }
  }

  stop() {
    this.stopScreenShare();
    this.destroyed = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.relayLoop) {
      this.relayLoop.stop();
      this.relayLoop = null;
    }
    for (const conn of this.clients.keys()) {
      try {
        conn.close();
      } catch {
        // Ignore close error
      }
    }
    this.clients.clear();
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignore destroy error
      }
      this.peer = null;
    }
    this.onStatus({ state: 'offline', message: 'Vault offline', activeClients: 0 });
  }
}

/**
 * Remote Client session — connects to an online Home Vault and runs RPC + chunked file transfers.
 */
export class RemoteClientSession {
  constructor({
    targetPeerId,
    authKeyBytes,
    relayKeyBytes = null,
    enableRelay = true,
    clientName,
    netConfig,
    onStatus,
    onVaultUpdated,
    onScreenStream,
    onScreenFrame,
    onScreenStop
  }) {
    this.targetPeerId = targetPeerId;
    this.authKeyBytes = authKeyBytes;
    this.relayKeyBytes = relayKeyBytes;
    this.enableRelay = enableRelay;
    this.clientName = clientName || 'Remote Browser';
    this.netConfig = netConfig || {};
    this.onStatus = onStatus || (() => {});
    this.onVaultUpdated = onVaultUpdated || (() => {});
    this.onScreenStream = onScreenStream || (() => {});
    this.onScreenFrame = onScreenFrame || (() => {});
    this.onScreenStop = onScreenStop || (() => {});

    this.peer = null;
    this.conn = null;
    this.mediaCall = null;
    this.relayLoop = null;
    this.transport = 'p2p';
    this.pingTimer = null;
    this.pendingRequests = new Map();
    this.pendingUploads = new Map();
    this.pendingDownloads = new Map();
    this.closed = false;
  }

  async connect() {
    this.closed = false;
    if (this.netConfig?.forceRelay && this.enableRelay && this.relayKeyBytes) {
      return await this.connectRelay();
    }
    try {
      return await this.connectWebRTC();
    } catch (p2pErr) {
      if (p2pErr?.isAuthError || this.closed || !this.enableRelay || !this.relayKeyBytes) {
        throw p2pErr;
      }

      this.onStatus({ state: 'connecting', message: 'Direct P2P blocked — checking Encrypted Relay...' });
      const presence = await checkRelayPresence(this.targetPeerId);
      if (!presence.available) {
        throw new Error(`Direct P2P failed (${p2pErr.message}) and Relay endpoint is unavailable.`);
      }
      if (!presence.online) {
        throw new Error(
          `Home Vault is offline on both P2P and Encrypted Relay. Open v2.2 on the Home Vault device, tap "Start Home Vault", and check that Activity Log says "Encrypted Relay standby active".`
        );
      }
      return await this.connectRelay();
    }
  }

  attachConnection(conn, transportLabel, timeout, fail, resolve) {
    let settled = false;
    const finishFail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      fail(err);
    };

    conn.on('data', async (raw) => {
      if (isBinaryChunkFrame(raw)) {
        const { transferId, payload } = decodeChunkFrame(raw);
        const dl = this.pendingDownloads.get(transferId);
        if (dl) {
          dl.chunks.push(new Uint8Array(payload));
          dl.received += payload.byteLength;
          dl.onProgress?.(dl.received, dl.item?.size || dl.received);
        }
        return;
      }

      const msg = parseControlMessage(raw);
      if (!msg) return;

      if (msg.type === MSG.AUTH_CHALLENGE) {
        const signature = await signChallenge(this.authKeyBytes, msg.nonce);
        conn.send(
          JSON.stringify({
            type: MSG.AUTH_RESPONSE,
            signature,
            clientName: this.clientName
          })
        );
        return;
      }

      if (msg.type === MSG.AUTH_OK) {
        clearTimeout(timeout);
        if (!settled) {
          settled = true;
          this.transport = transportLabel;
          this.startHeartbeat();
          this.onStatus({
            state: 'connected',
            transport: transportLabel,
            message: `Connected to ${msg.deviceName} (${transportLabel === 'relay' ? 'Encrypted Relay' : 'Direct P2P'})`
          });
          resolve({ ...msg, transport: transportLabel });
        }
        return;
      }

      if (msg.type === MSG.AUTH_FAIL) {
        const authErr = new Error(msg.reason || 'Authentication failed');
        authErr.isAuthError = true;
        finishFail(authErr);
        return;
      }

      this.routeMessage(msg);
    });

    conn.on('close', () => {
      this.stopHeartbeat();
      if (!settled) {
        finishFail(new Error('Connection closed before handshake completed'));
      } else {
        this.onStatus({ state: 'disconnected', message: 'Disconnected from Home Vault' });
        this.rejectAllPending(new Error('Connection lost'));
      }
    });

    conn.on('error', (err) => {
      finishFail(new Error(err?.message || 'Connection failed'));
    });

    return () => settled;
  }

  connectWebRTC() {
    ensurePeerLibrary();
    this.onStatus({ state: 'connecting', message: 'Contacting signaling server...' });

    return new Promise((resolve, reject) => {
      let rejected = false;
      const fail = (err) => {
        if (rejected) return;
        rejected = true;
        clearTimeout(timeout);
        try {
          this.conn?.close();
        } catch {}
        try {
          this.peer?.destroy();
        } catch {}
        this.conn = null;
        this.peer = null;
        reject(err);
      };

      const timeout = setTimeout(() => {
        fail(new Error('Timed out reaching Home Vault via P2P.'));
      }, 6_500);

      const options = buildPeerOptions(this.netConfig);
      this.peer = new globalThis.Peer(undefined, options);

      this.peer.on('open', () => {
        if (this.closed) return;
        this.onStatus({ state: 'connecting', message: 'Opening encrypted P2P tunnel to Home Vault...' });
        this.conn = this.peer.connect(this.targetPeerId, { reliable: true });
        this.attachConnection(this.conn, 'p2p', timeout, fail, resolve);
      });

      this.peer.on('call', (call) => {
        this.mediaCall = call;
        call.answer();
        call.on('stream', (stream) => {
          this.onScreenStream(stream);
        });
        call.on('close', () => {
          this.onScreenStop();
        });
      });

      this.peer.on('error', (err) => {
        if (err?.type === 'peer-unavailable') {
          fail(new Error('Home Vault is offline or Vault Name/Password did not match.'));
        } else {
          fail(new Error(err?.message || 'Signaling error'));
        }
      });
    });
  }

  connectRelay() {
    this.onStatus({ state: 'connecting', message: 'Connecting via Netlify Encrypted Relay...' });
    return new Promise((resolve, reject) => {
      const fail = (err) => {
        clearTimeout(timeout);
        this.disconnect();
        reject(err);
      };
      const timeout = setTimeout(() => {
        fail(new Error('Timed out waiting for Home Vault over Relay.'));
      }, 25_000);

      this.relayLoop = new RelayClientLoop({
        vaultId: this.targetPeerId,
        clientId: createId(),
        relayKeyBytes: this.relayKeyBytes
      });
      this.conn = this.relayLoop.start();
      this.attachConnection(this.conn, 'relay', timeout, fail, resolve);
    });
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      if (this.conn?.open) {
        this.conn.send(JSON.stringify({ type: MSG.PING, ts: Date.now() }));
      }
    }, 15_000);
  }

  stopHeartbeat() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  routeMessage(msg) {
    if (msg.type === MSG.VAULT_UPDATED) {
      this.onVaultUpdated();
      return;
    }

    if (msg.type === MSG.SCREEN_START) {
      if (this.transport === 'p2p' && this.peer?.id && this.conn?.open) {
        this.conn.send(JSON.stringify({ type: MSG.SCREEN_SUBSCRIBE, mediaPeerId: this.peer.id }));
      }
      return;
    }

    if (msg.type === MSG.SCREEN_FRAME) {
      if (msg.dataUrl) this.onScreenFrame(msg.dataUrl);
      return;
    }

    if (msg.type === MSG.SCREEN_STOP) {
      this.onScreenStop(msg.reason || 'manual');
      return;
    }

    if (msg.type === MSG.PONG) {
      this.onStatus({ state: 'connected', storageStats: msg.storageStats, latencyMs: Date.now() - msg.ts });
      return;
    }

    if (msg.requestId && this.pendingRequests.has(msg.requestId)) {
      const { resolve } = this.pendingRequests.get(msg.requestId);
      this.pendingRequests.delete(msg.requestId);
      resolve(msg);
      return;
    }

    if (msg.type === MSG.UPLOAD_ACK || msg.type === MSG.UPLOAD_VERIFIED) {
      const up = this.pendingUploads.get(msg.transferId);
      if (!up) return;
      if (msg.type === MSG.UPLOAD_ACK) {
        up.onAck(msg);
      } else {
        this.pendingUploads.delete(msg.transferId);
        up.onDone(msg);
      }
      return;
    }

    if (msg.type === MSG.DOWNLOAD_META || msg.type === MSG.DOWNLOAD_COMPLETE) {
      const dl = this.pendingDownloads.get(msg.transferId);
      if (!dl) return;
      if (msg.type === MSG.DOWNLOAD_META) {
        if (msg.error) {
          this.pendingDownloads.delete(msg.transferId);
          dl.reject(new Error(msg.error));
        } else {
          dl.item = msg.item;
        }
      } else {
        this.pendingDownloads.delete(msg.transferId);
        dl.finish();
      }
    }
  }

  sendRpc(payload, timeoutMs = 15_000) {
    if (!this.conn?.open) {
      return Promise.reject(new Error('Not connected to Home Vault'));
    }
    const requestId = createId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error('Request timed out'));
      }, timeoutMs);

      this.pendingRequests.set(requestId, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });

      this.conn.send(JSON.stringify({ ...payload, requestId }));
    });
  }

  listFiles(folder = '/') {
    return this.sendRpc({ type: MSG.LIST_FILES, folder });
  }

  createFolder(path) {
    return this.sendRpc({ type: MSG.MKDIR, path });
  }

  deleteFile(id) {
    return this.sendRpc({ type: MSG.DELETE_FILE, id });
  }

  renameFile(id, name) {
    return this.sendRpc({ type: MSG.RENAME_FILE, id, name });
  }

  async uploadFile({ file, folder = '/', thumbnail = null, onProgress }) {
    if (!this.conn?.open) throw new Error('Not connected to Home Vault');
    const transferId = createId();
    const sha256 = await sha256Hex(file);

    let verifiedPromise;
    const ackPromise = new Promise((resolve, reject) => {
      verifiedPromise = new Promise((resDone, rejDone) => {
        this.pendingUploads.set(transferId, {
          onAck: (ackMsg) => (ackMsg.accepted ? resolve(ackMsg) : reject(new Error(ackMsg.reason || 'Rejected'))),
          onDone: (doneMsg) => (doneMsg.ok ? resDone(doneMsg) : rejDone(new Error(doneMsg.error || 'Verification failed'))),
          reject: (err) => {
            reject(err);
            rejDone(err);
          }
        });
      });
    });

    this.conn.send(
      JSON.stringify({
        type: MSG.UPLOAD_START,
        transferId,
        name: file.name,
        folder,
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        sha256,
        thumbnail
      })
    );

    await ackPromise;
    await sendBlobInChunks(this.conn, transferId, file, onProgress);
    this.conn.send(JSON.stringify({ type: MSG.UPLOAD_COMPLETE, transferId }));

    return verifiedPromise;
  }

  downloadFile(fileId, onProgress) {
    if (!this.conn?.open) {
      return Promise.reject(new Error('Not connected to Home Vault'));
    }
    const transferId = createId();
    return new Promise((resolve, reject) => {
      const entry = {
        item: null,
        chunks: [],
        received: 0,
        onProgress,
        reject,
        finish: async () => {
          try {
            const item = entry.item;
            const blob = new Blob(entry.chunks, { type: item?.mimeType || 'application/octet-stream' });
            if (item?.sha256) {
              const actual = await sha256Hex(blob);
              if (actual !== item.sha256) {
                return reject(new Error('Downloaded file checksum mismatch'));
              }
            }
            resolve({ item, blob });
          } catch (err) {
            reject(err);
          }
        }
      };
      this.pendingDownloads.set(transferId, entry);
      this.conn.send(JSON.stringify({ type: MSG.DOWNLOAD_START, transferId, fileId }));
    });
  }

  rejectAllPending(err) {
    for (const p of this.pendingRequests.values()) p.reject(err);
    this.pendingRequests.clear();
    for (const u of this.pendingUploads.values()) u.reject?.(err);
    this.pendingUploads.clear();
    for (const d of this.pendingDownloads.values()) d.reject(err);
    this.pendingDownloads.clear();
  }

  disconnect() {
    this.closed = true;
    this.stopHeartbeat();
    this.rejectAllPending(new Error('Disconnected'));
    try {
      this.mediaCall?.close();
    } catch {}
    this.mediaCall = null;
    if (this.relayLoop) {
      this.relayLoop.stop();
      this.relayLoop = null;
    }
    try {
      this.conn?.close();
    } catch {
      // Ignore
    }
    try {
      this.peer?.destroy();
    } catch {
      // Ignore
    }
    this.conn = null;
    this.peer = null;
    this.onStatus({ state: 'disconnected', message: 'Disconnected' });
  }
}

function formatCompactBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
