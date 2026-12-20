'use strict';

/**
 * Lumina Gallery — Electron main process
 * --------------------------------------
 * Security notes:
 *  - The renderer never receives Node.js or the filesystem APIs.
 *  - Local images are exposed through the custom `lumina:` protocol.
 *  - Every image URL contains an HMAC token minted by this process, so the
 *    protocol cannot be used to read arbitrary files by changing `?path=`.
 *  - Only known image extensions and regular files are streamed.
 */

const {
  app,
  BrowserWindow,
  Menu,
  dialog,
  ipcMain,
  protocol,
  session,
  shell,
} = require('electron');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const APP_NAME = 'Lumina Gallery';
const SCHEME = 'lumina';
const SUPPORTED_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.avif',
  '.bmp',
]);
const MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};
const CACHE_CONTROL = 'private, max-age=31536000, immutable';
// Thumbnail responses must always revalidate: the persistent WebP cache is the
// source of truth, and a `thumb=1` URL can switch from "original streamed"
// (cache miss) to "WebP served" (cache hit) at any moment. `immutable` here
// would let Chromium keep showing the pre-cache full-size original forever.
const THUMB_CACHE_CONTROL = 'private, max-age=0, must-revalidate';
const THUMB_CACHE_DIR_NAME = 'thumb-cache';
const THUMB_CACHE_MAX_FILES = 1500;
const THUMB_CACHE_MAX_BYTES = 120 * 1024 * 1024;
const THUMB_CACHE_TARGET_RATIO = 0.9;
const THUMB_MAX_BYTES = 2 * 1024 * 1024;
const THUMB_CACHE_KEY_SEP = '\u0000';
const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

/** A per-session HMAC key used to sign local image URLs. */
const URL_SIGNING_KEY = crypto.randomBytes(32);

/** Paths discovered by gallery:scanFolder in this session. */
const knownImagePaths = new Set();

/** @type {BrowserWindow | null} */
let mainWindow = null;

let scanSequence = 0;
let ipcRegistered = false;

protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
    },
  },
]);

/* -------------------------------------------------------------------------- */
/* Small utilities                                                            */
/* -------------------------------------------------------------------------- */

function isSupportedImage(filePath) {
  return (
    typeof filePath === 'string' &&
    SUPPORTED_EXTENSIONS.has(path.extname(filePath).toLowerCase())
  );
}

function signPath(filePath) {
  return crypto
    .createHmac('sha256', URL_SIGNING_KEY)
    .update(filePath, 'utf8')
    .digest('hex');
}

function signaturesMatch(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string') {
    return false;
  }
  let receivedBuffer;
  let expectedBuffer;
  try {
    receivedBuffer = Buffer.from(received, 'hex');
    expectedBuffer = Buffer.from(expected, 'hex');
  } catch {
    return false;
  }
  return (
    receivedBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(receivedBuffer, expectedBuffer)
  );
}

function buildImageUrl(filePath) {
  const fileName = encodeURIComponent(path.basename(filePath));
  return (
    `${SCHEME}://local/${fileName}` +
    `?path=${encodeURIComponent(filePath)}` +
    `&token=${signPath(filePath)}`
  );
}

function toPosixPath(value) {
  return value.split(path.sep).join('/');
}

function serializeError(error) {
  const message =
    error && typeof error.message === 'string'
      ? error.message
      : '发生未知错误，请稍后重试。';
  return message;
}

function getTargetWindow(event) {
  if (event && event.sender) {
    const fromSender = BrowserWindow.fromWebContents(event.sender);
    if (fromSender && !fromSender.isDestroyed()) return fromSender;
  }
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
}

function sendMaximizedState(win) {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('window:maximized-changed', win.isMaximized());
  } catch {
    // The window may be closing; this is safe to ignore.
  }
}

function sendFullscreenState(win) {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('window:fullscreen-changed', win.isFullScreen());
  } catch {
    // The window may be closing; this is safe to ignore.
  }
}

function pathExists(filePath) {
  return fsp
    .access(filePath, fs.constants.F_OK)
    .then(() => true)
    .catch(() => false);
}

async function mapWithConcurrency(items, limit, mapper) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));

  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function formatTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/* -------------------------------------------------------------------------- */
/* Persistent thumbnail cache                                                 */
/* -------------------------------------------------------------------------- */

function getThumbCacheDir() {
  return path.join(app.getPath('userData'), THUMB_CACHE_DIR_NAME);
}

let thumbCacheDirReady = null;

function ensureThumbCacheDir() {
  if (!thumbCacheDirReady) {
    thumbCacheDirReady = fsp
      .mkdir(getThumbCacheDir(), { recursive: true })
      .then(() => true)
      .catch((error) => {
        // Allow a later attempt to recover from a transient failure.
        thumbCacheDirReady = null;
        throw error;
      });
  }
  return thumbCacheDirReady;
}

