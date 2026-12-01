// src/core/signaling.js
import { createClient } from '@supabase/supabase-js';
import { HAS_SUPABASE, SUPABASE_URL, SUPABASE_ANON_KEY } from '../utils/constants.js';

let sharedSupabaseClient = null;
function getSupabaseClient() {
  if (!sharedSupabaseClient && HAS_SUPABASE) {
    sharedSupabaseClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      realtime: {
        params: { eventsPerSecond: 20 }
      }
    });
  }
  return sharedSupabaseClient;
}

async function getHashedPublicIp() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch('https://api.ipify.org?format=json', { signal: controller.signal });
    if (!res.ok) return null;
    const { ip } = await res.json();
    if (!ip) return null;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`clipsync:${ip}`));
    return Array.from(new Uint8Array(digest))
      .slice(0, 8)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export class SignalingClient {
  constructor(wsUrl) {
    this.url = wsUrl;
    this.useSupabase = HAS_SUPABASE;
    this.supabase = this.useSupabase ? getSupabaseClient() : null;

    // WebSocket state (fallback mode)
    this.ws = null;
    this.reconnectTimeout = null;
    this.reconnectAttempts = 0;
    this.shouldReconnect = true;

    // Supabase channels
    this.nearbyChannel = null;
    this.roomChannel = null;
    this._peerJoinedEmitted = false;

    this.listeners = new Map();
    this.roomCode = null;
    this.isHost = false;
    this.clientId = crypto.randomUUID().slice(0, 8);
    this.deviceName = this._detectDeviceName();
  }

  _detectDeviceName() {
    const ua = navigator.userAgent;
    if (/Android/i.test(ua)) return 'Android Phone';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/iPad/i.test(ua)) return 'iPad';
    if (/Macintosh/i.test(ua)) return 'Mac';
    if (/Windows/i.test(ua)) return 'Windows PC';
    if (/Linux/i.test(ua)) return 'Linux PC';
    return 'Unknown Device';
  }

  async connect() {
    if (this.useSupabase) {
      return; // Supabase client manages its own WebSocket connection lazily per channel
    }

    return new Promise((resolve, reject) => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        resolve();
        return;
      }

      this.shouldReconnect = true;
      let settled = false;
      const ws = new WebSocket(this.url);
      this.ws = ws;

      const connectTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.close();
          reject(new Error('Signaling connection timed out'));
        }
      }, 8000);

      ws.onopen = () => {
        clearTimeout(connectTimer);
        this.reconnectAttempts = 0;
        if (this.reconnectTimeout) clearTimeout(this.reconnectTimeout);

        this.send({
          type: 'register_presence',
          clientId: this.clientId,
          deviceName: this.deviceName
        });

        if (!settled) {
          settled = true;
          resolve();
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'ping') {
            this.send({ type: 'pong' });
            return;
          }
          this.emit(msg.type, msg);
        } catch (e) {
          console.error('Failed to parse signaling message', e);
        }
      };

      ws.onclose = () => {
        clearTimeout(connectTimer);
        this.emit('disconnected');
        if (!settled) {
          settled = true;
          reject(new Error('Signaling connection closed'));
        }
        if (this.shouldReconnect) {
          this.attemptReconnect();
        }
      };

      ws.onerror = (err) => {
        console.error('Signaling WebSocket error', err);
      };
    });
  }

  attemptReconnect() {
    if (!this.roomCode || !this.shouldReconnect || this.useSupabase) return;
    if (this.reconnectAttempts >= 5) {
      this.emit('error', { message: 'Unable to reconnect to signaling server' });
      return;
    }

    const delay = Math.min(3000 * Math.pow(2, this.reconnectAttempts), 30000);
    this.reconnectAttempts += 1;

    this.reconnectTimeout = setTimeout(() => {
      if (!this.shouldReconnect || !this.roomCode) return;
      this.connect()
        .then(() => {
          if (this.roomCode) {
            this.send({
              type: this.isHost ? 'create_room' : 'join_room',
              code: this.roomCode
            });
          }
        })
        .catch(() => {});
    }, delay);
  }

  send(data) {
    if (this.useSupabase) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    }
  }

  async createRoom(code) {
    this.roomCode = code;
    this.isHost = true;
    this._peerJoinedEmitted = false;

    if (this.useSupabase) {
      await this._joinSupabaseRoom(code);
      this.emit('room_created', { code });
    } else {
      this.send({ type: 'create_room', code });
    }
  }

  async joinRoom(code) {
    this.roomCode = code;
    this.isHost = false;
    this._peerJoinedEmitted = false;

    if (this.useSupabase) {
      await this._joinSupabaseRoom(code);
    } else {
      this.send({ type: 'join_room', code });
    }
  }

  async _joinSupabaseRoom(code) {
    if (this.roomChannel) {
      await this.supabase.removeChannel(this.roomChannel);
      this.roomChannel = null;
    }

    const channel = this.supabase.channel(`room:${code}`, {
      config: {
        presence: { key: this.clientId },
        broadcast: { self: false }
      }
    });

    channel.on('broadcast', { event: 'relay' }, ({ payload }) => {
      this.emit('relay', { payload });
    });

    channel.on('presence', { event: 'sync' }, () => {
      const state = channel.presenceState();
      const peerIds = Object.keys(state).filter((id) => id !== this.clientId);

      if (peerIds.length >= 2) {
        this.emit('error', { message: 'Room is full (max 2 participants)' });
        return;
      }

      if (peerIds.length === 1 && !this._peerJoinedEmitted) {
        this._peerJoinedEmitted = true;
        this.emit('peer_joined', {});
      }
    });

    channel.on('presence', { event: 'leave' }, ({ key }) => {
      if (key !== this.clientId && this._peerJoinedEmitted) {
        this._peerJoinedEmitted = false;
        this.emit('peer_left', {});
      }
    });

    await new Promise((resolve, reject) => {
      channel.subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          await channel.track({
            clientId: this.clientId,
            isHost: this.isHost,
            joinedAt: Date.now()
          });
          resolve();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          reject(new Error(`Failed to subscribe to room channel (${status})`));
        }
      });
    });

    this.roomChannel = channel;
  }

  relay(payload) {
    if (this.useSupabase) {
      if (this.roomChannel) {
        this.roomChannel.send({
          type: 'broadcast',
          event: 'relay',
          payload
        });
      }
      return;
    }
    this.send({ type: 'relay', payload });
  }

  // --- Auto-Discovery Methods ---
  async requestNearby() {
    if (!this.useSupabase) {
      this.send({ type: 'get_nearby' });
      return;
    }

    if (this.nearbyChannel) return;
    const ipHash = await getHashedPublicIp();
    if (!ipHash) return;

    const channel = this.supabase.channel(`nearby:${ipHash}`, {
      config: {
        presence: { key: this.clientId },
        broadcast: { self: false }
      }
    });

    const emitNearby = () => {
      const state = channel.presenceState();
      const devices = [];
      for (const [key, entries] of Object.entries(state)) {
        if (key === this.clientId || !entries.length) continue;
        const latest = entries[0];
        devices.push({
          clientId: latest.clientId || key,
          deviceName: latest.deviceName || 'Nearby Device'
        });
      }
      this.emit('nearby_update', { devices });
    };

    channel.on('presence', { event: 'sync' }, emitNearby);
    channel.on('presence', { event: 'join' }, emitNearby);
    channel.on('presence', { event: 'leave' }, emitNearby);

    channel.on('broadcast', { event: 'invite' }, ({ payload }) => {
      if (payload && payload.targetClientId === this.clientId) {
        this.emit('invite_received', {
          fromClientId: payload.fromClientId,
          fromDeviceName: payload.fromDeviceName,
          roomCode: payload.roomCode
        });
      }
    });

    channel.subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        await channel.track({
          clientId: this.clientId,
          deviceName: this.deviceName
        });
      }
    });

    this.nearbyChannel = channel;
  }

  invitePeer(targetClientId, roomCode) {
    if (this.useSupabase) {
      if (this.nearbyChannel) {
        this.nearbyChannel.send({
          type: 'broadcast',
          event: 'invite',
          payload: {
            targetClientId,
            fromClientId: this.clientId,
            fromDeviceName: this.deviceName,
            roomCode
          }
        });
      }
      return;
    }
    this.send({ type: 'invite_peer', targetClientId, roomCode });
  }

  on(event, callback) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, []);
    }
    this.listeners.get(event).push(callback);
  }

  off(event, callback) {
    if (this.listeners.has(event)) {
      this.listeners.set(
        event,
        this.listeners.get(event).filter((cb) => cb !== callback)
      );
    }
  }

  emit(event, data) {
    if (this.listeners.has(event)) {
      this.listeners.get(event).forEach((cb) => cb(data));
    }
  }

  disconnect() {
    this.shouldReconnect = false;
    this.roomCode = null;
    this._peerJoinedEmitted = false;
    if (this.reconnectTimeout) clearTimeout(this.reconnectTimeout);

    if (this.useSupabase && this.supabase) {
      if (this.roomChannel) {
        this.supabase.removeChannel(this.roomChannel);
        this.roomChannel = null;
      }
      if (this.nearbyChannel) {
        this.supabase.removeChannel(this.nearbyChannel);
        this.nearbyChannel = null;
      }
    }

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
