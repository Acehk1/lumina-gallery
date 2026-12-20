import { createViewerController } from './viewer.js';
import { playCollectionEnter } from './page-fx.js';
import {
  SHELF_SORTS,
  basename,
  canReorderShelf,
  filterAndSortShelf,
  isAnimatedGif,
  moveShelfItemByOffset,
  reorderShelfItems,
  shelfItemLabel,
  shelfItemMatchesQuery,
  toThumbProtocolUrl,
} from './shelf-model.js';

const $ = (id) => document.getElementById(id);
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const SHELF_DRAG_MIME = 'application/x-lumina-shelf';
const KEYS = {
  theme: 'lumina.theme',
  recent: 'lumina.recent',
  shelf: 'lumina.shelf',
  shelfSort: 'lumina.shelfSort',
  shelfDismissed: 'lumina.shelfDismissed',
  favorites: 'lumina.favorites',
  progress: 'lumina.progress',
  density: 'lumina.density',
  recursive: 'lumina.recursive',
  animStyle: 'lumina.animStyle',
};
const read = (key, fallback) => {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
};
const write = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
};
const readStore = (key) => {
  const value = read(key, {});
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
};
const el = Object.fromEntries([
  'title-folder-name', 'title-progress', 'home-btn', 'title-breadcrumb-sep', 'open-folder-btn', 'theme-toggle', 'help-btn',
  'win-minimize', 'win-maximize', 'win-close',
  'viewer-win-minimize', 'viewer-win-maximize', 'viewer-win-close',
  'welcome-view', 'welcome-open',
  'shelf-section', 'shelf-grid', 'shelf-controls', 'shelf-search-input', 'shelf-search-clear',
  'shelf-sort-select', 'shelf-filter-empty', 'shelf-filter-reset', 'shelf-add-btn', 'recent-list',
  'gallery-view', 'gallery-scroll', 'gallery-title', 'gallery-subtitle', 'gallery-total',
  'gallery-grid', 'gallery-empty', 'gallery-empty-title', 'gallery-empty-text', 'gallery-loading',
  'gallery-back-shelf-btn', 'gallery-status-text', 'collection-select', 'sort-select', 'anim-style-select', 'recursive-toggle',
  'shelf-pin-btn', 'shelf-pin-label', 'filter-fav-btn',
  'filter-fav-count', 'export-fav-btn', 'density-control', 'guide-modal', 'guide-close',
  'drop-overlay', 'toast-container',
].map((id) => [id.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), $(id)]));

const savedTheme = read(KEYS.theme, 'dark');
const savedDensity = read(KEYS.density, 'comfortable');
const savedAnimStyle = read(KEYS.animStyle, 'book');
const savedRecent = read(KEYS.recent, []);
const savedShelf = read(KEYS.shelf, []);
const savedShelfSort = read(KEYS.shelfSort, 'custom');
const savedShelfDismissed = read(KEYS.shelfDismissed, []);
document.documentElement.dataset.theme = savedTheme === 'light' ? 'light' : 'dark';

const state = {
  folder: null,
  images: [],
  visible: [],
  collections: [],
  recursive: read(KEYS.recursive, true) !== false,
  collection: '__all__',
  sort: 'name',
  animStyle: ['book', 'slide', 'fade'].includes(savedAnimStyle) ? savedAnimStyle : 'book',
  favOnly: false,
  density: ['compact', 'comfortable', 'large'].includes(savedDensity) ? savedDensity : 'comfortable',
  favorites: new Set(),
  recent: (Array.isArray(savedRecent) ? savedRecent : []).filter((item) => item?.path).slice(0, 6),
  shelf: (Array.isArray(savedShelf) ? savedShelf : []).filter((item) => item?.path).map((item) => ({
    path: item.path,
    label: item.label || basename(item.path),
    coverUrl: '',
    count: Number(item.count) || 0,
    exists: true,
    addedAt: item.addedAt || Date.now(),
  })),
  shelfDismissed: new Set(
    (Array.isArray(savedShelfDismissed) ? savedShelfDismissed : [])
      .filter((item) => typeof item === 'string' && item),
  ),
  shelfQuery: '',
  shelfSort: SHELF_SORTS.includes(savedShelfSort) ? savedShelfSort : 'custom',
  index: 0,
  viewed: false,
  loading: false,
};

/* Progress is hot on every page turn, so keep it in memory and only persist
   after a short quiet period. Closing / leaving the gallery flushes immediately. */
let progressStore = readStore(KEYS.progress);
let progressDirty = false;
let progressPersistTimer = 0;
let folderLoadToken = 0;

function flushProgress() {
  if (progressPersistTimer) {
    clearTimeout(progressPersistTimer);
    progressPersistTimer = 0;
  }
  if (!progressDirty) return;
  progressDirty = false;
  write(KEYS.progress, progressStore);
}

function scheduleProgressPersist() {
  progressDirty = true;
  if (progressPersistTimer) return;
  progressPersistTimer = setTimeout(flushProgress, 300);
}

let cardById = new Map();
const queue = [];
let activeLoads = 0;
let loadGeneration = 0;
let thumbsDeferredUntil = 0;
let deferTimer = 0;
const MAX_LOADS = 3;

let gridGeneration = 0;
let gridBuildFrame = 0;
let pendingScrollIndex = -1;
const GRID_FIRST_BATCH = 80;
const GRID_BATCH_SIZE = 64;

const scanCache = new Map();
const prewarmInflight = new Map();
const coverThumbCache = new Map();
const coverDownscaleInflight = new Set();
const shelfCardByPath = new Map();
let shelfEmptyCard = null;
let shelfDragPath = '';
let shelfDropTarget = null;
let shelfDropPosition = '';
let shelfSuppressClickUntil = 0;
let shelfReorderHintShown = false;
let lastRecentSignature = '';
let pendingGridCleanupTimer = 0;
let lastInspectAt = 0;
let lastInspectRecursive = null;
const INSPECT_TTL_MS = 60000;
const SCAN_CACHE_TTL_MS = 60000;
const SCAN_CACHE_MAX = 8;
const COVER_THUMB_MAX = 80;

const scheduleIdleTask = typeof window.requestIdleCallback === 'function'
  ? (cb) => window.requestIdleCallback(cb, { timeout: 600 })
  : (cb) => setTimeout(cb, 40);

/* -------------------------------------------------------------------------- */
/* Grid / filmstrip thumbnails                                                */
/* -------------------------------------------------------------------------- */

// Grid cards and the filmstrip share this bounded LRU of small WebP blobs.
// Keeping at most 240 entries prevents a large folder from retaining hundreds
// of full-resolution decodes. Every evicted object URL is revoked immediately.
const THUMB_CACHE_MAX = 240;
const THUMB_SOURCE_MIN_WIDTH = 480;
const THUMB_SOURCE_MIN_HEIGHT = 640;
const THUMB_TARGET_WIDTH = 420;
const THUMB_TARGET_HEIGHT = 560;
const THUMB_QUALITY = 0.84;
const thumbCache = new Map();
const thumbInflight = new Map();
const scheduleThumbTask = typeof window.requestIdleCallback === 'function'
  ? (cb) => window.requestIdleCallback(cb, { timeout: 300 })
  : (cb) => setTimeout(cb, 32);

/* Disk-cache writes are serialized in the background so canvas compression and
   page interactions are never blocked by IPC + filesystem work. */
const THUMB_SAVE_MAX_BYTES = 2 * 1024 * 1024;
const THUMB_SAVE_QUEUE_MAX = 256;
const thumbSaveQueue = [];
const thumbSavePending = new Set();
let thumbSaveActive = false;

function queueThumbnailSave(rawUrl, blob) {
  if (!rawUrl || !blob || blob.size <= 0 || blob.size > THUMB_SAVE_MAX_BYTES) return;
  if (typeof window.luminaAPI?.saveThumbnail !== 'function') return;
  if (thumbSavePending.has(rawUrl)) return;
  if (thumbSaveQueue.length >= THUMB_SAVE_QUEUE_MAX) return;
  thumbSavePending.add(rawUrl);
  thumbSaveQueue.push({ rawUrl, blob });
  drainThumbnailSaveQueue();
}

function drainThumbnailSaveQueue() {
  if (thumbSaveActive) return;
  const next = thumbSaveQueue.shift();
  if (!next) return;
  thumbSaveActive = true;
  const release = () => {
    thumbSavePending.delete(next.rawUrl);
    thumbSaveActive = false;
    if (thumbSaveQueue.length) drainThumbnailSaveQueue();
  };
  Promise.resolve()
    .then(() => next.blob.arrayBuffer())
    .then((buffer) => {
      if (!buffer || buffer.byteLength < 12 || buffer.byteLength > THUMB_SAVE_MAX_BYTES) {
        return undefined;
      }
      return window.luminaAPI.saveThumbnail(next.rawUrl, buffer);
    })
    .catch(() => {})
    .finally(release);
}

function getCachedThumb(rawUrl) {
  if (!rawUrl) return '';
  const entry = thumbCache.get(rawUrl);
  if (!entry) return '';
  thumbCache.delete(rawUrl);
  thumbCache.set(rawUrl, entry);
  return entry.url;
}

function putCachedThumb(rawUrl, blobUrl) {
  const previous = thumbCache.get(rawUrl);
  if (previous?.url && previous.url !== blobUrl && previous.url.startsWith('blob:')) {
    URL.revokeObjectURL(previous.url);
  }
  thumbCache.delete(rawUrl);
  thumbCache.set(rawUrl, { url: blobUrl });
  while (thumbCache.size > THUMB_CACHE_MAX) {
    const oldestKey = thumbCache.keys().next().value;
    const oldest = thumbCache.get(oldestKey);
    thumbCache.delete(oldestKey);
    if (oldest?.url && oldest.url.startsWith('blob:')) URL.revokeObjectURL(oldest.url);
  }
}

