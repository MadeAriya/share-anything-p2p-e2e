// src/core/file-transfer.js

import { IndexedDBStorage } from './storage.js';
import { inferMimeType } from '../utils/helpers.js';

export class FileTransferManager {
  constructor(webrtcManager, cryptoManager) {
    this.webrtc = webrtcManager;
    this.crypto = cryptoManager;
    this.storage = new IndexedDBStorage();
    this.CHUNK_SIZE = 64 * 1024; // 64KB

    // Send state
    this.sendFile = null;
    this.sendOffset = 0;
    this.sendId = null;
    this.isSending = false;

    // Receive state
    this.receiveId = null;
    this.receiveMetadata = null;
    this.receiveSize = 0;
    this.transferCompleteSignaled = false;
    this.storageReady = false;

    // Serial queue to guarantee chunk decryption & IndexedDB write ordering
    this._receiveQueue = Promise.resolve();

    // Callbacks
    this.onProgress = null;
    this.onComplete = null;
    this.onError = null;
  }

  // --- SENDING ---

  async startSending(file) {
    if (this.isSending) throw new Error('Already sending a file');

    this.isSending = true;
    this.sendFile = file;
    this.sendOffset = 0;
    this.sendId = crypto.randomUUID();

    const metadata = {
      type: 'file_start',
      id: this.sendId,
      name: file.name,
      size: file.size,
      mime: inferMimeType(file.name, file.type)
    };

    const encryptedMeta = await this.crypto.encrypt(JSON.stringify(metadata));
    const sent = this.webrtc.sendControlMessage(encryptedMeta);
    if (!sent) {
      this.isSending = false;
      this.sendFile = null;
      throw new Error('Control channel is not open');
    }

    if (file.size === 0) {
      await this._finishSending();
      return;
    }

    await this._sendNextChunk();
  }

  async _sendNextChunk() {
    if (!this.isSending || !this.sendFile) return;

    const maxThreshold = 1024 * 1024; // 1MB backpressure limit

    while (this.sendOffset < this.sendFile.size) {
      if (!this.isSending || !this.sendFile) return;

      if (this.webrtc.getTransferBufferedAmount() > maxThreshold) {
        return; // Resume on bufferedAmountLow
      }

      const slice = this.sendFile.slice(this.sendOffset, this.sendOffset + this.CHUNK_SIZE);
      const buffer = await slice.arrayBuffer();

      const encryptedChunk = await this.crypto.encrypt(buffer);
      const sent = this.webrtc.sendTransferMessage(encryptedChunk);
      if (!sent) {
        this.isSending = false;
        this.sendFile = null;
        if (this.onError) this.onError(new Error('Transfer channel closed during send'));
        return;
      }

      this.sendOffset += buffer.byteLength;

      if (this.onProgress) {
        const percent = Math.min(100, Math.round((this.sendOffset / this.sendFile.size) * 100));
        this.onProgress(percent, false, { name: this.sendFile.name, size: this.sendFile.size });
      }

      if (this.sendOffset >= this.sendFile.size) {
        await this._finishSending();
        break;
      }
    }
  }

  handleBufferedAmountLow() {
    if (this.isSending) {
      this._sendNextChunk();
    }
  }

  async _finishSending() {
    const sentFileName = this.sendFile?.name || 'file';
    const metadata = {
      type: 'file_complete',
      id: this.sendId
    };
    const encryptedMeta = await this.crypto.encrypt(JSON.stringify(metadata));
    this.webrtc.sendControlMessage(encryptedMeta);

    this.isSending = false;
    this.sendFile = null;

    if (this.onComplete) {
      this.onComplete(null, { type: 'sent', name: sentFileName });
    }
  }

  async handleResumeRequest(fileId, lastChunkIndex) {
    if (!this.sendFile || this.sendId !== fileId) {
      console.warn('Resume request for unknown or expired file:', fileId);
      return;
    }

    const resumeFromByte = lastChunkIndex * this.CHUNK_SIZE;
    this.sendOffset = resumeFromByte;
    this.isSending = true;

    const ack = {
      type: 'resume_ack',
      fileId,
      resumeFromChunk: lastChunkIndex
    };
    const encryptedAck = await this.crypto.encrypt(JSON.stringify(ack));
    this.webrtc.sendControlMessage(encryptedAck);

    this._sendNextChunk();
  }