/**
 * Cache key is derived from the canonical path plus the source file identity.
 * Replacing or editing an image changes size/mtime, which changes the key, so
 * a stale WebP can never be served for a modified source.
 */
function computeThumbCacheKey(filePath, stat) {
  return crypto
    .createHash('sha1')
    .update(
      `${path.resolve(filePath)}${THUMB_CACHE_KEY_SEP}${stat.size}` +
        `${THUMB_CACHE_KEY_SEP}${Math.floor(stat.mtimeMs)}`,
      'utf8',
    )
    .digest('hex');
}

function getThumbCachePath(filePath, stat) {
  return path.join(getThumbCacheDir(), `${computeThumbCacheKey(filePath, stat)}.webp`);
}

function toByteBuffer(value) {
  // Reject oversized payloads before copying them into this process.
  if (Buffer.isBuffer(value)) {
    return value.length <= THUMB_MAX_BYTES ? value : null;
  }
  if (value instanceof ArrayBuffer) {
    return value.byteLength <= THUMB_MAX_BYTES ? Buffer.from(value) : null;
  }
  if (ArrayBuffer.isView(value)) {
    if (value.byteLength > THUMB_MAX_BYTES) return null;
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

/** A WebP file starts with "RIFF" and has "WEBP" at bytes 8..12. */
function isWebpBytes(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= 12 &&
    buffer.length <= THUMB_MAX_BYTES &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  );
}

async function writeFileAtomic(targetPath, buffer) {
  await ensureThumbCacheDir();
  const tempPath =
    `${targetPath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tempPath, buffer, { flag: 'wx' });
    await fsp.rename(tempPath, targetPath);
  } catch (error) {
    await fsp.unlink(tempPath).catch(() => {});
    throw error;
  }
}

/**
 * Strict validation for the renderer-provided `thumb:save` IPC. The renderer
 * can never choose an arbitrary destination: both the path and the HMAC token
 * are parsed out of the signed lumina:// URL and verified here.
 */
async function saveThumbnail(rawUrl, webpBytes) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 16384) {
    throw new Error('无效的缩略图地址。');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error('无效的缩略图地址。');
  }
  if (parsedUrl.protocol !== `${SCHEME}:` || parsedUrl.hostname !== 'local') {
    throw new Error('无效的缩略图地址。');
  }

  const rawPath = parsedUrl.searchParams.get('path');
  const receivedToken = parsedUrl.searchParams.get('token');
  if (!rawPath || !receivedToken) {
    throw new Error('缩略图地址缺少必要的校验信息。');
  }

  const filePath = path.resolve(rawPath);
  const extension = path.extname(filePath).toLowerCase();
  if (!isSupportedImage(filePath)) {
    throw new Error('该文件不是支持的图片格式。');
  }
  // Animated GIFs intentionally have no static disk thumbnail, so never let a
  // renderer freeze their first frame into the cache.
  if (extension === '.gif') {
    throw new Error('GIF 不支持静态缩略图缓存。');
  }
  if (!signaturesMatch(receivedToken, signPath(filePath))) {
    throw new Error('缩略图签名校验失败。');
  }

  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    throw new Error('原文件不存在或无法访问。');
  }
  if (!stat.isFile()) {
    throw new Error('原文件不存在或无法访问。');
  }

  const buffer = toByteBuffer(webpBytes);
  if (!isWebpBytes(buffer)) {
    throw new Error('缩略图数据不是合法的 WebP。');
  }

  const cachePath = getThumbCachePath(filePath, stat);
  await writeFileAtomic(cachePath, buffer);
  scheduleThumbCacheCleanup();
  return { ok: true, key: computeThumbCacheKey(filePath, stat) };
}

/* Cache capacity management ------------------------------------------------ */

let thumbCleanupTimer = null;
let thumbCleanupRunning = false;
let thumbCleanupPending = false;

function scheduleThumbCacheCleanup(delayMs = 6000) {
  if (thumbCleanupRunning) {
    thumbCleanupPending = true;
    return;
  }
  if (thumbCleanupTimer) return;
  thumbCleanupTimer = setTimeout(() => {
    thumbCleanupTimer = null;
    runThumbCacheCleanup().catch((error) => {
      console.warn('[lumina thumb cache] cleanup failed:', error);
    });
  }, Math.max(0, delayMs));
  if (typeof thumbCleanupTimer.unref === 'function') thumbCleanupTimer.unref();
}

/**
 * Never runs on the request path. Scans asynchronously, then evicts the least
 * recently accessed / oldest WebP files until both caps are satisfied. A small
 * hysteresis target avoids cleaning up again on the very next thumbnail.
 */
async function runThumbCacheCleanup(options = {}) {
  if (thumbCleanupRunning) return;
  thumbCleanupRunning = true;
  try {
    const maxFiles =
      Number.isFinite(options.maxFiles) && options.maxFiles >= 0
        ? Math.floor(options.maxFiles)
        : THUMB_CACHE_MAX_FILES;
    const maxBytes =
      Number.isFinite(options.maxBytes) && options.maxBytes >= 0
        ? Math.floor(options.maxBytes)
        : THUMB_CACHE_MAX_BYTES;
    const targetFiles = Math.max(
      0,
      Math.floor(maxFiles * THUMB_CACHE_TARGET_RATIO),
    );
    const targetBytes = Math.max(
      0,
      Math.floor(maxBytes * THUMB_CACHE_TARGET_RATIO),
    );

    const cacheDir = getThumbCacheDir();
    let entries;
    try {
      entries = await fsp.readdir(cacheDir, { withFileTypes: true });
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      throw error;
    }

    const files = [];
    let totalBytes = 0;
    const now = Date.now();

    await mapWithConcurrency(entries, 16, async (entry) => {
      if (!entry.isFile()) return;
      const fullPath = path.join(cacheDir, entry.name);
      if (entry.name.endsWith('.tmp')) {
        // Clean up temp files left behind by a crashed/interrupted save.
        try {
          const tempStat = await fsp.stat(fullPath);
          if (now - tempStat.mtimeMs > 10 * 60 * 1000) {
            await fsp.unlink(fullPath);
          }
        } catch {
          // Another process may have removed it already.
        }
        return;
      }
      if (!entry.name.endsWith('.webp')) return;
      try {
        const fileStat = await fsp.stat(fullPath);
        if (!fileStat.isFile()) return;
        files.push({
          path: fullPath,
          size: fileStat.size,
          usedAt:
            Number.isFinite(fileStat.atimeMs) && fileStat.atimeMs > 0
              ? fileStat.atimeMs
              : fileStat.mtimeMs,
        });
        totalBytes += fileStat.size;
      } catch {
        // Concurrent eviction is harmless.
      }
    });

    if (files.length <= maxFiles && totalBytes <= maxBytes) return;

    // Oldest / least-recently-accessed first.
    files.sort((a, b) => a.usedAt - b.usedAt || a.path.localeCompare(b.path));
    let count = files.length;
    for (const file of files) {
      if (count <= targetFiles && totalBytes <= targetBytes) break;
      try {
        await fsp.unlink(file.path);
        count -= 1;
        totalBytes -= file.size;
      } catch {
        // Keep going; a locked file must not abort the whole sweep.
      }
    }
  } finally {
    thumbCleanupRunning = false;
    if (thumbCleanupPending) {
      thumbCleanupPending = false;
      scheduleThumbCacheCleanup(8000);
    }
  }
}

/**
 * Best-effort LRU signal. Windows often disables last-access timestamps, so a
 * cache hit explicitly refreshes atime (throttled to avoid metadata churn).
 */
const thumbTouchTimes = new Map();

function touchThumbCacheEntry(cachePath, mtime) {
  const now = Date.now();
  const previous = thumbTouchTimes.get(cachePath) || 0;
  if (now - previous < 5 * 60 * 1000) return;
  if (thumbTouchTimes.size > 4000) thumbTouchTimes.clear();
  thumbTouchTimes.set(cachePath, now);
  fsp
    .utimes(cachePath, new Date(now), mtime instanceof Date ? mtime : new Date(now))
    .catch(() => {});
}

/* -------------------------------------------------------------------------- */
/* lumina:// protocol                                                         */
/* -------------------------------------------------------------------------- */

function parseRangeHeader(rangeHeader, fileSize) {
  if (!rangeHeader) return null;

  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || (!match[1] && !match[2])) return { invalid: true };

  const rawStart = match[1];
  const rawEnd = match[2];
  let start;
  let end;

  if (!rawStart) {
    // Suffix range: bytes=-500
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { invalid: true };
    }
    start = Math.max(0, fileSize - suffixLength);
    end = fileSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : fileSize - 1;
  }

  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= fileSize ||
    end < start
  ) {
    return { invalid: true };
  }

  end = Math.min(end, fileSize - 1);
  return { start, end };
}

async function serveCachedThumbnail(request, cachePath, cacheStat, cacheKey) {
  const etag = `"thumb-${cacheKey}"`;
  const lastModified = cacheStat.mtime.toUTCString();
  const ifNoneMatch = request.headers.get('if-none-match');

  if (ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        'Cache-Control': THUMB_CACHE_CONTROL,
        'Access-Control-Allow-Origin': '*',
        ETag: etag,
        'Last-Modified': lastModified,
      },
    });
  }

  const headers = {
    'Content-Type': 'image/webp',
    'Cache-Control': THUMB_CACHE_CONTROL,
    'Access-Control-Allow-Origin': '*',
    'Content-Length': String(cacheStat.size),
    ETag: etag,
    'Last-Modified': lastModified,
    'X-Content-Type-Options': 'nosniff',
  };

  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }

  const stream = fs.createReadStream(cachePath);
  stream.on('error', () => stream.destroy());

  return new Response(Readable.toWeb(stream), {
    status: 200,
    headers,
  });
}

async function handleLuminaRequest(request) {
  try {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { Allow: 'GET, HEAD' },
      });
    }

    const requestUrl = new URL(request.url);
    if (requestUrl.hostname !== 'local') {
      return new Response('Not Found', { status: 404 });
    }

    const rawPath = requestUrl.searchParams.get('path');
    const receivedToken = requestUrl.searchParams.get('token');

    if (!rawPath || !receivedToken) {
      return new Response('Forbidden', { status: 403 });
    }

    const filePath = path.resolve(rawPath);
    if (!isSupportedImage(filePath)) {
      return new Response('Forbidden', { status: 403 });
    }

    const expectedToken = signPath(filePath);
    if (!signaturesMatch(receivedToken, expectedToken)) {
      return new Response('Forbidden', { status: 403 });
    }

    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      return new Response('Not Found', { status: 404 });
    }

    if (!stat.isFile()) {
      return new Response('Not Found', { status: 404 });
    }

    const extension = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[extension] || 'application/octet-stream';
    // Animated GIFs are always streamed as-is so their animation is preserved.
    const isThumbRequest =
      requestUrl.searchParams.get('thumb') === '1' && extension !== '.gif';

    if (isThumbRequest) {
      const cacheKey = computeThumbCacheKey(filePath, stat);
      const cachePath = path.join(getThumbCacheDir(), `${cacheKey}.webp`);
      let cacheStat = null;
      try {
        cacheStat = await fsp.stat(cachePath);
      } catch {
        cacheStat = null;
      }
      if (cacheStat && cacheStat.isFile() && cacheStat.size > 0) {
        touchThumbCacheEntry(cachePath, cacheStat.mtime);
        return serveCachedThumbnail(request, cachePath, cacheStat, cacheKey);
      }
      // Cache miss: stream the original immediately. The renderer compresses
      // it and persists the WebP via `thumb:save`; we never block this request
      // waiting for an encoder in the main process.
    }

    // `thumb=1` uses a distinct, revalidating ETag/cache policy so a miss that
    // streamed the original can later resolve to the on-disk WebP instead of
    // being pinned by Chromium's immutable HTTP cache.
    const etag = isThumbRequest
      ? `"tm-${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`
      : `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const cacheControl = isThumbRequest ? THUMB_CACHE_CONTROL : CACHE_CONTROL;
    const lastModified = stat.mtime.toUTCString();
    const baseHeaders = {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      ETag: etag,
      'Last-Modified': lastModified,
      'X-Content-Type-Options': 'nosniff',
    };

    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch && ifNoneMatch === etag) {
      return new Response(null, {
        status: 304,
        headers: {
          'Cache-Control': cacheControl,
          'Access-Control-Allow-Origin': '*',
          ETag: etag,
          'Last-Modified': lastModified,
        },
      });
    }

    const rangeHeader = request.headers.get('range');
    const range = parseRangeHeader(rangeHeader, stat.size);

    if (range && range.invalid) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: {
          'Content-Range': `bytes */${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        },
      });
    }

    if (range) {
      const contentLength = range.end - range.start + 1;
      const headers = {
        ...baseHeaders,
        'Content-Length': String(contentLength),
        'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
      };

      if (request.method === 'HEAD') {
        return new Response(null, { status: 206, headers });
      }

      const stream = fs.createReadStream(filePath, {
        start: range.start,
        end: range.end,
      });
      stream.on('error', () => stream.destroy());

      return new Response(Readable.toWeb(stream), {
        status: 206,
        headers,
      });
    }

    const headers = {
      ...baseHeaders,
      'Content-Length': String(stat.size),
    };

    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }

    const stream = fs.createReadStream(filePath);
    stream.on('error', () => stream.destroy());

    return new Response(Readable.toWeb(stream), {
      status: 200,
      headers,
    });
  } catch (error) {
    console.error('[lumina protocol]', error);
    return new Response('Internal Server Error', { status: 500 });
  }
}

