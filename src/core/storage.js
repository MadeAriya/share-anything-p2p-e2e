// src/core/storage.js

export class IndexedDBStorage {
  constructor(dbName = 'clipsync_db') {
    this.dbName = dbName;
    this.db = null;
    this.chunkIndex = 0;
    this._initPromise = null;
  }

  async init() {
    if (this.db) return;
    if (this._initPromise) return this._initPromise;

    this._initPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 4);

      request.onerror = (event) => {
        console.error('IndexedDB error:', event.target.error);
        this._initPromise = null;
        reject(event.target.error);
      };

      request.onsuccess = (event) => {
        this.db = event.target.result;
        this.db.onversionchange = () => {
          this.db.close();
          this.db = null;
          this._initPromise = null;
        };
        resolve();
      };

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (db.objectStoreNames.contains('chunks')) {
          db.deleteObjectStore('chunks');
        }
        db.createObjectStore('chunks', { keyPath: 'seq' });

        if (!db.objectStoreNames.contains('transfer_state')) {
          db.createObjectStore('transfer_state', { keyPath: 'fileId' });
        }
      };
    });

    return this._initPromise;
  }

  async clear() {
    if (!this.db) await this.init();
    this.chunkIndex = 0;

    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction(['chunks'], 'readwrite');
      const store = transaction.objectStore('chunks');
      store.clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = (e) => reject(e.target.error);
    });
  }

  async storeChunk(chunkBuffer) {
    if (!this.db) await this.init();

    const seq = this.chunkIndex++;

    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction(['chunks'], 'readwrite');
      const store = transaction.objectStore('chunks');
      store.add({ seq, data: chunkBuffer });
      transaction.oncomplete = () => resolve();
      transaction.onerror = (e) => reject(e.target.error);
    });
  }

  async getChunkCount() {
    if (!this.db) await this.init();

    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction(['chunks'], 'readonly');
      const store = transaction.objectStore('chunks');
      const request = store.count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = (e) => reject(e.target.error);
    });
  }

  async assembleBlob(mimeType) {
    if (!this.db) await this.init();

    const parts = await new Promise((resolve, reject) => {
      const transaction = this.db.transaction(['chunks'], 'readonly');
      const store = transaction.objectStore('chunks');
      const request = store.openCursor();
      const collected = [];

      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
          collected.push(cursor.value.data);
          cursor.continue();
        } else {
          resolve(collected);
        }
      };
      request.onerror = (e) => reject(e.target.error);
    });

    const blob = new Blob(parts, { type: mimeType || 'application/octet-stream' });

    await this.clear().catch(() => {
      this.chunkIndex = 0;
    });

    return blob;
  }

  async saveTransferState(fileId, metadata) {
    if (!this.db) await this.init();

    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(['transfer_state'], 'readwrite');
      const store = tx.objectStore('transfer_state');
      store.put({ fileId, ...metadata, updatedAt: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = (e) => reject(e.target.error);
    });
  }

  async getTransferState(fileId) {
    if (!this.db) await this.init();

    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(['transfer_state'], 'readonly');
      const store = tx.objectStore('transfer_state');
      const request = store.get(fileId);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = (e) => reject(e.target.error);
    });
  }

  async getIncompleteTransfer() {
    if (!this.db) await this.init();

    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(['transfer_state'], 'readonly');
      const store = tx.objectStore('transfer_state');
      const request = store.getAll();
      request.onsuccess = () => {
        const results = request.result;
        resolve(results.length > 0 ? results[results.length - 1] : null);
      };
      request.onerror = (e) => reject(e.target.error);
    });
  }

  async clearTransferState(fileId) {
    if (!this.db) await this.init();

    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(['transfer_state'], 'readwrite');
      const store = tx.objectStore('transfer_state');
      if (fileId) {
        store.delete(fileId);
      } else {
        store.clear();
      }
      tx.oncomplete = () => resolve();
      tx.onerror = (e) => reject(e.target.error);
    });
  }
}