function createDownscaledThumb(rawUrl) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (url) => {
      if (settled) return;
      settled = true;
      thumbInflight.delete(rawUrl);
      resolve(url);
    };

    if (!/^lumina:/i.test(rawUrl) || isAnimatedGif(rawUrl)) {
      finish(rawUrl);
      return;
    }

    // May be answered directly from the persistent disk cache as a small WebP.
    const requestUrl = toThumbProtocolUrl(rawUrl);
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.decoding = 'async';
    image.onload = () => {
      scheduleThumbTask(() => {
        try {
          const nw = image.naturalWidth || 0;
          const nh = image.naturalHeight || 0;
          if (
            !nw ||
            !nh ||
            (nw <= THUMB_SOURCE_MIN_WIDTH && nh <= THUMB_SOURCE_MIN_HEIGHT)
          ) {
            // Disk-cache hit (or an already-small source): reuse the thumbnail
            // URL itself so this card never falls back to the full original.
            putCachedThumb(rawUrl, requestUrl);
            finish(requestUrl);
            return;
          }
          const scale = Math.min(
            THUMB_TARGET_WIDTH / nw,
            THUMB_TARGET_HEIGHT / nh,
            1,
          );
          const targetW = Math.max(1, Math.round(nw * scale));
          const targetH = Math.max(1, Math.round(nh * scale));
          const canvas = document.createElement('canvas');
          canvas.width = targetW;
          canvas.height = targetH;
          const ctx = canvas.getContext('2d', { alpha: false });
          if (!ctx) {
            finish(rawUrl);
            return;
          }
          ctx.drawImage(image, 0, 0, targetW, targetH);
          canvas.toBlob((blob) => {
            canvas.width = 0;
            canvas.height = 0;
            if (!blob) {
              finish(rawUrl);
              return;
            }
            try {
              const blobUrl = URL.createObjectURL(blob);
              putCachedThumb(rawUrl, blobUrl);
              queueThumbnailSave(rawUrl, blob);
              finish(blobUrl);
            } catch {
              finish(rawUrl);
            }
          }, 'image/webp', THUMB_QUALITY);
        } catch {
          finish(rawUrl);
        }
      });
    };
    image.onerror = () => finish(rawUrl);
    image.src = requestUrl;
  });
}

function requestThumb(rawUrl) {
  if (!rawUrl) return Promise.resolve('');
  if (!/^lumina:/i.test(rawUrl) || isAnimatedGif(rawUrl)) {
    return Promise.resolve(rawUrl);
  }
  const cached = getCachedThumb(rawUrl);
  if (cached) return Promise.resolve(cached);
  const inflight = thumbInflight.get(rawUrl);
  if (inflight) return inflight;
  const task = createDownscaledThumb(rawUrl);
  thumbInflight.set(rawUrl, task);
  return task;
}

async function warmThumbnails(images, count) {
  const limit = Math.max(0, Math.min(Number(count) || 0, images?.length || 0));
  for (let index = 0; index < limit; index += 1) {
    if (!el.galleryView.hidden) return;
    const url = images[index]?.url;
    if (url) await requestThumb(url);
  }
}

function getCoverSrc(rawUrl) {
  if (!rawUrl) return '';
  const cached = coverThumbCache.get(rawUrl);
  if (!cached) return rawUrl;
  coverThumbCache.delete(rawUrl);
  coverThumbCache.set(rawUrl, cached);
  return cached;
}

function putCoverThumb(rawUrl, blobUrl) {
  const previous = coverThumbCache.get(rawUrl);
  if (previous && previous !== blobUrl && previous.startsWith('blob:')) {
    URL.revokeObjectURL(previous);
  }
  coverThumbCache.delete(rawUrl);
  coverThumbCache.set(rawUrl, blobUrl);
  while (coverThumbCache.size > COVER_THUMB_MAX) {
    const oldestKey = coverThumbCache.keys().next().value;
    const oldest = coverThumbCache.get(oldestKey);
    coverThumbCache.delete(oldestKey);
    if (oldest && oldest.startsWith('blob:')) URL.revokeObjectURL(oldest);
  }
}

function maybeDownscaleCover(img, rawUrl) {
  if (!rawUrl || rawUrl.startsWith('blob:')) return;
  if (coverThumbCache.has(rawUrl) || coverDownscaleInflight.has(rawUrl)) return;
  if (isAnimatedGif(rawUrl)) return;
  const nw = img?.naturalWidth || 0;
  const nh = img?.naturalHeight || 0;
  if (nw <= 520 && nh <= 700) return;
  coverDownscaleInflight.add(rawUrl);
  scheduleIdleTask(() => {
    try {
      if (!img?.complete || !img.naturalWidth) {
        coverDownscaleInflight.delete(rawUrl);
        return;
      }
      const scale = Math.min(420 / img.naturalWidth, 560 / img.naturalHeight, 1);
      const targetW = Math.max(1, Math.round(img.naturalWidth * scale));
      const targetH = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) {
        coverDownscaleInflight.delete(rawUrl);
        return;
      }
      ctx.drawImage(img, 0, 0, targetW, targetH);
      canvas.toBlob((blob) => {
        coverDownscaleInflight.delete(rawUrl);
        canvas.width = 0;
        canvas.height = 0;
        if (!blob) return;
        try {
          const blobUrl = URL.createObjectURL(blob);
          putCoverThumb(rawUrl, blobUrl);
          queueThumbnailSave(rawUrl, blob);
          if (img.isConnected && img.dataset.rawSrc === rawUrl && img.src !== blobUrl) {
            img.src = blobUrl;
          }
        } catch {}
      }, 'image/webp', 0.86);
    } catch {
      coverDownscaleInflight.delete(rawUrl);
    }
  });
}

function scanCacheKey(folderPath, recursive) {
  return `${folderPath}|${recursive ? 1 : 0}`;
}

function getCachedScan(folderPath, recursive) {
  const key = scanCacheKey(folderPath, recursive);
  const entry = scanCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > SCAN_CACHE_TTL_MS) {
    scanCache.delete(key);
    return null;
  }
  scanCache.delete(key);
  scanCache.set(key, entry);
  return entry.data;
}

function setCachedScan(folderPath, recursive, data) {
  const key = scanCacheKey(folderPath, recursive);
  scanCache.delete(key);
  scanCache.set(key, { data, at: Date.now() });
  while (scanCache.size > SCAN_CACHE_MAX) {
    scanCache.delete(scanCache.keys().next().value);
  }
}

async function prewarmFolder(folderPath, count = 4) {
  if (!folderPath || !window.luminaAPI?.scanFolder) return;
  const recursive = state.recursive;
  const key = scanCacheKey(folderPath, recursive);
  if (prewarmInflight.has(key)) return prewarmInflight.get(key);

  const task = (async () => {
    try {
      let data = getCachedScan(folderPath, recursive);
      if (!data) {
        data = await window.luminaAPI.scanFolder(folderPath, { recursive });
        if (data) setCachedScan(data.rootPath || folderPath, recursive, data);
      }
      const images = Array.isArray(data?.images) ? data.images : [];
      if (!images.length) return;
      const targets = images.slice(0, Math.max(1, Math.min(count, 4)));
      const saved = progressStore[data.rootPath || folderPath];
      if (saved?.id) {
        const idx = images.findIndex((img) => String(img.id) === String(saved.id));
        if (idx >= 0) {
          for (let i = Math.max(0, idx - 1); i <= Math.min(images.length - 1, idx + 1); i += 1) {
            if (images[i] && !targets.includes(images[i])) targets.push(images[i]);
          }
        }
      }
      // Warm the small WebP cache instead of decoding five full-resolution
      // originals in the background on every shelf hover.
      await warmThumbnails(targets, targets.length);
    } catch {} finally {
      prewarmInflight.delete(key);
    }
  })();

  prewarmInflight.set(key, task);
  return task;
}

let idlePrewarmTimer = 0;
function scheduleShelfPrewarm() {
  clearTimeout(idlePrewarmTimer);
  if (!state.shelf.length || !el.galleryView.hidden) return;
  idlePrewarmTimer = setTimeout(() => {
    scheduleIdleTask(async () => {
      const targets = state.shelf.filter((item) => item.exists !== false).slice(0, 3);
      for (const item of targets) {
        if (!el.galleryView.hidden) break;
        await prewarmFolder(item.path, 3);
      }
    });
  }, 1200);
}

const observer = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    observer.unobserve(entry.target);
    queue.push(entry.target);
  }
  pumpThumbs();
}, { root: el.galleryScroll, rootMargin: '240px 0px' });

const viewer = createViewerController({
  isFavorite: (path) => state.favorites.has(path),
  toggleFavorite: (index, image) => toggleFavorite(index, image),
  getGridCardThumb: (imageId) => cardById.get(String(imageId)) || null,
  resolveThumb: (image) => getCachedThumb(image?.url) || image?.url || '',
  onIndexChange: handleIndexChange,
  onClose: handleViewerClose,
  onToast: showToast,
  onHelp: openGuide,
  revealInFolder: revealInFolder,
  initialAnimStyle: state.animStyle,
  onAnimStyleChange: (style) => {
    state.animStyle = style;
    write(KEYS.animStyle, style);
    if (el.animStyleSelect) el.animStyleSelect.value = style;
  },
});