/* -------------------------------------------------------------------------- */
/* Folder scanning                                                            */
/* -------------------------------------------------------------------------- */

function normalizeScanOptions(options) {
  if (typeof options === 'boolean') return { recursive: options };
  if (!options || typeof options !== 'object') return { recursive: true };
  return { recursive: options.recursive !== false };
}

async function collectImagePaths(rootPath, recursive) {
  const directories = [rootPath];
  const imagePaths = [];
  const warnings = [];
  const concurrency = 6;
  let cursor = 0;
  let active = 0;

  await new Promise((resolve) => {
    const launch = () => {
      while (active < concurrency && cursor < directories.length) {
        const directory = directories[cursor];
        cursor += 1;
        active += 1;

        fsp.readdir(directory, { withFileTypes: true })
          .then((entries) => {
            for (const entry of entries) {
              if (entry.isSymbolicLink()) {
                // Skipping symlinks prevents a symlinked directory from
                // escaping the selected gallery root or creating loops.
                continue;
              }
              const absolutePath = path.join(directory, entry.name);
              if (entry.isDirectory()) {
                if (recursive) directories.push(absolutePath);
                continue;
              }
              if (entry.isFile() && isSupportedImage(absolutePath)) {
                imagePaths.push(absolutePath);
              }
            }
          })
          .catch((error) => {
            warnings.push(
              `无法读取目录：${directory}（${error.code || '读取失败'}）`,
            );
          })
          .finally(() => {
            active -= 1;
            launch();
          });
      }

      if (active === 0 && cursor >= directories.length) resolve();
    };

    launch();
  });

  return { imagePaths, warnings };
}

