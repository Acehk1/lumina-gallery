import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

/**
 * main.js requires the real `electron` module and registers a privileged scheme
 * at load time. In this project's CI/sandbox the Electron GUI runtime cannot
 * start at all (Chromium mojo needs Windows named pipes, which are blocked), so
 * a window-less Electron subprocess is not available. Instead we load the real,
 * unmodified main.js under Node with a minimal Electron API stub. Only
 * `app.getPath('userData')` and `protocol.registerSchemesAsPrivileged()` are
 * touched by the code under test; every other dependency is Node's real fs,
 * crypto, URL, Headers, Response, and Readable.toWeb.
 */

const nodeRequire = createRequire(import.meta.url);
const SEP = '\u0000';

let main;
let tempRoot;
let userDataDir;
let galleryDir;
let outsideDir;
let scanRoot;
let concurrencyRoot;

function makeWebpBuffer() {
  const body = Buffer.from([0x56, 0x50, 0x38, 0x20, 0x10, 0x00, 0x00, 0x00]);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 'latin1');
  return Buffer.concat([header, body]);
}

function makePngBuffer(size = 64) {
  const buffer = Buffer.alloc(size, 0x5a);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  return buffer;
}

function request(url, { method = 'GET', headers = {} } = {}) {
  // protocol.handle receives a Request; the tested handler only reads these
  // three properties, so a lightweight shape keeps the unit test deterministic.
  return { method, url, headers: new Headers(headers) };
}

async function bodyOf(response) {
  return Buffer.from(await response.arrayBuffer());
}

before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-main-core-'));
  userDataDir = path.join(tempRoot, 'userData');
  galleryDir = path.join(tempRoot, 'gallery');
  outsideDir = path.join(tempRoot, 'outside');
  scanRoot = path.join(tempRoot, 'scan');
  concurrencyRoot = path.join(tempRoot, 'concurrency');
  for (const dir of [galleryDir, outsideDir, scanRoot, concurrencyRoot]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const electronStub = {
    app: {
      getPath(name) {
        if (name === 'userData') return userDataDir;
        return path.join(tempRoot, name);
      },
      getVersion: () => '45.6.2',
      on() {},
      whenReady: async () => {},
      quit() {},
    },
    protocol: {
      registerSchemesAsPrivileged() {},
      handle() {},
    },
    BrowserWindow: class BrowserWindow {
      static fromWebContents() { return null; }
      static getAllWindows() { return []; }
    },
    Menu: { setApplicationMenu() {} },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showErrorBox() {} },
    ipcMain: { on() {}, handle() {} },
    session: {
      defaultSession: {
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
      },
    },
    shell: { showItemInFolder() {} },
  };

  // Replace only the resolved `electron` module entry, then load the real
  // main.js from disk. No production file is modified for tests.
  process.env.LUMINA_TEST = '1';
  const electronId = nodeRequire.resolve('electron');
  const previous = nodeRequire.cache[electronId];
  nodeRequire.cache[electronId] = {
    id: electronId,
    filename: electronId,
    loaded: true,
    exports: electronStub,
  };
  try {
    main = nodeRequire('../main.js');
  } finally {
    if (previous) nodeRequire.cache[electronId] = previous;
    else delete nodeRequire.cache[electronId];
  }
});

