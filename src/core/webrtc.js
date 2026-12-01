// src/core/webrtc.js
import { SignalingClient } from './signaling.js';
import { ICE_SERVERS } from '../utils/constants.js';

export class WebRTCManager {
  constructor(signalingUrl) {
    this.signaling = new SignalingClient(signalingUrl);
    this.pc = null;
    this.controlChannel = null;
    this.transferChannel = null;
    this.isHost = false;
    this.pendingIceCandidates = [];
    this.isClosed = false;

    // Callbacks
    this.onConnectionStateChange = null;
    this.onControlOpen = null;
    this.onControlMessage = null;
    this.onTransferMessage = null;
    this.onTransferBufferedAmountLow = null;
    this.onPubkeyReceived = null;
    this.onError = null;
  }

  async init(roomCode, isHost) {
    this.isHost = isHost;
    this.isClosed = false;
    this.pendingIceCandidates = [];

    await this.signaling.connect();

    this.signaling.on('peer_joined', () => {
      if (this.isClosed) return;
      if (
        this.pc &&
        (this.pc.connectionState === 'connected' || this.pc.connectionState === 'connecting')
      ) {
        return;
      }

      if (this.isHost) {
        this.createPeerConnection();
        this.createOffer();
      }
    });

    this.signaling.on('relay', async (msg) => {
      if (this.isClosed) return;
      await this.handleSignalingMessage(msg.payload);
    });

    this.signaling.on('peer_left', () => {
      if (this.isClosed) return;
      if (
        this.pc &&
        (this.pc.connectionState === 'connected' || this.pc.connectionState === 'connecting')
      ) {
        return;
      }

      this.close();
      if (this.onConnectionStateChange) {
        this.onConnectionStateChange('peer_left');
      }
    });

    this.signaling.on('error', (msg) => {
      console.error('Signaling error:', msg.message);
      if (this.onError) {
        this.onError(new Error(msg.message || 'Signaling error'));
      }
    });

    if (isHost) {
      await this.signaling.createRoom(roomCode);
    } else {
      await this.signaling.joinRoom(roomCode);
    }
  }

  createPeerConnection() {
    if (this.pc || this.isClosed) return;

    this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    this.pc.onicecandidate = (event) => {
      if (event.candidate && !this.isClosed) {
        this.signaling.relay({
          type: 'ice_candidate',
          candidate: event.candidate
        });
      }
    };

    this.pc.onconnectionstatechange = () => {
      if (!this.pc || this.isClosed) return;
      if (this.onConnectionStateChange) {
        this.onConnectionStateChange(this.pc.connectionState);
      }
    };

    this.pc.ondatachannel = (event) => {
      const channel = event.channel;
      if (channel.label === 'control') {
        this.setupControlChannel(channel);
      } else if (channel.label === 'transfer') {
        this.setupTransferChannel(channel);
      }
    };

    if (this.isHost) {
      this.setupControlChannel(this.pc.createDataChannel('control', { ordered: true }));
      this.setupTransferChannel(this.pc.createDataChannel('transfer', { ordered: true }));
    }
  }

  setupControlChannel(channel) {
    this.controlChannel = channel;
    this.controlChannel.binaryType = 'arraybuffer';
    this.controlChannel.onopen = () => {
      if (this.onControlOpen) {
        this.onControlOpen();
      }
    };
    this.controlChannel.onmessage = (event) => {
      if (this.onControlMessage) {
        this.onControlMessage(event.data);
      }
    };
  }

  setupTransferChannel(channel) {
    this.transferChannel = channel;
    this.transferChannel.binaryType = 'arraybuffer';
    this.transferChannel.bufferedAmountLowThreshold = 256 * 1024; // 256KB

    this.transferChannel.onbufferedamountlow = () => {
      if (this.onTransferBufferedAmountLow) {
        this.onTransferBufferedAmountLow();
      }
    };

    this.transferChannel.onmessage = (event) => {
      if (this.onTransferMessage) {
        this.onTransferMessage(event.data);
      }
    };
  }

  async _flushPendingIceCandidates() {
    if (!this.pc || !this.pc.remoteDescription) return;
    while (this.pendingIceCandidates.length > 0) {
      const candidate = this.pendingIceCandidates.shift();
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (e) {
        console.error('Error adding queued ICE candidate:', e);
      }
    }
  }

  async handleSignalingMessage(payload) {
    if (!payload || !payload.type || this.isClosed) return;

    try {
      if (payload.type === 'offer') {
        this.createPeerConnection();
        if (this.pc.signalingState !== 'stable') {
          await Promise.all([
            this.pc.setLocalDescription({ type: 'rollback' }),
            this.pc.setRemoteDescription(new RTCSessionDescription(payload.offer))
          ]);
        } else {
          await this.pc.setRemoteDescription(new RTCSessionDescription(payload.offer));
        }
        await this._flushPendingIceCandidates();

        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.signaling.relay({ type: 'answer', answer });
      } else if (payload.type === 'answer') {
        if (!this.pc || this.pc.signalingState !== 'have-local-offer') return;
        await this.pc.setRemoteDescription(new RTCSessionDescription(payload.answer));
        await this._flushPendingIceCandidates();
      } else if (payload.type === 'ice_candidate') {
        if (!payload.candidate) return;
        if (!this.pc || !this.pc.remoteDescription) {
          this.pendingIceCandidates.push(payload.candidate);
        } else {
          await this.pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
        }
      } else if (payload.type === 'pubkey') {
        if (this.onPubkeyReceived) {
          this.onPubkeyReceived(payload.pubkey);
        }
      }
    } catch (e) {
      console.error('Signaling message handling error:', e);
    }
  }

  async createOffer() {
    if (!this.pc || this.isClosed) return;
    try {
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.signaling.relay({ type: 'offer', offer });
    } catch (e) {
      console.error('Failed to create offer:', e);
      if (this.onError) this.onError(e);
    }
  }

  sendPubkey(pubkeyJwk) {
    this.signaling.relay({ type: 'pubkey', pubkey: pubkeyJwk });
  }

  sendControlMessage(dataBuffer) {
    if (this.controlChannel && this.controlChannel.readyState === 'open') {
      this.controlChannel.send(dataBuffer);
      return true;
    }
    console.warn('Control channel not open. State:', this.controlChannel?.readyState);
    return false;
  }

  sendTransferMessage(dataBuffer) {
    if (this.transferChannel && this.transferChannel.readyState === 'open') {
      this.transferChannel.send(dataBuffer);
      return true;
    }
    return false;
  }

  getTransferBufferedAmount() {
    return this.transferChannel ? this.transferChannel.bufferedAmount : 0;
  }

  close() {
    this.isClosed = true;
    this.pendingIceCandidates = [];
    if (this.controlChannel) {
      this.controlChannel.onopen = null;
      this.controlChannel.onmessage = null;
      this.controlChannel.close();
    }
    if (this.transferChannel) {
      this.transferChannel.onbufferedamountlow = null;
      this.transferChannel.onmessage = null;
      this.transferChannel.close();
    }
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.onconnectionstatechange = null;
      this.pc.ondatachannel = null;
      this.pc.close();
    }
    this.signaling.disconnect();

    this.pc = null;
    this.controlChannel = null;
    this.transferChannel = null;
  }
}