function buildCollections(images, rootPath) {
  const counts = new Map();
  for (const image of images) {
    counts.set(image.relativeDir, (counts.get(image.relativeDir) || 0) + 1);
  }

  const folders = [...counts.entries()]
    .filter(([relativeDir]) => relativeDir !== '')
    .sort(([a], [b]) => NATURAL_COLLATOR.compare(a, b))
    .map(([relativeDir, count]) => ({
      id: `dir:${relativeDir}`,
      name: relativeDir.split('/').pop() || relativeDir,
      relativeDir,
      count,
    }));

  const rootName = path.basename(rootPath) || rootPath;
  const rootCount = counts.get('') || 0;

  const collections = [
    {
      id: '__all__',
      name: '全部平铺',
      relativeDir: '',
      count: images.length,
      isAll: true,
    },
  ];

  if (rootCount > 0) {
    collections.push({
      id: '__root__',
      name: rootName,
      relativeDir: '',
      count: rootCount,
      isRoot: true,
    });
  }

  collections.push(...folders);
  return collections;
}

async function scanFolder(folderPath, options) {
  if (typeof folderPath !== 'string' || folderPath.trim() === '') {
    throw new Error('未提供有效的文件夹路径。');
  }

  const requestedPath = path.resolve(folderPath);
  let rootPath;
  try {
    rootPath = await fsp.realpath(requestedPath);
  } catch {
    throw new Error('文件夹不存在或无法访问，请重新选择。');
  }

  let rootStat;
  try {
    rootStat = await fsp.stat(rootPath);
  } catch {
    throw new Error('无法读取该文件夹，请检查访问权限。');
  }

  // Dropping a single image should open the gallery of its parent folder and
  // focus that image instead of being rejected as "not a folder".
  let initialImagePath = null;
  if (rootStat.isFile()) {
    if (!isSupportedImage(rootPath)) {
      throw new Error('所选文件不是支持的图片格式。');
    }
    initialImagePath = rootPath;
    rootPath = path.dirname(rootPath);
  } else if (!rootStat.isDirectory()) {
    throw new Error('所选路径不是文件夹，请拖入一个文件夹。');
  }

  const { recursive } = normalizeScanOptions(options);
  const scanId = ++scanSequence;
  const { imagePaths, warnings } = await collectImagePaths(rootPath, recursive);

  let vanishedCount = 0;
  const statResults = await mapWithConcurrency(
    imagePaths,
    24,
    async (absolutePath) => {
      try {
        const stat = await fsp.stat(absolutePath);
        if (!stat.isFile()) return null;
        return { absolutePath, stat };
      } catch {
        vanishedCount += 1;
        return null;
      }
    },
  );

  const records = [];
  for (const result of statResults) {
    if (!result) continue;
    const { absolutePath, stat } = result;
    const relativePath = path.relative(rootPath, absolutePath);
    const relativeDirRaw = path.dirname(relativePath);
    const relativeDir =
      relativeDirRaw === '.' ? '' : toPosixPath(relativeDirRaw);
    const name = path.basename(absolutePath);
    const ext = path.extname(absolutePath).slice(1).toLowerCase();
    const folderName = relativeDir
      ? relativeDir.split('/').pop()
      : path.basename(rootPath);

    records.push({
      id: crypto
        .createHash('sha1')
        .update(absolutePath, 'utf8')
        .digest('hex'),
      name,
      path: absolutePath,
      url: buildImageUrl(absolutePath),
      folderName,
      relativeDir,
      relativePath: toPosixPath(relativePath),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ext,
    });
  }

  // Natural filename ordering is the canonical order. Directory and full path
  // are only tie-breakers, so names such as 1.jpg, 2.jpg, 10.jpg stay ordered.
  records.sort((a, b) => {
    return (
      NATURAL_COLLATOR.compare(a.name, b.name) ||
      NATURAL_COLLATOR.compare(a.relativeDir, b.relativeDir) ||
      NATURAL_COLLATOR.compare(a.path, b.path)
    );
  });

  const images = records;
  for (const image of images) knownImagePaths.add(image.path);

  return {
    rootPath,
    rootName: path.basename(rootPath) || rootPath,
    initialImagePath,
    recursive,
    images,
    collections: buildCollections(images, rootPath),
    total: images.length,
    warnings,
    skipped: vanishedCount,
    scannedAt: Date.now(),
    scanId,
  };
}

