import { getToken } from './spotifyAuthService.js';

const SPCLIENT_BASE = 'https://gue1-spclient.spotify.com';
const DEALER_WS_BASE = 'wss://dealer.spotify.com/';

let ws = null;
let connectionId = null;
let observerDeviceId = null;
let reconnectTimer = null;
let pingTimer = null;
let observerRunning = false;
let observerConnected = false;

let queueState = {
  currentTrack: null,
  nextTracks: [],
  isPlaying: false,
  updatedAt: 0,
};

function extrairTrackId(uri) {
  if (!uri || typeof uri !== 'string') return null;
  const m = uri.match(/spotify:track:([a-zA-Z0-9]{22})/);
  return m ? m[1] : null;
}

function normalizarTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const uri = raw.uri || '';
  const id = extrairTrackId(uri);
  const meta = raw.metadata || {};
  const title = (meta.title || '').trim();
  const artist = (meta.artist_name || '').trim();
  const album = (meta.album_title || '').trim();
  if (!id && !title) return null;

  return {
    id,
    uri: uri || (id ? `spotify:track:${id}` : ''),
    title,
    artist,
    album,
    durationMs: Number(meta.duration || 0) || 0,
    imageUrl: (meta.image_url || '').trim(),
  };
}

function aplicarCluster(cluster) {
  if (!cluster || typeof cluster !== 'object') return false;
  const ps = cluster.player_state || cluster.playerState;
  if (!ps || typeof ps !== 'object') return false;

  const currentTrack = normalizarTrack(ps.track);
  const nextRaw = Array.isArray(ps.next_tracks) ? ps.next_tracks : [];
  const nextTracks = [];
  for (const item of nextRaw) {
    // Ignora delimitadores internos ou itens sem faixa real
    const uri = item?.uri || '';
    if (uri && !uri.startsWith('spotify:track:')) continue;
    const norm = normalizarTrack(item);
    if (norm && norm.title) {
      nextTracks.push(norm);
      if (nextTracks.length >= 5) break;
    }
  }

  queueState = {
    currentTrack,
    nextTracks,
    isPlaying: Boolean(ps.is_playing && !ps.is_paused),
    updatedAt: Date.now(),
  };
  return true;
}

function tentarParsePayload(payload) {
  if (!payload) return null;
  if (typeof payload === 'object') return payload;
  if (typeof payload !== 'string') return null;

  const trimmed = payload.trim();
  if (trimmed.startsWith('{')) {
    try { return JSON.parse(trimmed); } catch { return null; }
  }
  return null;
}

async function registrarObservador(token, connId) {
  if (!observerDeviceId) {
    observerDeviceId = `setupdeck_obs_${Math.random().toString(16).slice(2, 10)}`;
  }

  const putUrl = `${SPCLIENT_BASE}/connect-state/v1/devices/hobs_${observerDeviceId}`;
  const resp = await fetch(putUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'app-platform': 'WebPlayer',
      'X-Spotify-Connection-Id': connId,
    },
    body: JSON.stringify({
      member_type: 'CONNECT_STATE',
      device: {
        device_info: {
          capabilities: {
            can_be_player: false,
            hidden: true,
            needs_full_player_state: true,
          },
        },
      },
    }),
  });

  if (!resp.ok) return false;
  const text = await resp.text();
  if (text && text.trim().startsWith('{')) {
    try {
      const json = JSON.parse(text);
      if (aplicarCluster(json)) {
        console.log(`[QUEUE] Estado inicial recebido (próximas na fila: ${queueState.nextTracks.length}).`);
      }
    } catch {}
  }
  return true;
}

async function removerObservador(token, connId) {
  if (!observerDeviceId || !token || !connId) return;
  try {
    await fetch(`${SPCLIENT_BASE}/connect-state/v1/devices/hobs_${observerDeviceId}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Spotify-Connection-Id': connId,
      },
    });
  } catch {}
}

function agendarReconexao(atrasoMs = 15000) {
  if (!observerRunning || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (observerRunning) {
      startQueueObserver().catch(() => {});
    }
  }, atrasoMs);
}

export async function startQueueObserver() {
  if (process.env.VERCEL) return false;
  const spDc = (process.env.SP_DC || '').trim();
  if (!spDc) {
    stopQueueObserver();
    return false;
  }
  if (observerConnected && ws) return true;
  if (typeof globalThis.WebSocket !== 'function') {
    console.warn('[QUEUE] WebSocket nativo indisponível nesta versão do Node.js.');
    return false;
  }

  observerRunning = true;
  let token;
  try {
    token = await getToken();
  } catch {
    agendarReconexao(30000);
    return false;
  }

  try {
    if (ws) {
      try { ws.close(); } catch {}
      ws = null;
    }

    const socket = new globalThis.WebSocket(`${DEALER_WS_BASE}?access_token=${encodeURIComponent(token)}`);
    ws = socket;

    socket.addEventListener('open', () => {
      observerConnected = true;
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        try {
          if (socket.readyState === 1) {
            socket.send(JSON.stringify({ type: 'ping' }));
          }
        } catch {}
      }, 25000);
    });

    socket.addEventListener('message', async (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }

      const connId = msg?.headers?.['Spotify-Connection-Id'];
      if (connId && connId !== connectionId) {
        connectionId = connId;
        try {
          await registrarObservador(token, connId);
        } catch {}
        return;
      }

      const uri = msg?.uri || '';
      if (!uri.includes('connect-state')) return;

      const payloads = Array.isArray(msg?.payloads) ? msg.payloads : [];
      for (const p of payloads) {
        const parsed = tentarParsePayload(p);
        if (!parsed) continue;
        if (parsed.cluster && aplicarCluster(parsed.cluster)) {
          continue;
        }
        aplicarCluster(parsed);
      }
    });

    socket.addEventListener('close', () => {
      observerConnected = false;
      connectionId = null;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (ws === socket) ws = null;
      agendarReconexao(15000);
    });

    socket.addEventListener('error', () => {
      observerConnected = false;
    });

    return true;
  } catch (err) {
    console.warn('[QUEUE] Falha ao iniciar observador da fila:', err?.message || err);
    agendarReconexao(20000);
    return false;
  }
}

export async function stopQueueObserver() {
  observerRunning = false;
  observerConnected = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }

  const oldConn = connectionId;
  connectionId = null;

  if (oldConn && (process.env.SP_DC || '').trim()) {
    try {
      const token = await getToken();
      await removerObservador(token, oldConn);
    } catch {}
  }

  if (ws) {
    try { ws.close(); } catch {}
    ws = null;
  }

  queueState = {
    currentTrack: null,
    nextTracks: [],
    isPlaying: false,
    updatedAt: 0,
  };
}

export function getQueueState() {
  const configured = Boolean((process.env.SP_DC || '').trim());
  const ageMs = queueState.updatedAt ? Date.now() - queueState.updatedAt : null;
  const fresh = ageMs !== null && ageMs < 5 * 60 * 1000;

  return {
    configured,
    observerConnected,
    active: Boolean(configured && fresh && queueState.currentTrack),
    isPlaying: queueState.isPlaying,
    currentTrack: fresh ? queueState.currentTrack : null,
    nextTracks: fresh ? queueState.nextTracks : [],
    updatedAt: queueState.updatedAt || null,
  };
}
