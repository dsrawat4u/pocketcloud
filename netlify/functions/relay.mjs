import { getStore } from '@netlify/blobs';

const STORE_NAME = 'pocketcloud-relay';
const PRESENCE_TTL_MS = 45_000;
const MESSAGE_TTL_MS = 5 * 60_000;
const MAX_ENVELOPE_BYTES = 4_500_000; // Stay safely under Netlify's 6 MB buffered request limit

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store'
    }
  });
}

function validId(val) {
  return typeof val === 'string' && /^[a-zA-Z0-9_-]{3,80}$/.test(val);
}

function openRelayStore() {
  try {
    return getStore({ name: STORE_NAME, consistency: 'strong' });
  } catch {
    return getStore(STORE_NAME);
  }
}

export default async (req) => {
  const store = openRelayStore();
  const url = new URL(req.url);
  const action = url.searchParams.get('action') || '';
  const vault = url.searchParams.get('vault') || '';

  if (!validId(vault)) {
    return json({ error: 'Invalid vault identifier' }, 400);
  }

  try {
    if (action === 'heartbeat' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      const presenceKey = `presence/${vault}`;
      await store.setJSON(presenceKey, {
        ts: Date.now(),
        deviceName: String(body.deviceName || 'Home Vault').slice(0, 64),
        vaultLabel: String(body.vaultLabel || '').slice(0, 64)
      });

      const hostPrefix = `msg/${vault}/host/`;
      const listed = await store.list({ prefix: hostPrefix });
      const now = Date.now();
      let pending = 0;

      // Opportunistically prune expired messages (key ends with <seq>-<ts>-<nonce>)
      for (const blob of listed.blobs || []) {
        const parts = blob.key.split('/').pop()?.split('-') || [];
        const tsPart = Number(parts[1] || parts[0] || 0);
        if (tsPart && now - tsPart > MESSAGE_TTL_MS) {
          await store.delete(blob.key).catch(() => {});
        } else {
          pending += 1;
        }
      }

      return json({ ok: true, pending });
    }

    if (action === 'presence' && req.method === 'GET') {
      const presence = await store.get(`presence/${vault}`, { type: 'json' }).catch(() => null);
      const online = Boolean(presence && Date.now() - presence.ts < PRESENCE_TTL_MS);
      return json({
        online,
        deviceName: presence?.deviceName || null,
        vaultLabel: presence?.vaultLabel || null,
        ts: presence?.ts || null
      });
    }

    if (action === 'send' && req.method === 'POST') {
      const to = url.searchParams.get('to');
      const clientId = url.searchParams.get('clientId');
      if ((to !== 'host' && to !== 'client') || !validId(clientId)) {
        return json({ error: 'Invalid destination or clientId' }, 400);
      }

      const rawText = await req.text();
      if (!rawText || rawText.length > MAX_ENVELOPE_BYTES) {
        return json({ error: 'Payload empty or exceeds relay limit' }, 413);
      }

      const seq = String(url.searchParams.get('seq') || '0').replace(/[^0-9]/g, '').padStart(10, '0');
      const nonce = crypto.randomUUID().slice(0, 8);
      const key = `msg/${vault}/${to}/${clientId}/${seq}-${Date.now()}-${nonce}`;
      await store.set(key, rawText);
      return json({ ok: true, key });
    }

    if (action === 'poll' && req.method === 'GET') {
      const role = url.searchParams.get('role');
      const clientId = url.searchParams.get('clientId') || '';
      if (role !== 'host' && role !== 'client') {
        return json({ error: 'Invalid role' }, 400);
      }
      if (role === 'client' && !validId(clientId)) {
        return json({ error: 'Invalid clientId' }, 400);
      }

      const prefix = role === 'host' ? `msg/${vault}/host/` : `msg/${vault}/client/${clientId}/`;
      const listed = await store.list({ prefix });
      const keys = (listed.blobs || []).map((b) => b.key).sort();

      const messages = [];
      let totalBytes = 0;
      const now = Date.now();

      for (const key of keys) {
        const parts = key.split('/');
        const senderClientId = parts[3];
        const fileParts = (parts[4] || '').split('-');
        const tsPart = Number(fileParts[1] || fileParts[0] || 0);
        if (tsPart && now - tsPart > MESSAGE_TTL_MS) {
          await store.delete(key).catch(() => {});
          continue;
        }

        const payload = await store.get(key, { type: 'text' }).catch(() => null);
        if (!payload) continue;
        if (messages.length > 0 && totalBytes + payload.length > 3_500_000) {
          break; // Leave remaining messages for the next immediate poll
        }
        totalBytes += payload.length;
        messages.push({ key, clientId: senderClientId, payload });
      }

      return json({
        messages,
        hasMore: keys.length > messages.length
      });
    }

    if (action === 'ack' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      const keys = Array.isArray(body.keys) ? body.keys : [];
      const prefix = `msg/${vault}/`;
      await Promise.all(
        keys
          .filter((k) => typeof k === 'string' && k.startsWith(prefix))
          .map((k) => store.delete(k).catch(() => {}))
      );
      return json({ ok: true });
    }

    return json({ error: 'Unknown action' }, 404);
  } catch (err) {
    return json({ error: err?.message || 'Relay error' }, 500);
  }
};