/** Lightweight folder cover + count lookup for the showcase shelf & recents. */
async function inspectSingleFolder(folderPath, recursive) {
  if (typeof folderPath !== 'string' || folderPath.trim() === '') {
    return null;
  }
  const requestedPath = path.resolve(folderPath);
  let rootPath;
  try {
    rootPath = await fsp.realpath(requestedPath);
    const stat = await fsp.stat(rootPath);
    if (!stat.isDirectory()) return { path: folderPath, exists: false, count: 0, coverUrl: '' };
  } catch {
    return {
      path: folderPath,
      name: path.basename(requestedPath) || folderPath,
      exists: false,
      count: 0,
      coverUrl: '',
    };
  }

  const { imagePaths } = await collectImagePaths(rootPath, recursive);
  let coverUrl = '';
  if (imagePaths.length > 0) {
    // Find the first image in O(N) instead of sorting the full directory list.
    let firstPath = imagePaths[0];
    let firstName = path.basename(firstPath);
    let firstRel = path.relative(rootPath, firstPath);
    for (let i = 1; i < imagePaths.length; i += 1) {
      const candidate = imagePaths[i];
      const name = path.basename(candidate);
      const nameCmp = NATURAL_COLLATOR.compare(name, firstName);
      if (nameCmp < 0) {
        firstPath = candidate;
        firstName = name;
        firstRel = path.relative(rootPath, candidate);
      } else if (nameCmp === 0) {
        const rel = path.relative(rootPath, candidate);
        if (NATURAL_COLLATOR.compare(rel, firstRel) < 0) {
          firstPath = candidate;
          firstName = name;
          firstRel = rel;
        }
      }
    }
    coverUrl = buildImageUrl(firstPath);
  }

  return {
    path: folderPath,
    realPath: rootPath,
    name: path.basename(rootPath) || rootPath,
    exists: true,
    count: imagePaths.length,
    coverUrl,
  };
}