function attachThumb(thumb) {
  if (!thumb?.isConnected || !thumb.dataset.src) return;
  const rawSrc = thumb.dataset.src;
  const generation = loadGeneration;
  let settled = false;
  let usingRaw = false;
  let blobFallbackArmed = false;
  activeLoads += 1;

  const settle = () => {
    if (settled) return;
    settled = true;
    thumb.onload = null;
    thumb.onerror = null;
    if (generation !== loadGeneration) return;
    activeLoads = Math.max(0, activeLoads - 1);
    pumpThumbs();
  };
  const armBlobFallback = () => {
    if (blobFallbackArmed || !thumb.isConnected || usingRaw || !rawSrc) return;
    const current = thumb.currentSrc || thumb.src || '';
    if (!current.startsWith('blob:')) return;
    blobFallbackArmed = true;
    // The LRU may revoke this object URL later. If Chromium has to re-read it,
    // fall back to the still-valid original exactly once. Load accounting was
    // already settled above, so this handler must not call settle() again.
    thumb.onerror = () => {
      thumb.onerror = null;
      if (!thumb.isConnected || usingRaw || generation !== loadGeneration) return;
      usingRaw = true;
      thumb.src = rawSrc;
    };
  };
  const loaded = () => {
    thumb.closest('.photo-card')?.classList.add('is-loaded');
    settle();
    armBlobFallback();
  };
  const failed = () => {
    if (!usingRaw && rawSrc && thumb.src !== rawSrc) {
      // A revoked / corrupt thumbnail must never leave a blank card.
      usingRaw = true;
      thumb.src = rawSrc;
      if (thumb.complete && thumb.naturalWidth) loaded();
      return;
    }
    settle();
  };
  const applySource = (source) => {
    if (settled || !thumb.isConnected || generation !== loadGeneration) {
      settle();
      return;
    }
    usingRaw = source === rawSrc;
    thumb.onload = loaded;
    thumb.onerror = failed;
    thumb.src = source;
    if (thumb.complete && thumb.naturalWidth) loaded();
  };

  const cached = getCachedThumb(rawSrc);
  if (cached) {
    applySource(cached);
    return;
  }
  requestThumb(rawSrc).then((source) => {
    if (settled) return;
    applySource(source || rawSrc);
  }).catch(() => {
    if (!settled) applySource(rawSrc);
  });
}

function pumpThumbs() {
  const remaining = thumbsDeferredUntil - performance.now();
  if (remaining > 0) {
    // Cached WebP thumbnails are already in memory, so mount them immediately
    // at frame 0 while deferring uncached decodes until after the entrance animation.
    const rest = [];
    while (queue.length) {
      const thumb = queue.shift();
      if (!thumb?.isConnected || !thumb.dataset.src) continue;
      if (getCachedThumb(thumb.dataset.src)) {
        attachThumb(thumb);
      } else {
        rest.push(thumb);
      }
    }
    queue.push(...rest);
    if (queue.length && !deferTimer) {
      deferTimer = setTimeout(() => {
        deferTimer = 0;
        pumpThumbs();
      }, remaining + 8);
    }
    return;
  }
  while (activeLoads < MAX_LOADS && queue.length) {
    const thumb = queue.shift();
    if (!thumb?.isConnected || !thumb.dataset.src) continue;
    attachThumb(thumb);
  }
}

function resetThumbs() {
  loadGeneration += 1;
  queue.length = 0;
  activeLoads = 0;
  clearTimeout(deferTimer);
  deferTimer = 0;
  thumbsDeferredUntil = 0;
  observer.disconnect();
}

function selectedCollection() {
  if (state.collection === '__all__') return null;
  return state.collections.find((collection) => collection && !collection.isAll
    && String(collection.id ?? collection.relativeDir ?? collection.name ?? '') === state.collection) || null;
}

function visibleImages() {
  const collection = selectedCollection();
  const list = state.images.filter((image) => {
    if (state.favOnly && !state.favorites.has(image.path)) return false;
    return !collection || image.relativeDir === collection.relativeDir;
  });
  if (state.sort === 'mtime') {
    list.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  } else if (state.sort === 'size') {
    list.sort((a, b) => (b.size || 0) - (a.size || 0));
  } else {
    list.sort((a, b) => collator.compare(a.name || '', b.name || '')
      || collator.compare(a.relativePath || '', b.relativePath || ''));
  }
  return list;
}

function showToast(message, type = 'info') {
  const toast = document.createElement('div');
  toast.className = 'toast';
  if (type === 'success') toast.classList.add('toast--success');
  else if (type === 'error') toast.classList.add('toast--error');
  toast.textContent = message;
  el.toastContainer.append(toast);
  setTimeout(() => {
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 260);
  }, 3000);
}

function showGallery() {
  clearTimeout(pendingGridCleanupTimer);
  pendingGridCleanupTimer = 0;
  el.welcomeView.classList.remove('is-initial');
  el.welcomeView.hidden = true;
  el.galleryView.hidden = false;
  if (el.homeBtn) el.homeBtn.hidden = false;
  if (el.titleBreadcrumbSep) el.titleBreadcrumbSep.hidden = false;
}

function showWelcome({ fromGallery = false } = {}) {
  el.welcomeView.hidden = false;
  el.galleryView.hidden = true;
  if (el.homeBtn) el.homeBtn.hidden = true;
  if (el.titleBreadcrumbSep) el.titleBreadcrumbSep.hidden = true;
  renderShelf();
  renderRecent();
  refreshCovers({ force: !fromGallery });
}

function setLoading(loading) {
  el.galleryLoading.hidden = !loading;
  el.galleryView.setAttribute('aria-busy', String(loading));
}

