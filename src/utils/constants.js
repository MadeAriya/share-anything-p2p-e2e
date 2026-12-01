// src/utils/constants.js

const IS_DEV = import.meta.env.DEV;
const WS_PROTOCOL = window.location.protocol === 'https:' ? 'wss:' : 'ws:';

// Supabase Realtime config (primary serverless signaling & presence)
export const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || '';
export const SUPABASE_ANON_KEY =
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
  import.meta.env.VITE_SUPABASE_ANON_KEY ||
  '';
export const HAS_SUPABASE = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

// Optional WebSocket fallback signaling server URL
export const SIGNALING_URL =
  import.meta.env.VITE_SIGNALING_URL ||
  (IS_DEV ? 'ws://localhost:3001' : `${WS_PROTOCOL}//${window.location.host}`);

export const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:3478' },
  { urls: 'stun:stun2.l.google.com:19302' },
  // Open Relay TURN server fallback for Symmetric NAT / Strict Firewalls
  {
    urls: 'turn:openrelay.metered.ca:80',
    username: 'openrelayproject',
    credential: 'openrelayproject'
  },
  {
    urls: 'turn:openrelay.metered.ca:443',
    username: 'openrelayproject',
    credential: 'openrelayproject'
  },
  {
    urls: 'turns:openrelay.metered.ca:443',
    username: 'openrelayproject',
    credential: 'openrelayproject'
  }
];

export const EVENTS = {
  CONNECTED: 'connected',
  DISCONNECTED: 'disconnected',
  TEXT_RECEIVED: 'text_received',
  FILE_PROGRESS: 'file_progress',
  FILE_RECEIVED: 'file_received',
  ERROR: 'error'
};