async function inspectFolders(folderPaths, options) {
  if (!Array.isArray(folderPaths) || folderPaths.length === 0) return [];
  const { recursive } = normalizeScanOptions(options);
  const uniquePaths = [
    ...new Set(folderPaths.filter((p) => typeof p === 'string' && p.trim() !== '')),
  ].slice(0, 60);
  const results = await mapWithConcurrency(uniquePaths, 6, (p) =>
    inspectSingleFolder(p, recursive),
  );
  return results.filter(Boolean);
}

/* -------------------------------------------------------------------------- */
/* Favorites export                                                           */
/* -------------------------------------------------------------------------- */

async function getDirectoryFromDialog(event, title) {
  const win = getTargetWindow(event);
  const options = {
    title: title || '选择导出位置',
    buttonLabel: '选择此文件夹',
    properties: ['openDirectory', 'createDirectory'],
  };
  const result = win
    ? await dialog.showOpenDialog(win, options)
    : await dialog.showOpenDialog(options);
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
}

async function createUniqueExportFolder(rootDirectory) {
  const baseName = `Lumina_精选_${formatTimestamp()}`;
  for (let suffix = 0; suffix < 1000; suffix += 1) {
    const name = suffix === 0 ? baseName : `${baseName}_${suffix}`;
    const candidate = path.join(rootDirectory, name);
    try {
      await fsp.mkdir(candidate, { recursive: false });
      return candidate;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('无法创建导出文件夹，名称冲突过多。');
}

async function exportFavorites(event, filePaths, targetRoot) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    throw new Error('没有可导出的精选图片。');
  }

  const uniquePaths = [
    ...new Set(
      filePaths.filter((value) => typeof value === 'string' && value.length),
    ),
  ];
  if (uniquePaths.length === 0) {
    throw new Error('没有可导出的精选图片。');
  }

  // Only files discovered by a gallery scan can be exported. This prevents the
  // IPC surface from becoming an arbitrary file-copy primitive.
  const sources = [];
  for (const rawPath of uniquePaths) {
    const absolutePath = path.resolve(rawPath);
    if (!knownImagePaths.has(absolutePath) || !isSupportedImage(absolutePath)) {
      throw new Error('导出列表包含未通过画廊扫描的文件。');
    }
    let stat;
    try {
      stat = await fsp.stat(absolutePath);
    } catch {
      throw new Error(`源文件不存在：${path.basename(absolutePath)}`);
    }
    if (!stat.isFile()) {
      throw new Error(`源文件不可用：${path.basename(absolutePath)}`);
    }
    sources.push(absolutePath);
  }

  let exportRoot;
  if (typeof targetRoot === 'string' && targetRoot.trim() !== '') {
    try {
      exportRoot = await fsp.realpath(path.resolve(targetRoot));
      const stat = await fsp.stat(exportRoot);
      if (!stat.isDirectory()) throw new Error('not a directory');
    } catch {
      throw new Error('导出目标不是可写的文件夹。');
    }
  } else {
    exportRoot = await getDirectoryFromDialog(event, '选择精选图片的导出位置');
  }

  if (!exportRoot) {
    return {
      canceled: true,
      ok: false,
      count: 0,
      folder: null,
      copied: [],
      failed: [],
    };
  }

  const destinationFolder = await createUniqueExportFolder(exportRoot);
  const copied = [];
  const failed = [];

  for (const sourcePath of sources) {
    const originalName = path.basename(sourcePath);
    const ext = path.extname(originalName);
    const stem = originalName.slice(0, originalName.length - ext.length) || 'image';

    for (let suffix = 0; suffix < 1000; suffix += 1) {
      const fileName =
        suffix === 0 ? originalName : `${stem}_${suffix}${ext}`;
      const destinationPath = path.join(destinationFolder, fileName);
      try {
        await fsp.copyFile(
          sourcePath,
          destinationPath,
          fs.constants.COPYFILE_EXCL,
        );
        copied.push(destinationPath);
        break;
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        failed.push({
          source: sourcePath,
          message: serializeError(error),
        });
        break;
      }
    }
  }

  return {
    canceled: false,
    ok: copied.length > 0,
    count: copied.length,
    folder: destinationFolder,
    copied,
    failed,
  };
}