function applyDensity() {
  el.galleryGrid.dataset.density = state.density;
  el.densityControl.querySelectorAll('[data-density]').forEach((button) => {
    const active = button.dataset.density === state.density;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function syncRecursive() {
  el.recursiveToggle.classList.toggle('is-on', state.recursive);
  el.recursiveToggle.setAttribute('aria-pressed', String(state.recursive));
}

function updateFavoriteMeta() {
  const count = state.favorites.size;
  el.filterFavCount.textContent = String(count);
  el.filterFavCount.hidden = count === 0;
  el.exportFavBtn.disabled = count === 0;
  el.filterFavBtn.classList.toggle('is-active', state.favOnly);
  el.filterFavBtn.setAttribute('aria-pressed', String(state.favOnly));
}

function updateTitle() {
  el.titleFolderName.textContent = state.folder?.name || '我的陈列架';
  const total = state.visible.length;
  if (!state.folder) el.titleProgress.textContent = '';
  else if (state.viewed && total) el.titleProgress.textContent = `${Math.min(state.index + 1, total)} / ${total}`;
  else el.titleProgress.textContent = `共 ${total} 张`;
}

function renderCollections() {
  const previous = state.collection;
  el.collectionSelect.replaceChildren(new Option('全部平铺', '__all__'));
  for (const collection of state.collections) {
    if (!collection || collection.isAll) continue;
    const value = String(collection.id ?? collection.relativeDir ?? collection.name ?? '');
    const label = collection.count ? `${collection.name} · ${collection.count}` : collection.name;
    el.collectionSelect.append(new Option(label, value));
  }
  const exists = [...el.collectionSelect.options].some((option) => option.value === previous);
  state.collection = exists ? previous : '__all__';
  el.collectionSelect.value = state.collection;
}

function makeCard(image, index) {
  const card = document.createElement('article');
  card.className = 'photo-card';
  card.dataset.id = String(image.id);
  card.setAttribute('role', 'listitem');

  const hit = document.createElement('button');
  hit.type = 'button';
  hit.className = 'photo-card-hit';
  const thumb = document.createElement('img');
  thumb.className = 'photo-thumb';
  thumb.decoding = 'async';
  thumb.alt = image.name || '';
  thumb.dataset.src = image.url;
  const skeleton = document.createElement('div');
  skeleton.className = 'photo-skeleton';
  const meta = document.createElement('div');
  meta.className = 'photo-card-meta';
  const name = document.createElement('span');
  name.className = 'photo-card-name';
  name.textContent = image.name || '';
  meta.append(name);
  const badge = document.createElement('span');
  badge.className = 'photo-card-index';
  badge.textContent = String(index + 1);
  hit.append(thumb, skeleton, meta, badge);
  hit.addEventListener('click', () => openViewer(index));

  const favorite = document.createElement('button');
  favorite.type = 'button';
  favorite.className = 'photo-fav';
  favorite.setAttribute('aria-label', state.favorites.has(image.path) ? '取消收藏' : '收藏');
  favorite.innerHTML = '<svg viewBox="0 0 20 20" fill="none"><path d="M10 16.2s-6.1-3.35-6.1-7.1c0-2.1 1.55-3.6 3.42-3.6 1.1 0 2.05.52 2.68 1.48a3.17 3.17 0 0 1 2.68-1.48c1.87 0 3.42 1.5 3.42 3.6 0 3.75-6.1 7.1-6.1 7.1Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>';
  favorite.addEventListener('click', () => toggleFavorite(image));

  if (state.favorites.has(image.path)) {
    card.classList.add('is-favorite');
    favorite.classList.add('is-favorite');
  }
  card.append(hit, favorite);
  cardById.set(String(image.id), card);
  observer.observe(thumb);
  return card;
}

function revealPendingScroll() {
  if (pendingScrollIndex < 0) return;
  const image = state.visible[pendingScrollIndex];
  const card = image ? cardById.get(String(image.id)) : null;
  if (!card?.isConnected) return;
  pendingScrollIndex = -1;
  requestAnimationFrame(() => {
    if (card.isConnected && !el.galleryView.hidden) {
      card.scrollIntoView({ block: 'center' });
    }
  });
}

function appendGridBatch(list, start, end, generation) {
  if (generation !== gridGeneration) return false;
  const fragment = document.createDocumentFragment();
  for (let index = start; index < end; index += 1) {
    fragment.append(makeCard(list[index], index));
  }
  if (generation !== gridGeneration) return false;
  el.galleryGrid.append(fragment);
  revealPendingScroll();
  return true;
}

function scheduleGridBatch(list, nextIndex, generation) {
  if (nextIndex >= list.length || generation !== gridGeneration) return;
  gridBuildFrame = requestAnimationFrame(() => {
    gridBuildFrame = 0;
    if (generation !== gridGeneration) return;
    const end = Math.min(list.length, nextIndex + GRID_BATCH_SIZE);
    if (!appendGridBatch(list, nextIndex, end, generation)) return;
    if (end < list.length) scheduleGridBatch(list, end, generation);
  });
}

function renderGrid() {
  gridGeneration += 1;
  const generation = gridGeneration;
  if (gridBuildFrame) cancelAnimationFrame(gridBuildFrame);
  gridBuildFrame = 0;
  pendingScrollIndex = -1;
  resetThumbs();
  cardById = new Map();
  el.galleryGrid.replaceChildren();
  const list = visibleImages();
  state.visible = list;

  // Large folders are mounted in two stages: enough cards for an immediate
  // first screenful, then small requestAnimationFrame batches so a single
  // synchronous DOM build can never block the main thread for hundreds of ms.
  const firstEnd = Math.min(list.length, GRID_FIRST_BATCH);
  appendGridBatch(list, 0, firstEnd, generation);
  if (firstEnd < list.length) scheduleGridBatch(list, firstEnd, generation);

  const collection = selectedCollection();
  el.galleryEmpty.hidden = list.length > 0;
  el.galleryEmptyTitle.textContent = state.favOnly ? '还没有精选照片'
    : (state.images.length ? '这个分组还没有照片' : '这里暂时没有照片');
  el.galleryEmptyText.textContent = state.favOnly
    ? '按 F 或点击卡片右上角的心形，把喜欢的照片留在这里。'
    : (state.images.length ? '换一个套图分组，或关闭「仅看精选」再试试。' : '打开或拖入一个文件夹，让照片在这里亮起来。');
  el.galleryTotal.textContent = String(list.length);
  el.galleryTitle.textContent = state.favOnly ? `精选 · ${collection?.name || '全部平铺'}` : (collection?.name || '全部平铺');
  el.gallerySubtitle.textContent = state.folder
    ? `${state.folder.name} · ${state.recursive ? '含子目录' : '当前目录'} · ${list.length} 张`
    : '正在准备画廊';
  el.galleryStatusText.textContent = list.length
    ? `显示 ${list.length} / ${state.images.length} 张 · 精选 ${state.favorites.size} 张`
    : '没有匹配的照片';
  updateFavoriteMeta();
}

function scrollToCard(index) {
  if (!Number.isInteger(index) || index < 0 || index >= state.visible.length) {
    pendingScrollIndex = -1;
    return;
  }
  pendingScrollIndex = index;
  revealPendingScroll();
}

function cancelGridBuild() {
  gridGeneration += 1;
  if (gridBuildFrame) cancelAnimationFrame(gridBuildFrame);
  gridBuildFrame = 0;
  pendingScrollIndex = -1;
}

function openViewer(index) {
  if (!state.visible.length) return;
  state.index = Math.max(0, Math.min(index, state.visible.length - 1));
  state.viewed = true;
  updateTitle();
  viewer.open(state.visible, state.index, cardById.get(String(state.visible[state.index].id))?.getBoundingClientRect() || null);
}

function handleIndexChange(index, image) {
  state.index = index;
  state.viewed = true;
  if (state.folder && image) {
    progressStore[state.folder.path] = {
      id: image.id,
      index,
      total: state.visible.length || index + 1,
      at: Date.now(),
    };
    scheduleProgressPersist();
  }
  updateTitle();
}

function handleViewerClose() {
  flushProgress();
  updateTitle();
  if (el.galleryView.hidden) renderRecent();
}

function persistFavorites() {
  if (!state.folder) return;
  const favorites = readStore(KEYS.favorites);
  if (state.favorites.size) favorites[state.folder.path] = [...state.favorites];
  else delete favorites[state.folder.path];
  write(KEYS.favorites, favorites);
}

function paintFavorite(image, liked, pop) {
  const card = cardById.get(String(image.id));
  if (!card) return;
  card.classList.toggle('is-favorite', liked);
  const button = card.querySelector('.photo-fav');
  if (!button) return;
  button.classList.toggle('is-favorite', liked);
  button.setAttribute('aria-label', liked ? '取消收藏' : '收藏');
  if (!pop || !liked) return;
  button.classList.remove('heart-pop');
  void button.offsetWidth;
  button.classList.add('heart-pop');
  setTimeout(() => button.classList.remove('heart-pop'), 360);
}

function toggleFavorite(indexOrImage, maybeImage) {
  const image = typeof indexOrImage === 'number' ? maybeImage : indexOrImage;
  if (!image?.path) return false;
  const liked = !state.favorites.has(image.path);
  if (liked) state.favorites.add(image.path);
  else state.favorites.delete(image.path);
  persistFavorites();
  paintFavorite(image, liked, true);
  viewer.updateFavoriteUI();
  updateFavoriteMeta();
  if (state.favOnly) {
    renderGrid();
    if (viewer.isOpen()) {
      if (state.visible.length === 0) {
        viewer.close();
      } else {
        const nextIndex = Math.min(viewer.getCurrentIndex(), state.visible.length - 1);
        state.index = nextIndex;
        updateTitle();
        viewer.setImages(state.visible, nextIndex);
      }
    }
  }
  return liked;
}

function setFavOnly(active) {
  state.favOnly = Boolean(active);
  renderGrid();
  updateTitle();
  el.galleryScroll.scrollTop = 0;
}

async function exportFavorites() {
  const paths = state.images.filter((image) => state.favorites.has(image.path)).map((image) => image.path);
  if (!paths.length) {
    showToast('还没有精选照片', 'error');
    return;
  }
  try {
    const result = await window.luminaAPI.exportFavorites(paths);
    if (result?.canceled) return;
    if (result?.ok) showToast(`已导出 ${result.count ?? paths.length} 张精选照片`, 'success');
    else showToast('导出失败', 'error');
  } catch {
    showToast('导出失败', 'error');
  }
}

function persistShelf() {
  write(
    KEYS.shelf,
    state.shelf.map(({ path, label, count, addedAt }) => ({ path, label, count, addedAt })),
  );
}

function persistShelfDismissed() {
  write(KEYS.shelfDismissed, [...state.shelfDismissed]);
}

function isOnShelf(folderPath) {
  return Boolean(folderPath && state.shelf.some((item) => item.path === folderPath));
}

function upsertShelfEntry(folderPath, { label, coverUrl, count, forceReenable = false } = {}) {
  if (!folderPath) return false;
  if (forceReenable) {
    const wasDismissed = state.shelfDismissed.delete(folderPath);
    if (wasDismissed) persistShelfDismissed();
  }
  if (state.shelfDismissed.has(folderPath)) return false;

  const existing = state.shelf.find((item) => item.path === folderPath);
  if (existing) {
    let changed = false;
    if (coverUrl && existing.coverUrl !== coverUrl) {
      existing.coverUrl = coverUrl;
      changed = true;
    }
    if (count !== undefined && count !== null) {
      const nextCount = Number(count) || 0;
      if (existing.count !== nextCount) {
        existing.count = nextCount;
        changed = true;
      }
    }
    if (existing.exists !== true) {
      existing.exists = true;
      changed = true;
    }
    if (changed) persistShelf();
    return true;
  }

  state.shelf.push({
    path: folderPath,
    label: label || basename(folderPath),
    coverUrl: coverUrl || '',
    count: Number(count) || 0,
    exists: true,
    addedAt: Date.now(),
  });
  persistShelf();
  return true;
}

function dismissFromShelf(folderPath) {
  if (!folderPath) return;
  state.shelf = state.shelf.filter((item) => item.path !== folderPath);
  state.shelfDismissed.add(folderPath);
  persistShelf();
  persistShelfDismissed();
  syncShelfPin();
}

function syncShelfPin() {
  if (!el.shelfPinBtn || !el.shelfPinLabel) return;
  const pinned = isOnShelf(state.folder?.path);
  el.shelfPinBtn.classList.toggle('is-on', pinned);
  el.shelfPinBtn.setAttribute('aria-pressed', String(pinned));
  el.shelfPinBtn.title = pinned ? '点击下架，不再在陈列架显示' : '将该文件夹摆上陈列架';
  el.shelfPinLabel.textContent = pinned ? '已陈列' : '上架陈列';
}

function startRenameShelf(card, item) {
  if (card.querySelector('.shelf-name-input')) return;
  const nameEl = card.querySelector('.shelf-name');
  if (!nameEl) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'shelf-name-input';
  input.value = item.label || basename(item.path);
  input.maxLength = 80;
  nameEl.hidden = true;
  card.draggable = false;
  card.append(input);
  input.focus();
  input.select();

  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    if (commit) {
      const next = input.value.trim() || basename(item.path);
      if (next !== item.label) {
        item.label = next;
        persistShelf();
        showToast('已更新陈列名称', 'success');
      }
    }
    input.remove();
    nameEl.hidden = false;
    nameEl.textContent = item.label || basename(item.path);
    renderShelf();
  };

  input.addEventListener('keydown', (event) => {
    if (handleF11Key(event)) {
      event.stopPropagation();
      return;
    }
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

function bindCoverImage(img, placeholder, rawUrl) {
  img.dataset.rawSrc = rawUrl;
  const resolvedSrc = getCoverSrc(rawUrl);
  // A memory-cached blob stays as-is; a remote cover goes through the disk
  // thumbnail protocol so a warm cache is a small WebP instead of the original.
  const requestSrc = toThumbProtocolUrl(resolvedSrc || rawUrl);
  let done = false;
  let retriedWithoutCors = false;
  const onLoaded = () => {
    if (done) return;
    done = true;
    img.onload = null;
    img.onerror = null;
    img.classList.add('is-loaded');
    placeholder.hidden = true;
    maybeDownscaleCover(img, rawUrl);
  };
  const onError = () => {
    if (done) return;
    if (!retriedWithoutCors) {
      retriedWithoutCors = true;
      // Last-resort fallback: the untouched original URL, without CORS.
      img.removeAttribute('crossorigin');
      img.src = rawUrl;
      if (img.complete && img.naturalWidth) onLoaded();
      return;
    }
    img.onload = null;
    img.onerror = null;
  };
  img.onload = onLoaded;
  img.onerror = onError;
  img.src = requestSrc;
  if (img.complete && img.naturalWidth) {
    onLoaded();
  } else {
    img.classList.remove('is-loaded');
    placeholder.hidden = false;
  }
}

/* Shelf search / sort / reorder helpers live in `shelf-model.js` so the exact
   same implementation is unit-tested without a DOM or Electron bridge. */

function createShelfCardEntry(item) {
  const card = document.createElement('article');
  card.className = 'shelf-card';
  card.dataset.path = item.path;

  const hit = document.createElement('button');
  hit.type = 'button';
  hit.className = 'shelf-card-hit';
  hit.title = item.path;

  const cover = document.createElement('div');
  cover.className = 'shelf-cover';
  const placeholder = document.createElement('span');
  placeholder.className = 'shelf-cover-placeholder';
  placeholder.innerHTML = '<svg viewBox="0 0 24 24" fill="none"><rect x="4" y="4.5" width="16" height="15" rx="2" stroke="currentColor" stroke-width="1.2"/><circle cx="9.2" cy="9.5" r="1.4" stroke="currentColor" stroke-width="1.2"/><path d="m5.5 17 4.8-5 3.6 3.5 2.4-2.5L19 17" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  cover.append(placeholder);

  let img = null;
  if (item.coverUrl) {
    img = document.createElement('img');
    img.className = 'shelf-cover-img';
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.alt = item.label || basename(item.path);
    cover.append(img);
    bindCoverImage(img, placeholder, item.coverUrl);
  }

  const badge = document.createElement('span');
  badge.className = 'shelf-count';
  badge.textContent = item.exists === false ? '未找到' : (item.count ? `${item.count}P` : '空');
  cover.append(badge);

  const name = document.createElement('span');
  name.className = 'shelf-name';
  name.textContent = item.label || basename(item.path);

  const entry = {
    card,
    item,
    hit,
    cover,
    placeholder,
    img,
    badge,
    name,
    rawUrl: item.coverUrl || '',
  };

  name.addEventListener('dblclick', (event) => {
    event.preventDefault();
    event.stopPropagation();
    startRenameShelf(card, entry.item);
  });

  hit.append(cover, name);
  hit.addEventListener('click', (event) => {
    if (performance.now() < shelfSuppressClickUntil) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    loadFolder(entry.item.path, entry.item.label, {
      originRect: cover.getBoundingClientRect(),
      coverSrc: getCoverSrc(entry.item.coverUrl),
    });
  });
  card.addEventListener('pointerenter', () => prewarmFolder(entry.item.path, 4), { passive: true });
  card.addEventListener('focusin', () => prewarmFolder(entry.item.path, 4), { passive: true });

  const actions = document.createElement('div');
  actions.className = 'shelf-card-actions';

  const renameBtn = document.createElement('button');
  renameBtn.type = 'button';
  renameBtn.className = 'shelf-action-btn';
  renameBtn.title = '修改显示名称';
  renameBtn.setAttribute('aria-label', '修改显示名称');
  renameBtn.innerHTML = '<svg viewBox="0 0 16 16" fill="none"><path d="M11.4 2.6a1.4 1.4 0 0 1 2 2L5.6 12.4l-2.7.7.7-2.7 7.8-7.8Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';
  renameBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    startRenameShelf(card, entry.item);
  });

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'shelf-action-btn shelf-action-btn--remove';
  removeBtn.title = '下架不陈列';
  removeBtn.setAttribute('aria-label', '下架不陈列');
  removeBtn.innerHTML = '<svg viewBox="0 0 16 16" fill="none"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>';
  removeBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    dismissFromShelf(entry.item.path);
    renderShelf();
    showToast('已下架不陈列');
  });

  actions.append(renameBtn, removeBtn);
  card.append(hit, actions);
  bindShelfCardReorder(card, entry);
  return entry;
}

function shelfReorderEnabled() {
  return canReorderShelf(state.shelfSort, state.shelfQuery);
}

function shelfA11yLabel(item, index) {
  const parts = [shelfItemLabel(item)];
  if (item.exists === false) parts.push('文件夹未找到');
  else if (item.count) parts.push(`${item.count} 张`);
  parts.push(`第 ${index + 1} 项`);
  if (shelfReorderEnabled()) parts.push('按 Alt 加左右方向键调整顺序');
  return parts.join('，');
}

function syncShelfCard(entry, item, index) {
  entry.item = item;
  const nextBadge = item.exists === false ? '未找到' : (item.count ? `${item.count}P` : '空');
  if (entry.badge.textContent !== nextBadge) entry.badge.textContent = nextBadge;

  const nextName = shelfItemLabel(item);
  const editing = Boolean(entry.card.querySelector('.shelf-name-input'));
  if (!editing && entry.name.textContent !== nextName) entry.name.textContent = nextName;

  const nextRawUrl = item.coverUrl || '';
  if (nextRawUrl !== entry.rawUrl) {
    entry.rawUrl = nextRawUrl;
    if (nextRawUrl) {
      if (!entry.img) {
        entry.img = document.createElement('img');
        entry.img.className = 'shelf-cover-img';
        entry.img.crossOrigin = 'anonymous';
        entry.img.decoding = 'async';
        entry.cover.insertBefore(entry.img, entry.badge);
      }
      entry.img.alt = nextName;
      bindCoverImage(entry.img, entry.placeholder, nextRawUrl);
    } else if (entry.img) {
      entry.img.remove();
      entry.img = null;
      entry.placeholder.hidden = false;
    }
  } else if (entry.img && entry.img.alt !== nextName) {
    entry.img.alt = nextName;
  }

  entry.card.tabIndex = 0;
  entry.card.draggable = shelfReorderEnabled() && !editing;
  entry.card.setAttribute('aria-label', shelfA11yLabel(item, index));
  entry.hit.title = shelfReorderEnabled()
    ? String(item.path || '')
    : `${item.path || ''}\n拖动排序需切到「自定义排列」并清空检索`;
}

function syncShelfControls() {
  if (el.shelfSearchInput && el.shelfSearchInput.value !== state.shelfQuery) {
    el.shelfSearchInput.value = state.shelfQuery;
  }
  if (el.shelfSearchClear) el.shelfSearchClear.hidden = !state.shelfQuery;
  if (el.shelfSortSelect && el.shelfSortSelect.value !== state.shelfSort) {
    el.shelfSortSelect.value = state.shelfSort;
  }
  if (el.shelfSortSelect) {
    el.shelfSortSelect.title = shelfReorderEnabled()
      ? '自定义排列下可拖动卡片，或用 Alt + 左右方向键调整顺序'
      : '拖动排序需切回「自定义排列」并清空检索';
  }
  el.shelfSection?.classList.toggle('is-reorder-enabled', shelfReorderEnabled());
}

function showShelfReorderHint(message) {
  if (shelfReorderHintShown) return;
  shelfReorderHintShown = true;
  showToast(message || '仅「自定义排列」且检索为空时可拖动排序');
}

function resetShelfSearch({ focus = true } = {}) {
  state.shelfQuery = '';
  if (el.shelfSearchInput) el.shelfSearchInput.value = '';
  renderShelf();
  if (focus) el.shelfSearchInput?.focus({ preventScroll: true });
}

function focusShelfCard(path) {
  requestAnimationFrame(() => {
    const entry = shelfCardByPath.get(path);
    if (entry?.card.isConnected) entry.card.focus({ preventScroll: true });
  });
}

function reorderShelf(sourcePath, targetPath, position = 'before') {
  if (!shelfReorderEnabled()) return false;
  const next = reorderShelfItems(state.shelf, sourcePath, targetPath, position);
  if (!next) return false;
  state.shelf = next;
  persistShelf();
  renderShelf();
  focusShelfCard(sourcePath);
  return true;
}

function moveShelfByKeyboard(sourcePath, offset) {
  if (!shelfReorderEnabled() || el.welcomeView.hidden) return false;
  const next = moveShelfItemByOffset(state.shelf, sourcePath, offset);
  if (!next) return false;
  state.shelf = next;
  persistShelf();
  renderShelf();
  focusShelfCard(sourcePath);
  return true;
}

function clearShelfDropHints() {
  if (shelfDropTarget) {
    shelfDropTarget.classList.remove('is-drop-before', 'is-drop-after');
  }
  shelfDropTarget = null;
  shelfDropPosition = '';
}

function finishShelfDrag() {
  for (const entry of shelfCardByPath.values()) entry.card.classList.remove('is-dragging');
  clearShelfDropHints();
  shelfDragPath = '';
}

function isShelfInternalDrag(event) {
  if (!shelfDragPath) return false;
  const types = Array.from(event.dataTransfer?.types || []);
  if (types.includes('Files')) return false;
  return types.includes(SHELF_DRAG_MIME);
}

function shelfDragPayload(event) {
  try {
    return event.dataTransfer?.getData(SHELF_DRAG_MIME) || '';
  } catch {
    return '';
  }
}

function getShelfDropPosition(card, event) {
  const rect = card.getBoundingClientRect();
  return event.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
}

function setShelfDropHint(card, position) {
  if (shelfDropTarget === card && shelfDropPosition === position) return;
  clearShelfDropHints();
  card.classList.add(position === 'after' ? 'is-drop-after' : 'is-drop-before');
  shelfDropTarget = card;
  shelfDropPosition = position;
}

function bindShelfCardReorder(card, entry) {
  card.tabIndex = 0;

  card.addEventListener('keydown', (event) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (!shelfReorderEnabled() || el.welcomeView.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    moveShelfByKeyboard(entry.item.path, event.key === 'ArrowLeft' ? -1 : 1);
  });

  card.addEventListener('dragstart', (event) => {
    if (!shelfReorderEnabled() || card.querySelector('.shelf-name-input')) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    event.stopPropagation();
    shelfDragPath = entry.item.path;
    shelfSuppressClickUntil = performance.now() + 400;
    event.dataTransfer.effectAllowed = 'move';
    // Never add 'Files': the document-level handlers route that to #drop-overlay.
    try {
      event.dataTransfer.setData(SHELF_DRAG_MIME, entry.item.path);
      event.dataTransfer.setData('text/plain', entry.item.path);
    } catch {}
    card.classList.add('is-dragging');
    clearShelfDropHints();
  });

  card.addEventListener('dragend', () => finishShelfDrag());

  card.addEventListener('dragover', (event) => {
    if (!isShelfInternalDrag(event) || entry.item.path === shelfDragPath) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setShelfDropHint(card, getShelfDropPosition(card, event));
  });

  card.addEventListener('dragleave', (event) => {
    if (!isShelfInternalDrag(event)) return;
    if (event.relatedTarget instanceof Node && card.contains(event.relatedTarget)) return;
    event.stopPropagation();
    if (shelfDropTarget === card) clearShelfDropHints();
  });

  card.addEventListener('drop', (event) => {
    if (!isShelfInternalDrag(event)) return;
    if (entry.item.path === shelfDragPath) {
      finishShelfDrag();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const position = getShelfDropPosition(card, event);
    const sourcePath = shelfDragPayload(event) || shelfDragPath;
    finishShelfDrag();
    if (sourcePath) reorderShelf(sourcePath, entry.item.path, position);
  });
}

function handleShelfGridDragOver(event) {
  if (!isShelfInternalDrag(event)) return;
  if (event.target.closest?.('.shelf-card')) return;
  event.preventDefault();
  event.stopPropagation();
  event.dataTransfer.dropEffect = 'move';
  const cards = [...el.shelfGrid.querySelectorAll('.shelf-card')];
  const lastCard = cards[cards.length - 1];
  if (!lastCard || lastCard.dataset.path === shelfDragPath) {
    clearShelfDropHints();
    return;
  }
  setShelfDropHint(lastCard, 'after');
}

function handleShelfGridDragLeave(event) {
  if (!isShelfInternalDrag(event)) return;
  if (event.relatedTarget instanceof Node && el.shelfGrid.contains(event.relatedTarget)) return;
  clearShelfDropHints();
}

function handleShelfGridDrop(event) {
  if (!isShelfInternalDrag(event)) return;
  if (event.target.closest?.('.shelf-card')) return;
  event.preventDefault();
  event.stopPropagation();
  const sourcePath = shelfDragPayload(event) || shelfDragPath;
  const cards = [...el.shelfGrid.querySelectorAll('.shelf-card')];
  const lastPath = cards[cards.length - 1]?.dataset.path || '';
  finishShelfDrag();
  if (sourcePath && lastPath && sourcePath !== lastPath) {
    reorderShelf(sourcePath, lastPath, 'after');
  }
}

function renderShelf() {
  if (!el.shelfGrid) return;
  syncShelfControls();

  if (!state.shelf.length) {
    finishShelfDrag();
    shelfCardByPath.clear();
    if (el.shelfFilterEmpty) el.shelfFilterEmpty.hidden = true;
    if (!shelfEmptyCard) {
      const empty = document.createElement('button');
      empty.type = 'button';
      empty.className = 'shelf-empty-card';
      empty.innerHTML = '<svg viewBox="0 0 18 18" fill="none"><path d="M9 3.75v10.5M3.75 9h10.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg><span>点击挑选你的写真集或设定集文件夹，拿第一张图当封面摆上陈列架</span>';
      empty.addEventListener('click', addFoldersToShelf);
      shelfEmptyCard = empty;
    }
    if (el.shelfGrid.children.length !== 1 || el.shelfGrid.firstElementChild !== shelfEmptyCard) {
      el.shelfGrid.replaceChildren(shelfEmptyCard);
    }
    return;
  }

  if (shelfEmptyCard?.isConnected) shelfEmptyCard.remove();

  const visibleItems = filterAndSortShelf(state.shelf, {
    query: state.shelfQuery,
    sort: state.shelfSort,
    recent: state.recent,
    progress: progressStore,
  });
  const activePaths = new Set(state.shelf.map((item) => item.path));
  const visiblePaths = new Set(visibleItems.map((item) => item.path));

  // Cards that no longer exist are discarded; cards merely filtered out are
  // detached but kept (with their decoded <img>) in shelfCardByPath.
  for (const [cardPath, entry] of shelfCardByPath.entries()) {
    if (!activePaths.has(cardPath)) {
      entry.card.remove();
      shelfCardByPath.delete(cardPath);
    } else if (!visiblePaths.has(cardPath)) {
      entry.card.remove();
    }
  }

  // Keep metadata of hidden cards current without creating cards for new
  // items that the active query filters out.
  state.shelf.forEach((item, index) => {
    const entry = shelfCardByPath.get(item.path);
    if (entry) syncShelfCard(entry, item, index);
  });

  const orderedCards = [];
  visibleItems.forEach((item, index) => {
    let entry = shelfCardByPath.get(item.path);
    if (!entry) {
      entry = createShelfCardEntry(item);
      shelfCardByPath.set(item.path, entry);
    }
    syncShelfCard(entry, item, index);
    orderedCards.push(entry.card);
  });

  if (el.shelfFilterEmpty) {
    el.shelfFilterEmpty.hidden = !(state.shelfQuery.trim() && visibleItems.length === 0);
  }

  let orderMismatch = el.shelfGrid.children.length !== orderedCards.length;
  if (!orderMismatch) {
    for (let i = 0; i < orderedCards.length; i += 1) {
      if (el.shelfGrid.children[i] !== orderedCards[i]) {
        orderMismatch = true;
        break;
      }
    }
  }
  if (orderMismatch) {
    const fragment = document.createDocumentFragment();
    for (const card of orderedCards) fragment.append(card);
    el.shelfGrid.replaceChildren(fragment);
  }
}

let inspectToken = 0;
async function refreshCovers({ force = false } = {}) {
  const allPaths = [...new Set([
    ...state.shelf.map((item) => item.path),
    ...state.recent.map((item) => item.path),
  ])];
  if (!allPaths.length || !window.luminaAPI.inspectFolders) return;

  const cacheFresh = !force
    && lastInspectAt > 0
    && lastInspectRecursive === state.recursive
    && (Date.now() - lastInspectAt < INSPECT_TTL_MS);

  const paths = cacheFresh
    ? [...new Set([
      ...state.shelf.filter((item) => item.exists !== false && !item.coverUrl).map((item) => item.path),
      ...state.recent.filter((item) => !item.cover).map((item) => item.path),
    ])]
    : allPaths;

  if (!paths.length) {
    scheduleShelfPrewarm();
    return;
  }

  const token = ++inspectToken;
  try {
    const infoList = await window.luminaAPI.inspectFolders(paths, { recursive: state.recursive });
    if (token !== inspectToken || !Array.isArray(infoList)) return;
    if (!cacheFresh) {
      lastInspectAt = Date.now();
      lastInspectRecursive = state.recursive;
    }
    const byPath = new Map(infoList.map((info) => [info.path, info]));
    let shelfChanged = false;
    for (const item of state.shelf) {
      const info = byPath.get(item.path);
      if (!info) continue;
      if (item.coverUrl !== info.coverUrl || item.count !== info.count || item.exists !== info.exists) {
        item.coverUrl = info.coverUrl || '';
        item.count = info.count || 0;
        item.exists = info.exists !== false;
        shelfChanged = true;
      }
    }
    let recentChanged = false;
    for (const item of state.recent) {
      const info = byPath.get(item.path);
      if (!info) continue;
      if (item.cover !== info.coverUrl || item.count !== info.count) {
        item.cover = info.coverUrl || '';
        item.count = info.count || 0;
        recentChanged = true;
      }
    }
    if (shelfChanged && el.galleryView.hidden) renderShelf();
    if (recentChanged && el.galleryView.hidden) renderRecent();
    scheduleShelfPrewarm();
  } catch {}
}

function describeShelfAddition(added, addedPaths = []) {
  if (!state.shelfQuery.trim()) return `已收录 ${added} 套到陈列架`;
  const visiblePaths = new Set(filterAndSortShelf(state.shelf, {
    query: state.shelfQuery,
    sort: state.shelfSort,
    recent: state.recent,
    progress: progressStore,
  }).map((item) => item.path));
  const hidden = addedPaths.filter((path) => !visiblePaths.has(path)).length;
  return hidden
    ? `已收录 ${added} 套，其中 ${hidden} 套被当前检索隐藏`
    : `已收录 ${added} 套到陈列架`;
}

async function addFoldersToShelf() {
  if (!window.luminaAPI.openFolders) return;
  try {
    const result = await window.luminaAPI.openFolders();
    if (result?.canceled || !Array.isArray(result.folders) || !result.folders.length) return;
    let added = 0;
    const addedPaths = [];
    for (const folder of result.folders) {
      if (!folder?.path || isOnShelf(folder.path)) continue;
      if (upsertShelfEntry(folder.path, {
        label: folder.name || basename(folder.path),
        forceReenable: true,
      })) {
        added += 1;
        addedPaths.push(folder.path);
      }
    }
    if (added > 0) {
      renderShelf();
      syncShelfPin();
      refreshCovers({ force: true });
      showToast(describeShelfAddition(added, addedPaths), 'success');
    } else {
      showToast('所选文件夹已在陈列架中');
    }
  } catch {
    showToast('添加失败，请重试', 'error');
  }
}

function toggleCurrentFolderOnShelf() {
  if (!state.folder?.path) return;
  const folderPath = state.folder.path;
  if (isOnShelf(folderPath)) {
    dismissFromShelf(folderPath);
    showToast('已从陈列架下架');
    return;
  }
  upsertShelfEntry(folderPath, {
    label: state.folder.name || basename(folderPath),
    coverUrl: state.images[0]?.url || '',
    count: state.images.length,
    forceReenable: true,
  });
  syncShelfPin();
  showToast('已重新上架陈列', 'success');
}

function goHome() {
  const hadViewer = viewer.isOpen();
  flushProgress();
  if (hadViewer) viewer.close();
  folderLoadToken += 1;
  state.loading = false;
  setLoading(false);
  cancelGridBuild();
  resetThumbs();
  state.folder = null;
  state.images = [];
  state.visible = [];
  state.collections = [];
  state.viewed = false;
  state.index = 0;
  updateTitle();
  showWelcome({ fromGallery: true });
  clearTimeout(pendingGridCleanupTimer);
  pendingGridCleanupTimer = setTimeout(() => {
    pendingGridCleanupTimer = 0;
    if (!el.galleryView.hidden || state.folder || viewer.isOpen()) return;
    cardById.clear();
    el.galleryGrid.replaceChildren();
    if (el.collectionSelect) {
      el.collectionSelect.replaceChildren(new Option('全部平铺', '__all__'));
    }
  }, hadViewer ? 420 : 120);
}

function rememberRecent() {
  if (!state.folder) return;
  const entry = {
    path: state.folder.path,
    name: state.folder.name,
    count: state.images.length,
    cover: state.images[0]?.url || '',
    at: Date.now(),
  };
  state.recent = [entry, ...state.recent.filter((item) => item.path !== entry.path)].slice(0, 6);
  write(KEYS.recent, state.recent);
  if (el.galleryView.hidden) renderRecent();
}

function renderRecent() {
  const progress = progressStore;
  const nextSignature = state.recent.map((item) => {
    const saved = progress[item.path];
    return `${item.path}|${item.name || ''}|${getCoverSrc(item.cover)}|${item.count || 0}|${saved?.index ?? ''}|${saved?.total ?? ''}`;
  }).join('\n');
  if (nextSignature === lastRecentSignature && el.recentList.children.length === state.recent.length) {
    return;
  }
  lastRecentSignature = nextSignature;
  const fragment = document.createDocumentFragment();
  for (const item of state.recent) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'recent-item';
    button.title = item.path;
    const thumb = document.createElement('span');
    thumb.className = 'recent-thumb';
    thumb.setAttribute('aria-hidden', 'true');
    const thumbCover = getCoverSrc(item.cover);
    if (thumbCover) {
      thumb.style.backgroundImage = `url(${JSON.stringify(thumbCover)})`;
      thumb.style.backgroundSize = 'cover';
      thumb.style.backgroundPosition = 'center';
    } else {
      thumb.innerHTML = '<svg viewBox="0 0 20 20" fill="none"><path d="M2.75 5.4c0-.64.52-1.15 1.15-1.15h3.3l1.45 1.65h6.55c.63 0 1.15.51 1.15 1.15v7.55c0 .64-.52 1.15-1.15 1.15H3.9c-.63 0-1.15-.51-1.15-1.15V5.4Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>';
    }
    const info = document.createElement('span');
    info.className = 'recent-info';
    const strong = document.createElement('strong');
    strong.textContent = item.name || basename(item.path);
    const small = document.createElement('small');
    small.textContent = item.path;
    info.append(strong, small);
    const saved = progress[item.path];
    const meta = document.createElement('span');
    meta.className = 'recent-progress';
    meta.textContent = saved?.total
      ? `${Math.min(saved.index + 1, saved.total)} / ${saved.total}`
      : `${item.count || 0} 张`;
    button.append(thumb, info, meta);
    button.addEventListener('click', () => loadFolder(item.path, item.name));
    button.addEventListener('pointerenter', () => prewarmFolder(item.path, 4), { passive: true });
    fragment.append(button);
  }
  el.recentList.replaceChildren(fragment);
}

async function loadFolder(folderPath, name, options = {}) {
  if (!folderPath || state.loading) return;
  const fromWelcome = !el.welcomeView.hidden || !state.folder;
  const originRect = options?.originRect || null;
  const coverSrc = options?.coverSrc || '';
  const loadToken = ++folderLoadToken;
  state.loading = true;
  if (!fromWelcome) setLoading(true);
  try {
    let data = options?.skipCache ? null : getCachedScan(folderPath, state.recursive);
    if (!data) {
      data = await window.luminaAPI.scanFolder(folderPath, { recursive: state.recursive });
      if (loadToken !== folderLoadToken) return;
      if (data) setCachedScan(data.rootPath || folderPath, state.recursive, data);
    }
    if (loadToken !== folderLoadToken) return;
    if (!data) throw new Error('扫描失败');
    const rootPath = data.rootPath || folderPath;
    const sameFolder = state.folder?.path === rootPath;
    state.folder = { path: rootPath, name: data.rootName || name || basename(rootPath) };
    state.images = Array.isArray(data.images) ? data.images : [];
    state.collections = Array.isArray(data.collections) ? data.collections : [];
    if (state.images.length > 0) {
      upsertShelfEntry(rootPath, {
        label: state.folder.name,
        coverUrl: state.images[0]?.url || '',
        count: state.images.length,
        forceReenable: Boolean(options?.forceShelf),
      });
      syncShelfPin();
      const shelfEntry = state.shelf.find((item) => item.path === rootPath);
      if (shelfEntry && state.shelfQuery.trim() && !shelfItemMatchesQuery(shelfEntry, state.shelfQuery)) {
        showToast('已收录到陈列架，但当前检索会暂时隐藏它');
      }
    }
    if (!sameFolder) state.collection = '__all__';
    const favorites = readStore(KEYS.favorites);
    state.favorites = new Set(Array.isArray(favorites[state.folder.path]) ? favorites[state.folder.path] : []);
    state.index = 0;
    state.viewed = false;
    let initialIndex = -1;
    if (data.initialImagePath) {
      initialIndex = visibleImages().findIndex((image) => String(image.path) === String(data.initialImagePath));
      if (initialIndex >= 0) {
        state.index = initialIndex;
        state.viewed = true;
      }
    }
    if (initialIndex < 0) {
      const saved = progressStore[state.folder.path];
      if (saved?.id) {
        const found = visibleImages().findIndex((image) => String(image.id) === String(saved.id));
        if (found >= 0) {
          state.index = found;
          state.viewed = true;
        }
      }
    }
    showGallery();
    applyDensity();
    syncRecursive();
    syncShelfPin();
    renderCollections();
    // Defer heavy thumbnail decodes slightly so the entrance animation runs at full fps.
    if (fromWelcome && initialIndex < 0) {
      thumbsDeferredUntil = performance.now() + 260;
    }
    renderGrid();
    updateTitle();
    rememberRecent();
    if (fromWelcome && initialIndex < 0) {
      playCollectionEnter({
        galleryEl: el.galleryView,
        originRect,
        coverSrc: coverSrc || state.images[0]?.url || '',
        style: state.animStyle,
      });
    }
    if (initialIndex >= 0) {
      openViewer(initialIndex);
      scrollToCard(initialIndex);
    } else if (state.viewed) {
      scrollToCard(state.index);
    }
    if (data.warnings?.length) showToast(`已跳过 ${data.warnings.length} 个无法读取的项目`, 'error');
  } catch (error) {
    if (loadToken !== folderLoadToken) return;
    showToast(error?.message ? `打开失败：${error.message}` : '无法读取这个文件夹', 'error');
    if (!state.images.length) showWelcome();
  } finally {
    if (loadToken === folderLoadToken) {
      state.loading = false;
      setLoading(false);
    }
  }
}

async function chooseFolder() {
  if (state.loading) return;
  try {
    const result = await window.luminaAPI.openFolder();
    if (result?.canceled || !result?.path) return;
    await loadFolder(result.path, result.name, { forceShelf: true });
  } catch {
    showToast('打开文件夹失败', 'error');
  }
}

function revealInFolder(filePath) {
  Promise.resolve(window.luminaAPI.revealInFolder(filePath))
    .catch(() => showToast('无法在资源管理器中定位', 'error'));
}

function openGuide() {
  if (!el.guideModal.hidden) return;
  el.guideModal.dataset.returnFocus = '1';
  el.guideModal.hidden = false;
  el.guideClose.focus({ preventScroll: true });
}

function closeGuide() {
  if (el.guideModal.hidden) return;
  el.guideModal.hidden = true;
  if (el.guideModal.dataset.returnFocus) {
    delete el.guideModal.dataset.returnFocus;
    el.helpBtn.focus({ preventScroll: true });
  }
}

function toggleGuide() {
  if (el.guideModal.hidden) openGuide();
  else closeGuide();
}

function hasFiles(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files');
}

let dragDepth = 0;

function setDropOverlay(visible) {
  el.dropOverlay.hidden = !visible;
  el.dropOverlay.setAttribute('aria-hidden', String(!visible));
}

function handleDragEnter(event) {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth += 1;
  setDropOverlay(true);
}

function handleDragOver(event) {
  if (!hasFiles(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
}

function handleDragLeave(event) {
  if (!hasFiles(event)) return;
  if (!event.relatedTarget) {
    dragDepth = 0;
    setDropOverlay(false);
    return;
  }
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) setDropOverlay(false);
}

async function handleDrop(event) {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  setDropOverlay(false);
  const files = Array.from(event.dataTransfer?.files || []);
  if (!files.length) return;
  const entries = Array.from(event.dataTransfer?.items || []).map((item) => {
    try { return item.webkitGetAsEntry?.(); } catch { return null; }
  }).filter(Boolean);
  const folderEntries = entries.filter((entry) => entry.isDirectory);
  try {
    const paths = await window.luminaAPI.getPathsForFiles(files);
    if (!Array.isArray(paths) || !paths.length) throw new Error('empty');

    // 把每个目录条目映射到真实路径；多个同名文件夹时按拖入顺序对齐。
    const folderPaths = [];
    for (const entry of folderEntries) {
      const index = entries.indexOf(entry);
      const matched = (entries.length === paths.length ? paths[index] : '')
        || paths.find((path) => !folderPaths.includes(path) && basename(path) === entry.name);
      if (matched && !folderPaths.includes(matched)) folderPaths.push(matched);
    }

    if (folderPaths.length > 1) {
      let added = 0;
      const addedPaths = [];
      for (const folderPath of folderPaths) {
        if (upsertShelfEntry(folderPath, { forceReenable: true })) {
          added += 1;
          addedPaths.push(folderPath);
        }
      }
      syncShelfPin();
      renderShelf();
      refreshCovers({ force: true });
      showToast(
        added > 0 ? describeShelfAddition(added, addedPaths) : '所选文件夹已在陈列架中',
        added > 0 ? 'success' : 'info',
      );
      return;
    }

    const folder = folderEntries[0];
    const target = folderPaths[0] || paths[0];
    if (!target) throw new Error('empty');
    await loadFolder(target, folder?.name || basename(target), { forceShelf: true });
  } catch {
    showToast('无法读取拖入的文件夹', 'error');
  }
}

function handleKeyDown(event) {
  if (handleF11Key(event)) return;
  if (!el.guideModal.hidden) {
    if (event.key === 'Escape' || event.key === '?' || event.key === 'F1' || event.key.toLowerCase() === 'h') {
      event.preventDefault();
      closeGuide();
    }
    return;
  }
  if (viewer.isOpen()) {
    viewer.handleKeyDown(event);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'o') {
    event.preventDefault();
    chooseFolder();
    return;
  }
  const active = document.activeElement;
  const typing = active?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(active?.tagName);
  if (typing) return;
  if (!el.galleryView.hidden && state.folder) {
    const backToShelf = event.key === 'Backspace' || (event.altKey && event.key === 'ArrowLeft');
    if (backToShelf) {
      event.preventDefault();
      goHome();
      return;
    }
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === '?' || event.key === 'F1' || event.key.toLowerCase() === 'h') {
    event.preventDefault();
    openGuide();
  } else if (event.key === 'Escape' && state.favOnly) {
    event.preventDefault();
    setFavOnly(false);
  }
}

function setMaximized(maximized) {
  const isMax = Boolean(maximized);
  document.body.classList.toggle('is-maximized', isMax);
  const label = isMax ? '还原窗口' : '最大化窗口';
  for (const btn of [el.winMaximize, el.viewerWinMaximize]) {
    if (!btn) continue;
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
}

function toggleFullscreenWindow() {
  window.luminaAPI?.toggleFullscreenWindow?.();
}

function handleF11Key(event) {
  if (event.key !== 'F11') return false;
  // Fullscreen is global: shelf, grid, viewer and text inputs all honour it.
  event.preventDefault();
  if (!event.repeat) toggleFullscreenWindow();
  return true;
}

function setFullscreen(fullscreen) {
  const isFullscreen = Boolean(fullscreen);
  document.body.classList.toggle('is-fullscreen', isFullscreen);
  viewer.setFullscreenState?.(isFullscreen);
}

function toggleTheme() {
  const theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme;
  write(KEYS.theme, theme);
}

const events = new AbortController();
const on = (target, type, handler) => target.addEventListener(type, handler, { signal: events.signal });

on(el.homeBtn, 'click', goHome);
on(el.galleryBackShelfBtn, 'click', goHome);
on(el.openFolderBtn, 'click', chooseFolder);
on(el.welcomeOpen, 'click', chooseFolder);
on(el.shelfAddBtn, 'click', addFoldersToShelf);
on(el.shelfSearchInput, 'input', () => {
  state.shelfQuery = el.shelfSearchInput.value;
  if (state.shelfQuery.trim() && state.shelfSort === 'custom') {
    showShelfReorderHint('检索时暂停拖动排序，清空检索后可调整顺序');
  }
  renderShelf();
});
on(el.shelfSearchInput, 'keydown', (event) => {
  // Keep viewer shortcuts (F / arrows / G ...) from firing while typing, but
  // F11 remains a global window action.
  if (handleF11Key(event)) {
    event.stopPropagation();
    return;
  }
  event.stopPropagation();
  if (event.key === 'Escape' && (state.shelfQuery || el.shelfSearchInput.value)) {
    event.preventDefault();
    resetShelfSearch();
  }
});
on(el.shelfSearchClear, 'click', () => resetShelfSearch());
on(el.shelfFilterReset, 'click', () => resetShelfSearch());
on(el.shelfSortSelect, 'change', () => {
  const next = SHELF_SORTS.includes(el.shelfSortSelect.value) ? el.shelfSortSelect.value : 'custom';
  state.shelfSort = next;
  write(KEYS.shelfSort, next);
  if (next === 'custom') {
    shelfReorderHintShown = false;
  } else {
    showShelfReorderHint('当前排序下已停用拖动重排；切回「自定义排列」可手动调整');
  }
  renderShelf();
});
on(el.shelfGrid, 'dragover', handleShelfGridDragOver);
on(el.shelfGrid, 'dragleave', handleShelfGridDragLeave);
on(el.shelfGrid, 'drop', handleShelfGridDrop);
on(el.shelfPinBtn, 'click', toggleCurrentFolderOnShelf);
on(el.themeToggle, 'click', toggleTheme);
on(el.helpBtn, 'click', toggleGuide);
on(el.guideClose, 'click', closeGuide);
on(el.guideModal, 'click', (event) => { if (event.target.closest('[data-close-guide]')) closeGuide(); });
const handleMinimize = () => window.luminaAPI.minimizeWindow();
const handleMaximize = () => window.luminaAPI.toggleMaximizeWindow();
const handleClose = () => window.luminaAPI.closeWindow();

on(el.winMinimize, 'click', handleMinimize);
on(el.winMaximize, 'click', handleMaximize);
on(el.winClose, 'click', handleClose);
on(el.viewerWinMinimize, 'click', handleMinimize);
on(el.viewerWinMaximize, 'click', handleMaximize);
on(el.viewerWinClose, 'click', handleClose);
on(el.collectionSelect, 'change', () => {
  state.collection = el.collectionSelect.value;
  renderGrid();
  updateTitle();
  el.galleryScroll.scrollTop = 0;
});
on(el.sortSelect, 'change', () => {
  state.sort = el.sortSelect.value;
  renderGrid();
  el.galleryScroll.scrollTop = 0;
});
on(el.animStyleSelect, 'change', () => {
  state.animStyle = viewer.setAnimStyle(el.animStyleSelect.value);
  write(KEYS.animStyle, state.animStyle);
});
on(el.recursiveToggle, 'click', () => {
  state.recursive = !state.recursive;
  write(KEYS.recursive, state.recursive);
  scanCache.clear();
  syncRecursive();
  if (state.folder) loadFolder(state.folder.path, state.folder.name, { skipCache: true });
});
on(el.filterFavBtn, 'click', () => setFavOnly(!state.favOnly));
on(el.exportFavBtn, 'click', exportFavorites);
on(el.densityControl, 'click', (event) => {
  const button = event.target.closest('[data-density]');
  if (!button) return;
  state.density = button.dataset.density;
  write(KEYS.density, state.density);
  applyDensity();
});
on(document, 'keydown', handleKeyDown);
on(document, 'dragenter', handleDragEnter);
on(document, 'dragover', handleDragOver);
on(document, 'dragleave', handleDragLeave);
on(document, 'drop', handleDrop);
on(window, 'dragend', () => { dragDepth = 0; setDropOverlay(false); finishShelfDrag(); });
on(window, 'blur', () => { dragDepth = 0; setDropOverlay(false); finishShelfDrag(); });

const offMaximized = window.luminaAPI.onMaximizedChange?.(setMaximized);
Promise.resolve(window.luminaAPI.isWindowMaximized?.()).then((value) => setMaximized(Boolean(value))).catch(() => {});
const offFullscreen = window.luminaAPI.onFullscreenChange?.(setFullscreen);
Promise.resolve(window.luminaAPI.isWindowFullscreen?.()).then((value) => setFullscreen(Boolean(value))).catch(() => {});
window.addEventListener('beforeunload', () => {
  flushProgress();
  cancelGridBuild();
  clearTimeout(idlePrewarmTimer);
  events.abort();
  viewer.destroy();
  offMaximized?.();
  offFullscreen?.();
}, { once: true });

el.welcomeView.classList.add('is-initial');
applyDensity();
if (el.animStyleSelect) el.animStyleSelect.value = state.animStyle;
syncRecursive();
syncShelfPin();
updateTitle();
renderShelf();
renderRecent();
refreshCovers({ force: true });
