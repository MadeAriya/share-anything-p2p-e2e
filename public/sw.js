// public/sw.js
const CACHE_NAME = 'clipsync-v3';
const ASSETS_TO_CACHE = ['/', '/index.html', '/manifest.json'];

function inferMimeType(filename, currentMime) {
  if (currentMime && currentMime !== 'application/octet-stream' && currentMime !== '') {
    return currentMime;
  }
  const extMatch = String(filename || '').match(/\.([^.]+)$/);
  if (!extMatch) return currentMime || 'application/octet-stream';
  const ext = extMatch[1].toLowerCase();
  const mimeTypes = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    zip: 'application/zip',
    rar: 'application/x-rar-compressed',
    txt: 'text/plain',
    csv: 'text/csv',
    json: 'application/json',
    apk: 'application/vnd.android.package-archive'
  };
  return mimeTypes[ext] || currentMime || 'application/octet-stream';
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS_TO_CACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames.map((cacheName) => {
            if (cacheName !== CACHE_NAME) {
              return caches.delete(cacheName);
            }
          })
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  if (url.pathname === '/share-target' && event.request.method === 'POST') {
    event.respondWith(handleShareTarget(event.request));
    return;
  }

  if (
    event.request.method !== 'GET' ||
    event.request.url.includes('/ws') ||
    !event.request.url.startsWith('http') ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  // Network-first for HTML navigations so deployments update immediately
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response && response.status === 200) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((response) => {
      if (response) return response;
      return fetch(event.request).then((networkResponse) => {
        if (!networkResponse || networkResponse.status !== 200 || networkResponse.type !== 'basic') {
          return networkResponse;
        }
        const copy = networkResponse.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        return networkResponse;
      });
    })
  );
});

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const sharedText = formData.get('text') || formData.get('title') || formData.get('url') || '';
    const sharedFile = formData.get('file');

    const db = await openShareDB();
    const tx = db.transaction('pending_shares', 'readwrite');
    const store = tx.objectStore('pending_shares');

    if (sharedFile && sharedFile.size > 0) {
      const buffer = await sharedFile.arrayBuffer();
      store.add({
        type: 'file',
        name: sharedFile.name || 'shared_file',
        mime: inferMimeType(sharedFile.name, sharedFile.type),
        size: sharedFile.size,
        data: buffer,
        timestamp: Date.now()
      });
    } else if (sharedText) {
      store.add({
        type: 'text',
        content: String(sharedText),
        timestamp: Date.now()
      });
    }

    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = reject;
    });

    db.close();
  } catch (e) {
    console.error('Share target handler error:', e);
  }

  return Response.redirect('/', 303);
}

function openShareDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('clipsync_shares', 1);
    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('pending_shares')) {
        db.createObjectStore('pending_shares', { keyPath: 'id', autoIncrement: true });
      }
    };
    request.onsuccess = (event) => resolve(event.target.result);
    request.onerror = (event) => reject(event.target.error);
  });
}