  // --- RECEIVING (serialized via _receiveQueue) ---

  handleControlMessage(parsedMeta) {
    this._receiveQueue = this._receiveQueue
      .then(() => this._processControlMessage(parsedMeta))
      .catch((e) => {
        console.error('Control message processing error:', e);
        if (this.onError) this.onError(e);
      });
    return this._receiveQueue;
  }

  async _processControlMessage(parsedMeta) {
    if (parsedMeta.type === 'file_start') {
      let sanitizedName = String(parsedMeta.name || 'unnamed_file')
        .replace(/^.*[\\/]/, '')
        .replace(/[^a-zA-Z0-9.\-_ ()]/g, '');
      if (!sanitizedName) sanitizedName = 'unnamed_file';

      this.receiveId = parsedMeta.id;
      this.receiveMetadata = { ...parsedMeta, name: sanitizedName };
      this.receiveSize = 0;
      this.transferCompleteSignaled = false;
      this.storageReady = false;

      await this.storage.init();
      await this.storage.clear();
      await this.storage.saveTransferState(parsedMeta.id, {
        name: sanitizedName,
        size: parsedMeta.size,
        mime: parsedMeta.mime,
        status: 'receiving'
      });
      this.storageReady = true;

      if (this.onProgress) {
        this.onProgress(0, true, this.receiveMetadata);
      }
    } else if (parsedMeta.type === 'file_complete') {
      if (parsedMeta.id === this.receiveId) {
        this.transferCompleteSignaled = true;
        await this._tryAssemble();
      }
    } else if (parsedMeta.type === 'resume_ack') {
      console.log(`Resume acknowledged from chunk ${parsedMeta.resumeFromChunk}`);
    }
  }

  handleTransferMessage(encryptedChunkBuffer) {
    this._receiveQueue = this._receiveQueue
      .then(() => this._processTransferMessage(encryptedChunkBuffer))
      .catch((e) => {
        console.error('Transfer chunk processing error:', e);
        if (this.onError) this.onError(e);
      });
    return this._receiveQueue;
  }

  async _processTransferMessage(encryptedChunkBuffer) {
    if (!this.receiveId) return;

    if (!this.storageReady) {
      await this.storage.init();
      this.storageReady = true;
    }

    const decryptedBuffer = await this.crypto.decrypt(encryptedChunkBuffer);
    await this.storage.storeChunk(decryptedBuffer);
    this.receiveSize += decryptedBuffer.byteLength;

    if (this.onProgress && this.receiveMetadata) {
      const percent =
        this.receiveMetadata.size > 0
          ? Math.min(100, Math.round((this.receiveSize / this.receiveMetadata.size) * 100))
          : 100;
      this.onProgress(percent, true, this.receiveMetadata);
    }

    if (this.transferCompleteSignaled) {
      await this._tryAssemble();
    }
  }

  async _tryAssemble() {
    if (!this.transferCompleteSignaled) return;
    if (!this.receiveMetadata) return;
    if (this.receiveSize < this.receiveMetadata.size) return;

    await this._assembleFile();
  }

  async _assembleFile() {
    const metadata = this.receiveMetadata;
    const fileId = this.receiveId;
    try {
      const blob = await this.storage.assembleBlob(metadata.mime);
      await this.storage.clearTransferState(fileId);
      if (this.onComplete) {
        this.onComplete(blob, metadata);
      }
    } catch (e) {
      if (this.onError) this.onError(e);
    } finally {
      this.receiveId = null;
      this.receiveMetadata = null;
      this.receiveSize = 0;
      this.transferCompleteSignaled = false;
      this.storageReady = false;
    }
  }

  async checkForIncompleteTransfer() {
    try {
      await this.storage.init();
      const state = await this.storage.getIncompleteTransfer();
      if (state && state.status === 'receiving') {
        const chunkCount = await this.storage.getChunkCount();
        if (chunkCount > 0) {
          return { fileId: state.fileId, lastChunkIndex: chunkCount, metadata: state };
        }
      }
    } catch (e) {
      console.error('Error checking incomplete transfer:', e);
    }
    return null;
  }

  async sendResumeRequest(fileId, lastChunkIndex) {
    const msg = {
      type: 'resume_request',
      fileId,
      lastChunkIndex
    };
    const encrypted = await this.crypto.encrypt(JSON.stringify(msg));
    this.webrtc.sendControlMessage(encrypted);
  }
}
