'use strict';

/**
 * Lumina Gallery — secure preload bridge
 * Only small, explicit capabilities are exposed to the renderer.
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron');

function resolveDroppedFile(file) {
  if (!file) return '';
  try {
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      const resolved = webUtils.getPathForFile(file);
      if (typeof resolved === 'string' && resolved.length > 0) {
        return resolved;
      }
    }
  } catch {
    // Ignore: an in-memory File has no real disk path. Electron versions
    // older than 32 still expose the non-standard File.path property.
  }
  return typeof file.path === 'string' ? file.path : '';
}

function toArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value.length === 'number') {
    return Array.prototype.slice.call(value);
  }
  return [value];
}

const luminaAPI = {
  platform: process.platform,

  /* Folder + gallery ------------------------------------------------------ */

  openFolder: () => ipcRenderer.invoke('dialog:openFolder'),

  openFolders: () => ipcRenderer.invoke('dialog:openFolders'),

  scanFolder: (folderPath, options = {}) =>
    ipcRenderer.invoke('gallery:scanFolder', folderPath, options),

  inspectFolders: (folderPaths, options = {}) =>
    ipcRenderer.invoke(
      'gallery:inspectFolders',
      Array.isArray(folderPaths) ? folderPaths : [],
      options,
    ),

  revealInFolder: (filePath) =>
    ipcRenderer.invoke('gallery:revealInFolder', filePath),

  exportFavorites: (filePaths, targetRoot) =>
    ipcRenderer.invoke(
      'gallery:exportFavorites',
      Array.isArray(filePaths) ? filePaths : [],
      typeof targetRoot === 'string' ? targetRoot : undefined,
    ),

  /**
   * Persist a renderer-compressed WebP thumbnail for a signed lumina:// URL.
   * The main process re-validates the URL, its HMAC token and the WebP bytes;
   * this bridge deliberately accepts no raw filesystem path.
   */
  saveThumbnail: (rawUrl, webpBytes) => {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
      return Promise.reject(new TypeError('saveThumbnail expects a lumina URL.'));
    }
    return ipcRenderer.invoke('thumb:save', rawUrl, webpBytes);
  },

  /* Frameless window controls -------------------------------------------- */

  minimizeWindow: () => ipcRenderer.send('window:minimize'),

  toggleMaximizeWindow: () => ipcRenderer.send('window:maximize'),

  toggleFullscreenWindow: () => ipcRenderer.send('window:toggleFullscreen'),

  closeWindow: () => ipcRenderer.send('window:close'),

  isWindowMaximized: () => ipcRenderer.invoke('window:isMaximized'),

  isWindowFullscreen: () => ipcRenderer.invoke('window:isFullscreen'),

  onMaximizedChange: (callback) => {
    if (typeof callback !== 'function') {
      throw new TypeError('onMaximizedChange expects a function.');
    }
    const listener = (_event, isMaximized) => callback(Boolean(isMaximized));
    ipcRenderer.on('window:maximized-changed', listener);
    return () => {
      ipcRenderer.removeListener('window:maximized-changed', listener);
    };
  },

  onFullscreenChange: (callback) => {
    if (typeof callback !== 'function') {
      throw new TypeError('onFullscreenChange expects a function.');
    }
    const listener = (_event, isFullscreen) => callback(Boolean(isFullscreen));
    ipcRenderer.on('window:fullscreen-changed', listener);
    return () => {
      ipcRenderer.removeListener('window:fullscreen-changed', listener);
    };
  },

  /* Drag & drop path resolution ------------------------------------------ */

  getPathForFile: (file) => resolveDroppedFile(file),

  getPathsForFiles: (files) => {
    return toArray(files)
      .map((file) => resolveDroppedFile(file))
      .filter((filePath) => filePath.length > 0);
  },
};

contextBridge.exposeInMainWorld('luminaAPI', luminaAPI);