/* -------------------------------------------------------------------------- */
/* IPC                                                                        */
/* -------------------------------------------------------------------------- */

function registerIpcHandlers() {
  if (ipcRegistered) return;
  ipcRegistered = true;

  /* Window controls ------------------------------------------------------- */

  const handleMinimize = (event) => {
    getTargetWindow(event)?.minimize();
  };
  const handleMaximize = (event) => {
    const win = getTargetWindow(event);
    if (!win) return false;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    return win.isMaximized();
  };
  const handleClose = (event) => {
    const win = getTargetWindow(event);
    if (!win || win.isDestroyed()) return;
    // Hide immediately and destroy on next tick so closing never waits on renderer unload.
    win.hide();
    setImmediate(() => {
      if (!win.isDestroyed()) win.destroy();
    });
  };
  const handleToggleFullscreen = (event) => {
    const win = getTargetWindow(event);
    if (!win || win.isDestroyed()) return false;
    win.setFullScreen(!win.isFullScreen());
    return win.isFullScreen();
  };

  ipcMain.on('window:minimize', handleMinimize);
  ipcMain.on('window:maximize', handleMaximize);
  ipcMain.on('window:close', handleClose);
  ipcMain.on('window:toggleFullscreen', handleToggleFullscreen);

  ipcMain.handle('window:minimize', handleMinimize);
  ipcMain.handle('window:maximize', handleMaximize);
  ipcMain.handle('window:close', handleClose);
  ipcMain.handle('window:toggleFullscreen', handleToggleFullscreen);

  ipcMain.handle('window:isMaximized', (event) => {
    const win = getTargetWindow(event);
    return win ? win.isMaximized() : false;
  });

  ipcMain.handle('window:isFullscreen', (event) => {
    const win = getTargetWindow(event);
    return win ? win.isFullScreen() : false;
  });

  /* Folder dialog --------------------------------------------------------- */

  ipcMain.handle('dialog:openFolder', async (event) => {
    const win = getTargetWindow(event);
    const options = {
      title: '打开写真文件夹',
      buttonLabel: '打开文件夹',
      properties: ['openDirectory'],
    };
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);

    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, path: null, name: null };
    }

    const selectedPath = result.filePaths[0];
    return {
      canceled: false,
      path: selectedPath,
      name: path.basename(selectedPath) || selectedPath,
    };
  });

  ipcMain.handle('dialog:openFolders', async (event) => {
    const win = getTargetWindow(event);
    const options = {
      title: '选择要收入陈列架的文件夹（可多选）',
      buttonLabel: '收入陈列架',
      properties: ['openDirectory', 'multiSelections'],
    };
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);

    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, folders: [] };
    }

    return {
      canceled: false,
      folders: result.filePaths.map((p) => ({
        path: p,
        name: path.basename(p) || p,
      })),
    };
  });

  /* Gallery ---------------------------------------------------------------- */

  ipcMain.handle('gallery:scanFolder', async (_event, folderPath, options) => {
    try {
      return await scanFolder(folderPath, options);
    } catch (error) {
      throw new Error(serializeError(error));
    }
  });

  ipcMain.handle('gallery:inspectFolders', async (_event, folderPaths, options) => {
    try {
      return await inspectFolders(folderPaths, options);
    } catch (error) {
      throw new Error(serializeError(error));
    }
  });

  /* Thumbnail cache ------------------------------------------------------- */

  ipcMain.handle('thumb:save', async (_event, rawUrl, webpBytes) => {
    try {
      return await saveThumbnail(rawUrl, webpBytes);
    } catch (error) {
      throw new Error(serializeError(error));
    }
  });

  ipcMain.handle('gallery:revealInFolder', async (_event, filePath) => {
    if (typeof filePath !== 'string') {
      throw new Error('未提供有效的文件路径。');
    }
    const absolutePath = path.resolve(filePath);
    if (!knownImagePaths.has(absolutePath) || !isSupportedImage(absolutePath)) {
      throw new Error('该文件不属于当前已扫描的画廊。');
    }
    try {
      const stat = await fsp.stat(absolutePath);
      if (!stat.isFile()) throw new Error('not a file');
    } catch {
      throw new Error('原文件不存在或无法访问。');
    }
    shell.showItemInFolder(absolutePath);
    return true;
  });

  ipcMain.handle(
    'gallery:exportFavorites',
    async (event, filePaths, targetRoot) => {
      try {
        return await exportFavorites(event, filePaths, targetRoot);
      } catch (error) {
        throw new Error(serializeError(error));
      }
    },
  );
}

