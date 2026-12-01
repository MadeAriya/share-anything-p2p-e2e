// src/core/clipboard.js

export class ClipboardManager {
  constructor() {
    this.hasPermission = false;
  }

  async checkPermission() {
    if (!navigator.permissions || typeof navigator.permissions.query !== 'function') {
      return 'prompt';
    }
    try {
      const status = await navigator.permissions.query({ name: 'clipboard-read' });
      this.hasPermission = status.state === 'granted';
      status.onchange = () => {
        this.hasPermission = status.state === 'granted';
      };
      return status.state;
    } catch {
      // Firefox (Windows/Linux) & Safari do not support 'clipboard-read' in permissions.query
      return 'prompt';
    }
  }

  async readText() {
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
      throw new Error('Clipboard readText is not supported in this browser');
    }
    return await navigator.clipboard.readText();
  }

  async writeText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
    // Fallback for older mobile webviews
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    if (!ok) throw new Error('Fallback clipboard copy failed');
    return true;
  }

  async readImage() {
    if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
      return null;
    }
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imageType = item.types.find((t) => t.startsWith('image/'));
        if (imageType) {
          return await item.getType(imageType);
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  async writeImage(blob) {
    if (!navigator.clipboard || typeof navigator.clipboard.write !== 'function' || typeof ClipboardItem === 'undefined') {
      throw new Error('Clipboard image write is not supported');
    }
    const item = new ClipboardItem({ [blob.type || 'image/png']: blob });
    await navigator.clipboard.write([item]);
    return true;
  }
}