after(() => {
  if (tempRoot) {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('computeThumbCacheKey', () => {
  it('由规范化路径、大小与 mtime 生成稳定 SHA-1', () => {
    const filePath = path.join(galleryDir, 'virtual.jpg');
    const stat = { size: 1234, mtimeMs: 1700000000123.9 };
    const expected = crypto
      .createHash('sha1')
      .update(`${path.resolve(filePath)}${SEP}1234${SEP}1700000000123`, 'utf8')
      .digest('hex');

    const key = main.computeThumbCacheKey(filePath, stat);
    assert.match(key, /^[0-9a-f]{40}$/);
    assert.equal(key, expected);
    assert.equal(main.computeThumbCacheKey(filePath, stat), key);
    assert.notEqual(main.computeThumbCacheKey(filePath, { ...stat, size: 1235 }), key);
    assert.notEqual(main.computeThumbCacheKey(filePath, { ...stat, mtimeMs: stat.mtimeMs + 1 }), key);
    assert.notEqual(main.computeThumbCacheKey(path.join(galleryDir, 'other.jpg'), stat), key);
  });
});

describe('isWebpBytes', () => {
  it('严格校验 RIFF/WEBP 头、长度与 2MB 上限', () => {
    const webp = makeWebpBuffer();
    assert.equal(main.isWebpBytes(webp), true);
    assert.equal(main.isWebpBytes(Buffer.from('RIFF0000WEBP')), true);
    assert.equal(main.isWebpBytes(Buffer.from('RIFF0000WEBX')), false);
    assert.equal(main.isWebpBytes(Buffer.from('RIFF')), false);
    assert.equal(main.isWebpBytes(Buffer.from('XXXX0000WEBP')), false);
    assert.equal(main.isWebpBytes(Buffer.alloc(2 * 1024 * 1024 + 1)), false);
    assert.equal(main.isWebpBytes(new Uint8Array(webp)), false);
    assert.equal(main.isWebpBytes(null), false);
  });
});

describe('parseRangeHeader', () => {
  it('支持闭区间、开区间、后缀区间并夹取末字节', () => {
    assert.equal(main.parseRangeHeader(null, 100), null);
    assert.equal(main.parseRangeHeader('', 100), null);
    assert.deepEqual(main.parseRangeHeader('bytes=0-9', 100), { start: 0, end: 9 });
    assert.deepEqual(main.parseRangeHeader('bytes=90-', 100), { start: 90, end: 99 });
    assert.deepEqual(main.parseRangeHeader('bytes=-10', 100), { start: 90, end: 99 });
    assert.deepEqual(main.parseRangeHeader('bytes=50-200', 100), { start: 50, end: 99 });
    assert.deepEqual(main.parseRangeHeader('bytes=-200', 100), { start: 0, end: 99 });
    assert.deepEqual(main.parseRangeHeader(' bytes=0-0 ', 100), { start: 0, end: 0 });
  });

  it('拒绝越界、倒序、非数字、多区间与零长度文件', () => {
    for (const invalid of [
      'bytes=100-101',
      'bytes=5-4',
      'bytes=-0',
      'bytes=abc',
      'bytes=',
      'items=0-1',
      'bytes=1-2,3-4',
      'bytes=0-',
    ]) {
      assert.deepEqual(main.parseRangeHeader(invalid, 0), { invalid: true }, invalid);
    }
    assert.deepEqual(main.parseRangeHeader('bytes=100-', 100), { invalid: true });
    assert.deepEqual(main.parseRangeHeader('bytes=-999999999999999999999', 100), { invalid: true });
  });
});

describe('HMAC URL signing', () => {
  it('生成 64 位十六进制签名并用 timingSafeEqual 校验', () => {
    const filePath = path.join(galleryDir, 'signed.png');
    const token = main.signPath(filePath);
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(main.signaturesMatch(token, token), true);
    assert.equal(main.signaturesMatch('0'.repeat(64), token), false);
    assert.equal(main.signaturesMatch(token.slice(0, -1), token), false);
    assert.equal(main.signaturesMatch('', token), false);
    assert.equal(main.signaturesMatch(null, token), false);
    assert.equal(main.signaturesMatch(token, 123), false);
  });

  it('buildImageUrl 生成可往返解析的 local URL', () => {
    const filePath = path.join(galleryDir, 'photo one.png');
    const built = main.buildImageUrl(filePath);
    assert.match(built, /^lumina:\/\/local\//);
    const parsed = new URL(built);
    assert.equal(parsed.protocol, 'lumina:');
    assert.equal(parsed.hostname, 'local');
    assert.equal(parsed.searchParams.get('path'), filePath);
    assert.equal(
      main.signaturesMatch(parsed.searchParams.get('token'), main.signPath(filePath)),
      true,
    );
  });
});

describe('saveThumbnail', () => {
  const webpBytes = makeWebpBuffer();

  it('拒绝非法 URL、非法 token、非 WebP、GIF 与不支持的格式', async () => {
    const pngPath = path.join(galleryDir, 'reject.png');
    const gifPath = path.join(galleryDir, 'reject.gif');
    const textPath = path.join(galleryDir, 'reject.txt');
    fs.writeFileSync(pngPath, makePngBuffer());
    fs.writeFileSync(gifPath, Buffer.from('GIF89a-gif-body'));
    fs.writeFileSync(textPath, 'not an image');

    await assert.rejects(main.saveThumbnail('not a url', webpBytes), /无效的缩略图地址/);
    await assert.rejects(main.saveThumbnail('https://example.com/a.png', webpBytes), /无效的缩略图地址/);

    const tampered = new URL(main.buildImageUrl(pngPath));
    tampered.searchParams.set('token', '0'.repeat(64));
    await assert.rejects(main.saveThumbnail(tampered.toString(), webpBytes), /签名校验失败/);

    await assert.rejects(
      main.saveThumbnail(main.buildImageUrl(pngPath), Buffer.from('not a webp')),
      /不是合法的 WebP/,
    );
    await assert.rejects(
      main.saveThumbnail(main.buildImageUrl(pngPath), Buffer.alloc(2 * 1024 * 1024 + 1)),
      /不是合法的 WebP/,
    );
    await assert.rejects(
      main.saveThumbnail(main.buildImageUrl(gifPath), webpBytes),
      /GIF 不支持静态缩略图缓存/,
    );
    await assert.rejects(
      main.saveThumbnail(main.buildImageUrl(textPath), webpBytes),
      /不是支持的图片格式/,
    );
    await assert.rejects(
      main.saveThumbnail(main.buildImageUrl(path.join(galleryDir, 'missing.png')), webpBytes),
      /原文件不存在或无法访问/,
    );
  });

  it('合法 WebP 原子写入 userData/thumb-cache 并返回 key', async () => {
    const pngPath = path.join(galleryDir, 'valid.png');
    fs.writeFileSync(pngPath, makePngBuffer());
    const result = await main.saveThumbnail(main.buildImageUrl(pngPath), webpBytes);
    assert.equal(result.ok, true);
    assert.match(result.key, /^[0-9a-f]{40}$/);

    const stat = await fs.promises.stat(pngPath);
    assert.equal(result.key, main.computeThumbCacheKey(pngPath, stat));
    assert.equal(main.getThumbCacheDir(), path.join(userDataDir, 'thumb-cache'));
    const cachePath = path.join(main.getThumbCacheDir(), `${result.key}.webp`);
    assert.deepEqual(await fs.promises.readFile(cachePath), webpBytes);
    const entries = await fs.promises.readdir(main.getThumbCacheDir());
    assert.equal(entries.some((name) => name.endsWith('.tmp')), false);
  });
});

describe('handleLuminaRequest', () => {
  const webpBytes = makeWebpBuffer();

  it('thumb=1 未命中回源原图并带重验证缓存头', async () => {
    const missPath = path.join(galleryDir, 'cache-miss.png');
    const missBytes = makePngBuffer(96);
    fs.writeFileSync(missPath, missBytes);
    const missStat = await fs.promises.stat(missPath);
    const missKey = main.computeThumbCacheKey(missPath, missStat);
    await fs.promises.rm(path.join(main.getThumbCacheDir(), `${missKey}.webp`), { force: true });

    const response = await main.handleLuminaRequest(
      request(`${main.buildImageUrl(missPath)}&thumb=1`),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('cache-control'), 'private, max-age=0, must-revalidate');
    assert.match(response.headers.get('etag'), /^"tm-[0-9a-f]+-[0-9a-f]+"$/);
    assert.deepEqual(await bodyOf(response), missBytes);
  });

  it('thumb=1 命中磁盘 WebP，并支持 ETag 304', async () => {
    const pngPath = path.join(galleryDir, 'cache-hit.png');
    fs.writeFileSync(pngPath, makePngBuffer());
    const saved = await main.saveThumbnail(main.buildImageUrl(pngPath), webpBytes);

    const response = await main.handleLuminaRequest(
      request(`${main.buildImageUrl(pngPath)}&thumb=1`),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/webp');
    assert.equal(response.headers.get('cache-control'), 'private, max-age=0, must-revalidate');
    assert.equal(response.headers.get('etag'), `"thumb-${saved.key}"`);
    assert.equal(response.headers.get('content-length'), String(webpBytes.length));
    assert.deepEqual(await bodyOf(response), webpBytes);

    const notModified = await main.handleLuminaRequest(
      request(`${main.buildImageUrl(pngPath)}&thumb=1`, {
        headers: { 'If-None-Match': `"thumb-${saved.key}"` },
      }),
    );
    assert.equal(notModified.status, 304);
    assert.equal((await bodyOf(notModified)).length, 0);
  });

  it('Range 返回 206/416、HEAD 无响应体，并校验鉴权/方法/主机', async () => {
    const pngPath = path.join(galleryDir, 'range.png');
    const pngBytes = makePngBuffer();
    fs.writeFileSync(pngPath, pngBytes);
    const originalUrl = main.buildImageUrl(pngPath);

    const range = await main.handleLuminaRequest(
      request(originalUrl, { headers: { Range: 'bytes=2-5' } }),
    );
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-range'), `bytes 2-5/${pngBytes.length}`);
    assert.equal(range.headers.get('content-length'), '4');
    assert.equal(range.headers.get('accept-ranges'), 'bytes');
    assert.deepEqual(await bodyOf(range), pngBytes.subarray(2, 6));

    const head = await main.handleLuminaRequest(
      request(originalUrl, { method: 'HEAD', headers: { Range: 'bytes=0-3' } }),
    );
    assert.equal(head.status, 206);
    assert.equal(head.headers.get('content-length'), '4');
    assert.equal((await bodyOf(head)).length, 0);

    const badRange = await main.handleLuminaRequest(
      request(originalUrl, { headers: { Range: 'bytes=999999-' } }),
    );
    assert.equal(badRange.status, 416);
    assert.equal(badRange.headers.get('content-range'), `bytes */${pngBytes.length}`);

    const forbidden = await main.handleLuminaRequest(
      request(originalUrl.replace(/token=[0-9a-f]+/, `token=${'0'.repeat(64)}`)),
    );
    assert.equal(forbidden.status, 403);

    const missing = await main.handleLuminaRequest(
      request(main.buildImageUrl(path.join(galleryDir, 'does-not-exist.png'))),
    );
    assert.equal(missing.status, 404);

    const badMethod = await main.handleLuminaRequest(request(originalUrl, { method: 'POST' }));
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.headers.get('allow'), 'GET, HEAD');

    const badHost = await main.handleLuminaRequest(
      request(originalUrl.replace('lumina://local/', 'lumina://other/')),
    );
    assert.equal(badHost.status, 404);
  });
});

describe('collectImagePaths', () => {
  it('递归扫描仅收集支持的图片，跳过符号链接目录', async () => {
    await fs.promises.mkdir(path.join(scanRoot, 'sub', 'deep'), { recursive: true });
    await fs.promises.mkdir(path.join(scanRoot, 'empty'), { recursive: true });
    await fs.promises.mkdir(path.join(outsideDir, 'nested'), { recursive: true });
    await fs.promises.writeFile(path.join(scanRoot, 'a.jpg'), 'a');
    await fs.promises.writeFile(path.join(scanRoot, 'B.PNG'), 'b');
    await fs.promises.writeFile(path.join(scanRoot, 'note.txt'), 'n');
    await fs.promises.writeFile(path.join(scanRoot, 'sub', '01.jpeg'), 'c');
    await fs.promises.writeFile(path.join(scanRoot, 'sub', 'deep', 'c.webp'), 'd');
    await fs.promises.writeFile(path.join(outsideDir, 'leak.jpg'), 'x');
    await fs.promises.writeFile(path.join(outsideDir, 'nested', 'leak2.png'), 'y');
    fs.symlinkSync(
      outsideDir,
      path.join(scanRoot, 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const recursive = await main.collectImagePaths(scanRoot, true);
    const names = recursive.imagePaths.map((filePath) => path.relative(scanRoot, filePath)).sort();
    assert.deepEqual(names, [
      path.join('sub', '01.jpeg'),
      path.join('sub', 'deep', 'c.webp'),
      'B.PNG',
      'a.jpg',
    ].sort());
    assert.equal(recursive.imagePaths.some((filePath) => filePath.includes('outside')), false);
    assert.equal(recursive.imagePaths.some((filePath) => filePath.includes('linked')), false);
    assert.deepEqual(recursive.warnings, []);

    const flat = await main.collectImagePaths(scanRoot, false);
    assert.deepEqual(
      flat.imagePaths.map((filePath) => path.basename(filePath)).sort(),
      ['B.PNG', 'a.jpg'],
    );
  });

  it('目录读取并发不超过 6，且确实并行读取', async () => {
    for (let index = 0; index < 12; index += 1) {
      const dir = path.join(concurrencyRoot, `d${index}`);
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, `img-${index}.jpg`), String(index));
    }

    const realReaddir = fs.promises.readdir;
    let active = 0;
    let peak = 0;
    fs.promises.readdir = async function wrappedReaddir(...args) {
      active += 1;
      peak = Math.max(peak, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 12));
        return await realReaddir.apply(this, args);
      } finally {
        active -= 1;
      }
    };
    try {
      const result = await main.collectImagePaths(concurrencyRoot, true);
      assert.equal(result.imagePaths.length, 12);
      assert.ok(peak <= 6, `readdir peak ${peak} exceeded concurrency 6`);
      assert.ok(peak >= 2, `readdir peak ${peak} did not exercise parallelism`);
    } finally {
      fs.promises.readdir = realReaddir;
    }
  });
});

describe('mapWithConcurrency', () => {
  it('保持结果顺序、遵守并发上限并传播错误', async () => {
    let active = 0;
    let peak = 0;
    const values = await main.mapWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async (value) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return value * 2;
    });
    assert.deepEqual(values, [2, 4, 6, 8, 10, 12, 14]);
    assert.ok(peak <= 3, `peak ${peak} exceeded limit 3`);
    assert.equal(peak >= 2, true);
    assert.deepEqual(await main.mapWithConcurrency([], 4, async (value) => value), []);
    await assert.rejects(
      main.mapWithConcurrency([1, 2], 2, async (value) => {
        if (value === 2) throw new Error('worker boom');
        return value;
      }),
      /worker boom/,
    );
  });
});
