// server/index.js
import { WebSocketServer, WebSocket } from 'ws';
import roomManager from './room-manager.js';
import http from 'http';

const PORT = Number(process.env.PORT) || 3001;
const HOST = '0.0.0.0';

function extractClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded.length > 0) {
    return String(forwarded[0]).split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'ClipSync Signaling Server' }));
    return;
  }

  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({
  server,
  maxPayload: 64 * 1024 // 64KB max signaling payload
});

wss.on('error', (err) => {
  console.error('WebSocketServer error:', err);
});

wss.on('connection', (ws, req) => {
  const clientIp = extractClientIp(req);
  let currentRoom = null;
  ws.isAlive = true;
  ws._cleanedUp = false;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (messageAsString) => {
    try {
      const msg = JSON.parse(messageAsString);
      if (!msg || typeof msg.type !== 'string') {
        return sendTo(ws, { type: 'error', message: 'Invalid message format' });
      }

      switch (msg.type) {
        case 'pong': {
          ws.isAlive = true;
          break;
        }

        case 'create_room': {
          const { code } = msg;
          if (!code || typeof code !== 'string' || code.length > 16) {
            return sendTo(ws, { type: 'error', message: 'Invalid room code' });
          }
          const created = roomManager.createRoom(code);
          if (!created) {
            return sendTo(ws, { type: 'error', message: 'Room already exists' });
          }
          const joinResult = roomManager.joinRoom(code, ws, clientIp);
          if (joinResult.success) {
            currentRoom = code;
            sendTo(ws, { type: 'room_created', code });
          } else {
            sendTo(ws, { type: 'error', message: joinResult.error });
          }
          break;
        }

        case 'join_room': {
          const { code } = msg;
          if (!code || typeof code !== 'string' || code.length > 16) {
            return sendTo(ws, { type: 'error', message: 'Invalid room code' });
          }
          const result = roomManager.joinRoom(code, ws, clientIp);
          if (result.success) {
            currentRoom = code;
            const others = roomManager.getOtherClients(code, ws);
            others.forEach((client) => sendTo(client, { type: 'peer_joined' }));
            if (others.length > 0) {
              sendTo(ws, { type: 'peer_joined' });
            }
          } else {
            sendTo(ws, { type: 'error', message: result.error });
          }
          break;
        }

        case 'relay': {
          if (!currentRoom) {
            return sendTo(ws, { type: 'error', message: 'Not in a room' });
          }
          const others = roomManager.getOtherClients(currentRoom, ws);
          others.forEach((client) =>
            sendTo(client, {
              type: 'relay',
              payload: msg.payload
            })
          );
          break;
        }

        case 'register_presence': {
          const { clientId, deviceName } = msg;
          if (!clientId || typeof clientId !== 'string') {
            return sendTo(ws, { type: 'error', message: 'Invalid clientId' });
          }
          if (!deviceName || typeof deviceName !== 'string') {
            return sendTo(ws, { type: 'error', message: 'Invalid deviceName' });
          }
          roomManager.registerPresence(clientIp, ws, clientId.slice(0, 32), deviceName.slice(0, 64));
          broadcastNearbyUpdate(clientIp);
          break;
        }

        case 'get_nearby': {
          const devices = roomManager.getNearbyDevices(clientIp, ws);
          sendTo(ws, { type: 'nearby_list', devices });
          break;
        }

        case 'invite_peer': {
          const { targetClientId, roomCode } = msg;
          if (!targetClientId || !roomCode) {
            return sendTo(ws, { type: 'error', message: 'Missing targetClientId or roomCode' });
          }

          const senderEntry = roomManager.findPresenceByWs(ws);
          const target = roomManager.findPresenceByClientId(targetClientId);
          if (!target) {
            return sendTo(ws, { type: 'error', message: 'Target device not found' });
          }

          sendTo(target.ws, {
            type: 'invite_received',
            fromClientId: senderEntry?.clientId || null,
            fromDeviceName: senderEntry?.deviceName || 'Nearby Device',
            roomCode
          });
          break;
        }

        default:
          console.warn(`Unknown message type: ${msg.type}`);
      }
    } catch (e) {
      console.error('Failed to parse message:', e);
      sendTo(ws, { type: 'error', message: 'Invalid JSON message' });
    }
  });

  ws.on('close', () => handleDisconnect(ws));
  ws.on('error', (err) => {
    console.error('WebSocket client error:', err);
    handleDisconnect(ws);
  });
});

function handleDisconnect(disconnectedWs) {
  if (disconnectedWs._cleanedUp) return;
  disconnectedWs._cleanedUp = true;

  const { removedFromCode } = roomManager.removeClient(disconnectedWs);
  if (removedFromCode) {
    const others = roomManager.getOtherClients(removedFromCode, disconnectedWs);
    others.forEach((client) => sendTo(client, { type: 'peer_left' }));
  }

  const presenceIp = roomManager.removePresence(disconnectedWs);
  if (presenceIp) {
    broadcastNearbyUpdate(presenceIp);
  }
}

function broadcastNearbyUpdate(ip) {
  const allWs = roomManager.getPresenceWsByIp(ip);
  for (const clientWs of allWs) {
    const devices = roomManager.getNearbyDevices(ip, clientWs);
    sendTo(clientWs, { type: 'nearby_update', devices });
  }
}

function sendTo(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(data));
    } catch (e) {
      console.error('Error sending message:', e);
    }
  }
}

const interval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      handleDisconnect(ws);
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    sendTo(ws, { type: 'ping' });
  });
}, 30000);

wss.on('close', () => {
  clearInterval(interval);
});

function shutdown() {
  console.log('Shutting down signaling server...');
  clearInterval(interval);
  wss.clients.forEach((ws) => ws.terminate());
  wss.close(() => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, HOST, () => {
  console.log(`Signaling server listening on ${HOST}:${PORT}`);
});