/* -------------------------------------------------------------------------- */
/* Browser window & application lifecycle                                    */
/* -------------------------------------------------------------------------- */

function createMainWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    show: false,
    frame: false,
    backgroundColor: '#0b0c0e',
    title: APP_NAME,
    autoHideMenuBar: true,
    center: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webSecurity: true,
    },
  });

  mainWindow = win;

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show();
  });

  // Fallback in case ready-to-show is delayed on some GPU/driver setups.
  const showFallbackTimer = setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  }, 1500);
  win.once('closed', () => clearTimeout(showFallbackTimer));

  win.on('maximize', () => sendMaximizedState(win));
  win.on('unmaximize', () => sendMaximizedState(win));
  win.on('enter-full-screen', () => {
    sendMaximizedState(win);
    sendFullscreenState(win);
  });
  win.on('leave-full-screen', () => {
    sendMaximizedState(win);
    sendFullscreenState(win);
  });
  win.webContents.on('did-finish-load', () => {
    sendMaximizedState(win);
    sendFullscreenState(win);
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  return win;
}

function installSecurityHandlers() {
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (navigationEvent) => {
      navigationEvent.preventDefault();
    });
    contents.on('will-attach-webview', (attachEvent) => {
      attachEvent.preventDefault();
    });
  });
}

function installPermissionHandlers() {
  try {
    session.defaultSession.setPermissionRequestHandler(
      (_webContents, _permission, callback) => callback(false),
    );
    session.defaultSession.setPermissionCheckHandler(() => false);
  } catch (error) {
    console.warn('[lumina] Could not install permission handlers:', error);
  }
}

function bootstrapApplication() {
  const gotSingleInstanceLock = app.requestSingleInstanceLock();

  if (!gotSingleInstanceLock) {
    app.quit();
    return;
  }

  app.on('second-instance', () => {
    if (!mainWindow) {
      createMainWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app
    .whenReady()
    .then(() => {
      if (process.platform === 'win32') {
        app.setAppUserModelId('com.lumina.gallery');
      }

      Menu.setApplicationMenu(null);
      protocol.handle(SCHEME, handleLuminaRequest);
      installSecurityHandlers();
      installPermissionHandlers();

      // Warm the persistent thumbnail cache directory and run a background
      // sweep without delaying startup or any image request.
      ensureThumbCacheDir()
        .then(() => scheduleThumbCacheCleanup(10000))
        .catch((error) => {
          console.warn('[lumina thumb cache] init failed:', error);
        });

      registerIpcHandlers();
      createMainWindow();

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
      });
    })
    .catch((error) => {
      console.error('[lumina] Failed to start:', error);
      try {
        dialog.showErrorBox('Lumina Gallery 启动失败', serializeError(error));
      } catch {
        // Ignore if dialog cannot be shown before ready.
      }
      app.quit();
    });

  process.on('uncaughtException', (error) => {
    console.error('[lumina] Uncaught exception:', error);
    try {
      if (app.isReady()) {
        dialog.showErrorBox('Lumina Gallery 异常', serializeError(error));
      }
    } catch {
      // Ignore dialog errors during shutdown.
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

if (
  process.env.LUMINA_TEST !== '1' &&
  (require.main === module || Boolean(process.versions.electron))
) {
  bootstrapApplication();
}

module.exports = {
  SCHEME,
  handleLuminaRequest,
  saveThumbnail,
  buildImageUrl,
  computeThumbCacheKey,
  getThumbCacheDir,
  ensureThumbCacheDir,
  runThumbCacheCleanup,
  // Exported for the phase-four core tests; keeping these on the module surface
  // does not widen the renderer attack surface (preload exposes no reference).
  isSupportedImage,
  isWebpBytes,
  parseRangeHeader,
  signaturesMatch,
  signPath,
  collectImagePaths,
  mapWithConcurrency,
};
