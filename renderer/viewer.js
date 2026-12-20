import { createZoomPanController } from './zoom-pan.js';
import { ANIM_STYLES, createPageFxController } from './page-fx.js';
import {
  formatBytes, formatDate, createPreloader, computeSpreadIndices, createFilmstripController,
  pickRandomIndex, pickRandomSpreadIndex,
} from './viewer-panels.js';

const IDLE_MS = 2000, GHOST_MS = 420, WHEEL_NAV_MS = 95, WHEEL_RESET_MS = 280, WHEEL_STEP = 40;
const ANIM_ORDER = ['book', 'slide', 'fade'];
const SLIDESHOW_INTERVAL_KEY = 'lumina.slideshowInterval';
const SLIDESHOW_RANDOM_KEY = 'lumina.slideshowRandom';
const SLIDESHOW_INTERVALS = [2000, 4000, 6000, 10000];
const DEFAULT_SLIDESHOW_INTERVAL = 4000;
const $ = (id) => document.getElementById(id);

function readStoredValue(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    try { return JSON.parse(raw); } catch { return raw; }
  } catch {
    return fallback;
  }
}
function writeStoredValue(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage may be unavailable */ }
}
function normalizeSlideshowInterval(value) {
  const numeric = Number(value);
  return SLIDESHOW_INTERVALS.includes(numeric) ? numeric : DEFAULT_SLIDESHOW_INTERVAL;
}

const viewerView = $('viewer-view'), stageEl = $('viewer-stage'), singleStage = $('single-stage'), viewerImg = $('viewer-img');
const spreadStage = $('spread-stage'), spreadLeft = $('spread-left'), spreadLeftImg = $('spread-left-img');
const spreadRight = $('spread-right'), spreadRightImg = $('spread-right-img'), loader = $('viewer-loader');
const prevButton = $('nav-prev'), nextButton = $('nav-next'), backButton = $('viewer-back');
const fileLabel = $('viewer-filename'), counterEl = $('viewer-counter');
const spreadButton = $('spread-toggle'), coverButton = $('cover-single-toggle');
const directionButton = $('reading-direction-toggle'), directionLabel = $('reading-direction-label');
const wheelButton = $('wheel-mode-toggle'), wheelLabel = $('wheel-mode-label');
const animStyleButton = $('anim-style-toggle'), animStyleLabel = $('anim-style-label');
const filmstripButton = $('filmstrip-toggle'), slideshowButton = $('slideshow-toggle');
const rotationButton = $('rotate-toggle'), fullscreenButton = $('fullscreen-toggle');
const slideshowIntervalSelect = $('slideshow-interval-select');
const slideshowRandomToggle = $('slideshow-random-toggle');
const infoButton = $('info-toggle'), favoriteButton = $('favorite-toggle');
const revealButton = $('reveal-button'), helpButton = $('viewer-help-button');
const zoomIndicator = $('zoom-indicator'), minimap = $('minimap'), minimapCanvas = document.querySelector('.minimap-canvas');
const minimapImg = $('minimap-img'), minimapPercent = $('minimap-percent'), minimapViewport = $('minimap-viewport');
const infoPanel = $('info-panel'), infoClose = $('info-close'), infoName = $('info-name');
const infoResolution = $('info-resolution'), infoSize = $('info-size'), infoModified = $('info-modified');
const infoFolder = $('info-folder'), infoPath = $('info-path'), copyPathButton = $('copy-path-btn'), infoReveal = $('info-reveal');
const infoSingleView = $('info-single-view'), infoSpreadView = $('info-spread-view');
const infoLeftName = $('info-left-name'), infoLeftResolution = $('info-left-resolution');
const infoLeftSize = $('info-left-size'), infoLeftModified = $('info-left-modified');
const infoLeftPath = $('info-left-path'), copyLeftPathButton = $('copy-left-path-btn'), revealLeftButton = $('reveal-left-btn');
const infoRightName = $('info-right-name'), infoRightResolution = $('info-right-resolution');
const infoRightSize = $('info-right-size'), infoRightModified = $('info-right-modified');
const infoRightPath = $('info-right-path'), copyRightPathButton = $('copy-right-path-btn'), revealRightButton = $('reveal-right-btn');
const scrubberEl = $('viewer-scrubber'), scrubberInput = $('viewer-scrubber-input'), scrubberLabel = $('viewer-scrubber-label');
const jumpPopover = $('jump-page-popover'), jumpInput = $('jump-page-input');
const jumpSubmit = $('jump-page-submit'), jumpTotal = $('jump-page-total');
const filmstrip = $('filmstrip'), filmstripIndex = $('filmstrip-index'), filmstripClose = $('filmstrip-close'), filmstripTrack = $('filmstrip-track');
const guideModal = $('guide-modal');

export function createViewerController(deps = {}) {
  const {
    isFavorite = () => false, toggleFavorite = () => {}, getGridCardThumb = () => null,
    resolveThumb = null,
    onIndexChange = () => {}, onClose = () => {}, onToast = () => {},
    onHelp = () => {}, revealInFolder = () => {},
    initialAnimStyle = 'book', onAnimStyleChange = () => {},
  } = deps;

  let images = [], currentIndex = 0, opened = false, closing = false, disposed = false;
  let spread = false, coverSingle = true, readingDirection = 'ltr', wheelMode = 'zoom';
  let animStyle = Object.prototype.hasOwnProperty.call(ANIM_STYLES, initialAnimStyle) ? initialAnimStyle : 'book';
  let filmstripOpen = false, infoOpen = false, singleLoaded = false;
  let slideshowTimer = 0, idleTimer = 0, bounceTimer = 0, preloadTimer = 0;
  let slideshowInterval = normalizeSlideshowInterval(
    readStoredValue(SLIDESHOW_INTERVAL_KEY, DEFAULT_SLIDESHOW_INTERVAL),
  );
  let slideshowRandom = readStoredValue(SLIDESHOW_RANDOM_KEY, false) === true;
  let fullscreenOn = false;
  let resizeFrame = 0, lastWheelNav = 0, lastWheelAt = 0, wheelAccum = 0, lastEdgeAt = 0, renderToken = 0;
  const preloader = createPreloader(14), events = new AbortController();
  const ghost = { el: null, token: 0, opening: false };
  const pageFx = createPageFxController(stageEl);

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const on = (el, type, fn, opts = {}) => el?.addEventListener(type, fn, { ...opts, signal: events.signal });
  const toast = (message, type = 'info') => onToast?.(message, type);
  const isModalOpen = () => !!guideModal && !guideModal.hidden;
  const spreadOptions = () => ({ coverSingle, direction: readingDirection });
  const spreadInfo = () => computeSpreadIndices(images, currentIndex, spreadOptions());
  const cardOf = (image) => (image && getGridCardThumb ? getGridCardThumb(image.id) : null);
  const thumbImgOf = (card) => (card?.matches?.('img') ? card : card?.querySelector?.('img'));
  const rectOf = (target) => {
    if (!target) return null;
    if (typeof target.getBoundingClientRect === 'function') return target.getBoundingClientRect();
    return Number.isFinite(target.width) && Number.isFinite(target.height) ? target : null;
  };
  const thumbSource = (card, image) => {
    const thumb = thumbImgOf(card);
    return thumb?.currentSrc || thumb?.src || image?.url || '';
  };
  const aspectOf = (image, card, rect) => {
    const thumb = thumbImgOf(card);
    const width = Number(image?.width || image?.naturalWidth || thumb?.naturalWidth || 0);
    const height = Number(image?.height || image?.naturalHeight || thumb?.naturalHeight || 0);
    return width > 0 && height > 0 ? width / height : (rect?.height ? rect.width / rect.height : 1.5);
  };
  const normalizeRect = (rect) => ({
    left: Number(rect?.left ?? rect?.x ?? 0) || 0,
    top: Number(rect?.top ?? rect?.y ?? 0) || 0,
    width: Math.max(0, Number(rect?.width) || 0),
    height: Math.max(0, Number(rect?.height) || 0),
  });
  // Express an absolute viewport rect as a GPU-only transform of a fixed-size
  // ghost. No animated left/top/width/height, so the compositor never reflows.
  const ghostTransform = (rect, base, rotateY = 0) => {
    const target = normalizeRect(rect);
    const sx = base.width > 0 ? target.width / base.width : 1;
    const sy = base.height > 0 ? target.height / base.height : 1;
    const move = `translate3d(${target.left}px, ${target.top}px, 0) scale(${sx}, ${sy})`;
    return rotateY
      ? `perspective(1600px) ${move} rotateY(${rotateY}deg)`
      : move;
  };

  function fitRect(aspect, naturalWidth, naturalHeight) {
    const maxWidth = innerWidth * 0.92, maxHeight = innerHeight * 0.92;
    const nw = Number(naturalWidth) || 0, nh = Number(naturalHeight) || 0;
    if (nw > 0 && nh > 0) {
      const scale = Math.min(1, maxWidth / nw, maxHeight / nh);
      const width = nw * scale, height = nh * scale;
      return { left: (innerWidth - width) / 2, top: (innerHeight - height) / 2, width, height };
    }
    let width = maxWidth, height = width / aspect;
    if (height > maxHeight) { height = maxHeight; width = height * aspect; }
    return { left: (innerWidth - width) / 2, top: (innerHeight - height) / 2, width, height };
  }
  const isJumpOpen = () => !!jumpPopover && !jumpPopover.hidden;
  function canIdle() {
    return opened && !infoOpen && !isModalOpen() && !isJumpOpen()
      && !stageEl.classList.contains('is-panning');
  }
  function scheduleIdle() {
    clearTimeout(idleTimer);
    if (!canIdle()) return;
    idleTimer = setTimeout(() => { if (canIdle()) viewerView.classList.add('is-idle'); }, IDLE_MS);
  }
  function markActivity() {
    if (!opened || closing) return;
    viewerView.classList.remove('is-idle');
    scheduleIdle();
  }
  function updateFavoriteUI() {
    const image = images[currentIndex], liked = !!(image && isFavorite?.(image.path));
    favoriteButton?.classList.toggle('is-on', liked);
    favoriteButton?.setAttribute('aria-pressed', String(liked));
    favoriteButton?.setAttribute('aria-label', liked ? '取消收藏' : '收藏当前照片');
  }
  function activeImageEl() {
    if (!spread) return viewerImg;
    return currentIndex === spreadInfo().leftIndex ? spreadLeftImg : spreadRightImg;
  }
  function activeRect() {
    const rect = activeImageEl()?.getBoundingClientRect?.();
    return rect && rect.width > 0 ? rect : stageEl.getBoundingClientRect();
  }
  function updateInfo() {
    const image = images[currentIndex], el = activeImageEl();
    const width = Number(el?.naturalWidth || image?.width || 0), height = Number(el?.naturalHeight || image?.height || 0);
    if (infoName) infoName.textContent = image?.name || '—';
    if (infoResolution) infoResolution.textContent = width && height ? `${width} × ${height}` : '—';
    if (infoSize) infoSize.textContent = formatBytes(image?.size);
    if (infoModified) infoModified.textContent = formatDate(image?.mtimeMs ?? image?.mtime ?? image?.modified);
    if (infoFolder) infoFolder.textContent = image?.folderName || image?.relativeDir || '—';
    if (infoPath) infoPath.textContent = image?.path || '—';

    const currentSpread = spread ? spreadInfo() : null;
    const bothPages = !!currentSpread
      && currentSpread.leftIndex !== null && currentSpread.rightIndex !== null;
    if (infoPanel) infoPanel.classList.toggle('is-spread-info', bothPages);
    if (infoSingleView) infoSingleView.hidden = bothPages;
    if (infoSpreadView) infoSpreadView.hidden = !bothPages;
    if (!bothPages) return;

    fillSpreadInfo(currentSpread.leftIndex, spreadLeftImg, {
      name: infoLeftName, resolution: infoLeftResolution,
      size: infoLeftSize, modified: infoLeftModified, path: infoLeftPath,
    });
    fillSpreadInfo(currentSpread.rightIndex, spreadRightImg, {
      name: infoRightName, resolution: infoRightResolution,
      size: infoRightSize, modified: infoRightModified, path: infoRightPath,
    });
  }

  function fillSpreadInfo(index, el, refs) {
    const image = index === null ? null : images[index];
    const width = Number(el?.naturalWidth || image?.width || 0);
    const height = Number(el?.naturalHeight || image?.height || 0);
    if (refs.name) refs.name.textContent = image?.name || '—';
    if (refs.resolution) {
      refs.resolution.textContent = width && height ? `${width} × ${height}` : '—';
    }
    if (refs.size) refs.size.textContent = formatBytes(image?.size);
    if (refs.modified) {
      refs.modified.textContent = formatDate(image?.mtimeMs ?? image?.mtime ?? image?.modified);
    }
    if (refs.path) refs.path.textContent = image?.path || '—';
  }
  function updateNavLabels() {
    const leftNext = readingDirection === 'rtl';
    if (prevButton) {
      const label = leftNext ? '下一张' : '上一张';
      prevButton.title = label; prevButton.setAttribute('aria-label', label);
    }
    if (nextButton) {
      const label = leftNext ? '上一张' : '下一张';
      nextButton.title = label; nextButton.setAttribute('aria-label', label);
    }
  }
  function updateSpreadUI() {
    viewerView.classList.toggle('is-spread', spread);
    singleStage.hidden = spread;
    spreadStage.hidden = !spread;
    spreadButton?.classList.toggle('is-on', spread);
    spreadButton?.setAttribute('aria-pressed', String(spread));
    coverButton?.classList.toggle('is-on', coverSingle);
    coverButton?.setAttribute('aria-pressed', String(coverSingle));
    if (directionLabel) directionLabel.textContent = readingDirection === 'ltr' ? '左翻' : '右翻';
    directionButton?.setAttribute('aria-label', readingDirection === 'ltr' ? '当前左翻，切换为右翻' : '当前右翻，切换为左翻');
    if (spread) zoomPan?.hideMinimap();
    updateNavLabels();
  }
  function updateWheelModeUI() {
    if (wheelLabel) wheelLabel.textContent = wheelMode === 'zoom' ? '滚轮 · 缩放' : '滚轮 · 翻页';
    wheelButton?.setAttribute('aria-label', wheelMode === 'zoom' ? '当前滚轮缩放，切换为翻页' : '当前滚轮翻页，切换为缩放');
  }
  function updateAnimStyleUI() {
    if (animStyleLabel) animStyleLabel.textContent = `动效 · ${ANIM_STYLES[animStyle]}`;
    animStyleButton?.setAttribute('aria-label', `当前动效：${ANIM_STYLES[animStyle]}，点击切换`);
    animStyleButton?.setAttribute('aria-pressed', String(animStyle !== 'book'));
  }
  function setAnimStyle(style) {
    const next = Object.prototype.hasOwnProperty.call(ANIM_STYLES, style) ? style : 'book';
    if (next === animStyle) return animStyle;
    animStyle = next;
    updateAnimStyleUI();
    onAnimStyleChange?.(animStyle);
    return animStyle;
  }
  function cycleAnimStyle() {
    const next = ANIM_ORDER[(ANIM_ORDER.indexOf(animStyle) + 1) % ANIM_ORDER.length];
    setAnimStyle(next);
    toast(`已切换为${ANIM_STYLES[animStyle]}`);
    markActivity();
  }
  function updateRotationUI() {
    const deg = zoomPan?.getRotation?.() || 0;
    rotationButton?.classList.toggle('is-on', deg !== 0);
    rotationButton?.setAttribute('data-rotation', String(deg));
    rotationButton?.setAttribute(
      'aria-label',
      deg ? `顺时针旋转 90° (R)，当前已旋转 ${deg}°` : '顺时针旋转 90° (R)',
    );
    rotationButton?.setAttribute(
      'title',
      deg ? `旋转 90° (R) · 当前 ${deg}°` : '旋转 90° (R)',
    );
  }
  function updateFullscreenUI(value) {
    fullscreenOn = Boolean(value);
    fullscreenButton?.classList.toggle('is-on', fullscreenOn);
    fullscreenButton?.setAttribute('aria-pressed', String(fullscreenOn));
    fullscreenButton?.setAttribute('title', fullscreenOn ? '退出全屏 (F11)' : '全屏 (F11)');
    fullscreenButton?.setAttribute(
      'aria-label',
      fullscreenOn ? '退出全屏 (F11)' : '进入全屏 (F11)',
    );
    if (opened) markActivity();
  }
  function updateSlideshowUI() {
    if (slideshowIntervalSelect) {
      slideshowIntervalSelect.value = String(slideshowInterval);
    }
    slideshowRandomToggle?.classList.toggle('is-on', slideshowRandom);
    slideshowRandomToggle?.setAttribute('aria-pressed', String(slideshowRandom));
    slideshowRandomToggle?.setAttribute(
      'aria-label',
      slideshowRandom ? '随机播放已开启' : '随机播放已关闭',
    );
    slideshowRandomToggle?.setAttribute(
      'title',
      slideshowRandom ? '随机播放：开' : '随机播放：关',
    );
  }
  function updateScrubber() {
    if (!scrubberEl || !scrubberInput) return;
    const count = images.length;
    const usable = count > 1;
    scrubberEl.hidden = !usable;
    scrubberInput.disabled = !usable;
    scrubberInput.min = '0';
    scrubberInput.max = String(Math.max(0, count - 1));
    scrubberInput.value = String(count ? currentIndex : 0);
    const progress = count > 1 ? (currentIndex / (count - 1)) * 100 : 0;
    scrubberInput.style.setProperty('--scrubber-progress', `${clamp(progress, 0, 100)}%`);
    scrubberInput.setAttribute('aria-valuetext', positionLabel());
    if (scrubberLabel) scrubberLabel.textContent = positionLabel();
    if (jumpTotal) jumpTotal.textContent = `/ ${count}`;
    if (jumpInput) jumpInput.max = String(Math.max(1, count));
  }
  function positionLabel() {
    const count = images.length;
    if (!count) return '0 / 0';
    if (spread) {
      const { leftIndex, rightIndex } = spreadInfo();
      if (leftIndex === null) return `${rightIndex + 1} / ${count}`;
      return `${Math.min(leftIndex, rightIndex) + 1}–${Math.max(leftIndex, rightIndex) + 1} / ${count}`;
    }
    return `${currentIndex + 1} / ${count}`;
  }
  function resetRotation() {
    if ((zoomPan?.getRotation?.() || 0) === 0) return;
    zoomPan.setRotation(0);
    updateRotationUI();
  }
  function rotateBy(delta) {
    if (!opened) return false;
    if (spread) {
      toast('双页模式暂不支持旋转', 'info');
      markActivity();
      return false;
    }
    const current = zoomPan.getRotation();
    zoomPan.setRotation(current + delta);
    updateRotationUI();
    markActivity();
    return true;
  }
  function rotateClockwise() { return rotateBy(90); }
  function rotateCounterClockwise() { return rotateBy(-90); }
  function toggleFullscreen() {
    window.luminaAPI?.toggleFullscreenWindow?.();
    markActivity();
  }
  function openJumpPopover() {
    if (!opened || !images.length || !jumpPopover || !jumpInput) return;
    jumpPopover.hidden = false;
    if (jumpInput) {
      jumpInput.min = '1';
      jumpInput.max = String(images.length);
      jumpInput.value = String(currentIndex + 1);
    }
    if (jumpTotal) jumpTotal.textContent = `/ ${images.length}`;
    const anchor = counterEl?.getBoundingClientRect?.();
    const root = viewerView.getBoundingClientRect?.();
    if (anchor && root) {
      jumpPopover.style.left = `${Math.max(12, Math.min(anchor.left - root.left, root.width - 260))}px`;
      jumpPopover.style.top = `${Math.max(72, anchor.bottom - root.top + 8)}px`;
    }
    viewerView.classList.remove('is-idle');
    clearTimeout(idleTimer);
    markActivity();
    requestAnimationFrame(() => {
      jumpInput.focus();
      jumpInput.select?.();
    });
  }
  function closeJumpPopover(refocus = false) {
    if (!jumpPopover || jumpPopover.hidden) return;
    jumpPopover.hidden = true;
    if (refocus) counterEl?.focus?.();
    markActivity();
  }
  function submitJump() {
    if (!jumpInput || !images.length) return;
    const total = images.length;
    const value = Number(jumpInput.value);
    if (!Number.isInteger(value) || value < 1 || value > total) {
      toast(`请输入 1–${total} 之间的页码`, 'error');
      jumpInput.select?.();
      return;
    }
    closeJumpPopover(true);
    goTo(value - 1, 0);
    markActivity();
  }

  // Bind the large original to the navigator only when it actually becomes
  // visible. Fit-to-screen browsing therefore never decodes a second copy.
  function syncMinimapImage() {
    if (!minimapImg) return;
    const image = images[currentIndex];
    if (!image?.url) {
      clearMinimapImage();
      return;
    }
    if (minimapImg.dataset.imageId === String(image.id) && minimapImg.getAttribute('src')) return;
    minimapImg.dataset.imageId = String(image.id);
    minimapImg.alt = image.name || '';
    minimapImg.src = image.url;
  }
  function clearMinimapImage() {
    if (!minimapImg) return;
    minimapImg.removeAttribute('src');
    delete minimapImg.dataset.imageId;
  }

  const zoomPan = createZoomPanController({
    stageEl, imgEl: viewerImg, spreadEl: spreadStage, zoomIndicatorEl: zoomIndicator,
    minimapEl: minimap, minimapCanvasEl: minimapCanvas, minimapImgEl: minimapImg,
    minimapPercentEl: minimapPercent, minimapViewportEl: minimapViewport,
    onActivity: markActivity, onWheelPage: handleWheelPage,
    onMinimapVisibility: (visible) => { if (visible) syncMinimapImage(); },
    getWheelMode: () => wheelMode,
    isSpread: () => spread,
    isActive: () => opened && !viewerView.hidden && !isModalOpen(),
  });
  const filmstripCtl = createFilmstripController({
    trackEl: filmstripTrack, indexEl: filmstripIndex,
    resolveThumb: (image) => {
      try {
        return typeof resolveThumb === 'function' ? resolveThumb(image) : '';
      } catch {
        return '';
      }
    },
    isVisible: () => filmstripOpen,
    onSelect: (index) => goTo(index, index === currentIndex ? 0 : index > currentIndex ? 1 : -1),
  });

  function makeGhost(src, baseRect, radius = 9) {
    const base = normalizeRect(baseRect);
    const el = document.createElement('div'), image = document.createElement('img');
    el.className = 'shared-ghost';
    image.src = src || ''; image.alt = ''; image.draggable = false;
    el.append(image);
    Object.assign(el.style, {
      width: `${base.width}px`,
      height: `${base.height}px`,
      borderRadius: `${radius}px`,
      transform: ghostTransform(base, base),
    });
    document.body.append(el);
    return { el, base };
  }
  function animateGhost(el, frames, options) {
    if (typeof el.animate !== 'function') return Promise.resolve();
    return el.animate(frames, { fill: 'both', ...options }).finished.catch(() => {});
  }
  function removeGhost() {
    ghost.token += 1;
    ghost.el?.remove();
    ghost.el = null;
    ghost.opening = false;
  }
  function maybeReveal() {
    if (opened && !spread && singleLoaded && !ghost.opening && !viewerView.hidden) viewerImg.classList.add('is-ready');
  }
  function openGhost(image, card, from) {
    const thumb = thumbImgOf(card);
    const naturalWidth = Number(thumb?.naturalWidth || image?.width || image?.naturalWidth || 0);
    const naturalHeight = Number(thumb?.naturalHeight || image?.height || image?.naturalHeight || 0);
    const target = normalizeRect(fitRect(aspectOf(image, card, from), naturalWidth, naturalHeight));
    const { el, base } = makeGhost(thumbSource(card, image), target, 2);
    const token = ++ghost.token;
    ghost.el = el;
    ghost.opening = true;
    el.style.transformOrigin = '0 0';
    const rotate = animStyle === 'book' ? 10 : 0;
    const start = { transform: ghostTransform(from, base, rotate), opacity: 1 };
    const end = { transform: ghostTransform(target, base), opacity: 1 };
    animateGhost(el, [start, end], { duration: GHOST_MS, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' })
      .then(() => {
        if (token !== ghost.token || ghost.el !== el) return;
        ghost.el = null; ghost.opening = false;
        el.remove();
        maybeReveal();
      });
  }

  function loadImage(el, image, token, done) {
    let finished = false;
    const finish = (ok) => {
      if (finished || token !== renderToken) return;
      finished = true;
      if (ok) el.classList.add('is-ready');
      done?.(ok);
    };
    el.classList.remove('is-ready');
    el.alt = image?.name || '';
    el.onload = () => finish(true);
    el.onerror = () => finish(false);
    if (!image?.url) { el.removeAttribute('src'); queueMicrotask(() => finish(false)); return; }
    el.src = image.url;
    if (el.complete && el.naturalWidth) queueMicrotask(() => finish(true));
  }
  function renderSingle(token) {
    singleStage.hidden = false;
    spreadStage.hidden = true;
    viewerImg.classList.remove('is-ready');
    singleLoaded = false;
    loader.hidden = false;
    const image = images[currentIndex];
    if (!image) { loader.hidden = true; return; }
    if (minimapImg?.dataset.imageId
      && minimapImg.dataset.imageId !== String(image.id)) {
      clearMinimapImage();
    }
    loadImage(viewerImg, image, token, (ok) => {
      if (token !== renderToken) return;
      loader.hidden = true;
      if (!ok) return;
      singleLoaded = true;
      zoomPan.syncImage();
      updateInfo();
      maybeReveal();
    });
  }
  function renderSpread(token) {
    singleStage.hidden = true;
    spreadStage.hidden = false;
    viewerImg.classList.remove('is-ready');
    singleLoaded = false;
    zoomPan.hideMinimap();
    const { leftIndex, rightIndex } = spreadInfo();
    spreadLeft.hidden = leftIndex === null;
    spreadRight.hidden = rightIndex === null;
    let pending = 0;
    loader.hidden = false;
    const settle = () => { pending -= 1; if (pending <= 0 && token === renderToken) loader.hidden = true; };
    [[spreadLeft, spreadLeftImg, leftIndex], [spreadRight, spreadRightImg, rightIndex]].forEach(([figure, el, index]) => {
      const image = index === null ? null : images[index];
      figure.hidden = !image;
      if (!image) { el.removeAttribute('src'); el.classList.remove('is-ready'); return; }
      pending += 1;
      loadImage(el, image, token, (ok) => {
        if (token !== renderToken) return;
        if (ok) updateInfo();
        settle();
      });
    });
    if (!pending) loader.hidden = true;
  }
  function updateChrome() {
    const image = images[currentIndex], count = images.length;
    if (fileLabel) fileLabel.textContent = image?.name || '未选择照片';
    if (counterEl) counterEl.textContent = positionLabel();
    // Page turns only move the active cell. Rebuilding / re-comparing every
    // filmstrip source on each keypress is O(N) and must not run in the hot path.
    if (filmstripOpen) filmstripCtl.setActive(currentIndex, count);
    updateFavoriteUI();
    updateInfo();
    updateScrubber();
    onIndexChange?.(currentIndex, image);
  }
  function preloadAround() {
    clearTimeout(preloadTimer);
    preloadTimer = 0;
    const adjacent = [];
    for (const offset of [1, -1]) {
      const url = images[currentIndex + offset]?.url;
      if (url) adjacent.push(url);
    }
    // Only the two neighbours are urgent. Decoding five 4K/8K originals per
    // arrow-key press would compete with the visible page and stall painting.
    preloader.preload(adjacent);
    const farther = [];
    for (const offset of [2, -2, 3]) {
      const url = images[currentIndex + offset]?.url;
      if (url && !adjacent.includes(url)) farther.push(url);
    }
    if (!farther.length) return;
    preloadTimer = setTimeout(() => {
      preloadTimer = 0;
      if (!opened || closing || disposed) return;
      preloader.preload(farther);
    }, 220);
  }
  function render() {
    const token = ++renderToken;
    updateChrome();
    preloadAround();
    if (spread) renderSpread(token); else renderSingle(token);
    scheduleIdle();
  }

  function pageSnapshot(imgEl) {
    const rect = imgEl?.getBoundingClientRect?.();
    const src = imgEl?.currentSrc || imgEl?.src || '';
    return src && rect && rect.width > 0 && rect.height > 0 ? { src, rect } : null;
  }
  function prevPageSnapshots() {
    if (!spread) return { prevSingle: pageSnapshot(viewerImg), prevLeft: null, prevRight: null };
    const { leftIndex, rightIndex } = spreadInfo();
    return {
      prevSingle: null,
      prevLeft: leftIndex === null ? null : pageSnapshot(spreadLeftImg),
      prevRight: rightIndex === null ? null : pageSnapshot(spreadRightImg),
    };
  }
  function rejectEdge(direction) {
    const side = ((direction > 0) === (readingDirection !== 'rtl')) ? 'left' : 'right';
    stageEl.classList.remove('bounce-left', 'bounce-right');
    void stageEl.offsetWidth;
    stageEl.classList.add(`bounce-${side}`);
    clearTimeout(bounceTimer);
    bounceTimer = setTimeout(() => stageEl.classList.remove('bounce-left', 'bounce-right'), 420);
    const now = performance.now();
    if (now - lastEdgeAt > 700) {
      lastEdgeAt = now;
      toast(direction > 0 ? '已经是最后一张' : '已经是第一张', 'info');
    }
    markActivity();
  }
  function goTo(index, direction = 0) {
    if (!opened || !images.length) return false;
    const numeric = Number(index);
    if (!Number.isInteger(numeric) || numeric < 0 || numeric >= images.length) {
      rejectEdge(direction || (numeric < 0 ? -1 : 1));
      return false;
    }
    const target = spread ? computeSpreadIndices(images, numeric, spreadOptions()).primaryIndex : numeric;
    if (target === currentIndex) return true;
    // Any page turn starts a fresh, upright page.
    resetRotation();
    const animate = direction !== 0;
    if (!animate) pageFx.cancel();
    const prev = animate ? prevPageSnapshots() : null;
    // Swap the index and paint the (pre-decoded) new page first; page-fx then
    // lays transparent snapshots over it. playTurn cancels any running turn,
    // so rapid navigation never queues behind a blocking timer.
    currentIndex = target;
    render();
    if (animate) {
      const play = () => {
        if (!opened || disposed) return;
        const nextSpread = spread ? computeSpreadIndices(images, currentIndex, spreadOptions()) : null;
        pageFx.playTurn({
          style: animStyle, dir: direction, spread, readingDirection,
          prevSingle: prev.prevSingle, prevLeft: prev.prevLeft, prevRight: prev.prevRight,
          nextLeft: nextSpread ? images[nextSpread.leftIndex] : null,
          nextRight: nextSpread ? images[nextSpread.rightIndex] : null,
          targetEls: spread ? [spreadLeft, spreadRight] : [singleStage],
        });
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(play);
      else play();
    }
    markActivity();
    return true;
  }
  function next() {
    if (!opened || !images.length) return false;
    return goTo(spread ? spreadInfo().stepNext : currentIndex + 1, 1);
  }
  function prev() {
    if (!opened || !images.length) return false;
    return goTo(spread ? spreadInfo().stepPrev : currentIndex - 1, -1);
  }
  function edgeNavigate(side) {
    if (readingDirection === 'rtl') side = -side;
    if (side > 0) next(); else prev();
  }

  function setImages(list, index = currentIndex) {
    if (disposed) return;
    images = Array.isArray(list) ? list.filter(Boolean) : [];
    const wanted = Number.isFinite(Number(index)) ? Math.trunc(Number(index)) : 0;
    currentIndex = clamp(wanted, 0, Math.max(0, images.length - 1));
    if (spread && images.length) currentIndex = spreadInfo().primaryIndex;
    resetRotation();
    pageFx.cancel();
    if (filmstripOpen) filmstripCtl.render(images, currentIndex);
    if (opened) { render(); markActivity(); }
  }
  function open(list, startIndex = 0, originRect) {
    if (opened || closing || disposed) return;
    setImages(list, startIndex);
    if (!images.length) { toast('没有可查看的照片', 'error'); return; }
    opened = true; closing = false;
    document.body.classList.add('is-viewer-open');
    viewerView.hidden = false;
    viewerView.setAttribute('aria-hidden', 'false');
    updateSpreadUI();
    const image = images[currentIndex], card = cardOf(image);
    const from = originRect || rectOf(card);
    ghost.opening = !spread && !!from && from.width > 0 && from.height > 0;
    render();
    if (ghost.opening) openGhost(image, card, from);
    Promise.resolve(window.luminaAPI?.isWindowFullscreen?.())
      .then((value) => updateFullscreenUI(Boolean(value)))
      .catch(() => {});
    markActivity();
  }
  function finishClose() {
    if (disposed) return;
    closing = false;
    if (jumpPopover) jumpPopover.hidden = true;
    document.body.classList.remove('is-viewer-open');
    viewerView.hidden = true;
    viewerView.setAttribute('aria-hidden', 'true');
    viewerView.classList.remove('is-idle');
    viewerImg.classList.remove('is-ready');
    singleLoaded = false;
    stageEl.classList.remove('bounce-left', 'bounce-right');
    loader.hidden = true;
    clearMinimapImage();
    resetRotation();
    onClose?.();
  }
  async function close() {
    if (!opened || closing || disposed) return;
    closing = true;
    opened = false;
    clearTimeout(idleTimer);
    clearTimeout(preloadTimer);
    preloadTimer = 0;
    stopSlideshow();
    pageFx.cancel();
    viewerView.classList.remove('is-idle');
    removeGhost();
    if (filmstripOpen) toggleFilmstrip(false);
    if (infoOpen) toggleInfo(false);
    const image = images[currentIndex], card = cardOf(image);
    const from = normalizeRect(activeRect());
    document.body.classList.remove('is-viewer-open');
    card?.scrollIntoView?.({ block: 'nearest' });
    const to = normalizeRect(rectOf(card));
    if (!to.width || !to.height || !from.width) { finishClose(); return; }
    const src = activeImageEl()?.currentSrc || image?.url || '';
    const { el, base } = makeGhost(src, from);
    await animateGhost(el, [
      { transform: ghostTransform(from, base), opacity: 1 },
      { transform: ghostTransform(to, base), opacity: 1 },
    ], { duration: 320, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' });
    if (disposed) { el.remove(); return; }
    finishClose();
    animateGhost(el, [{ opacity: 1 }, { opacity: 0 }], { duration: 160 }).then(() => el.remove());
  }

  function handleWheelPage(deltaY) {
    if (!deltaY) return;
    const now = performance.now();
    if (now - lastWheelAt > WHEEL_RESET_MS || (wheelAccum && deltaY * wheelAccum < 0)) wheelAccum = 0;
    lastWheelAt = now;
    wheelAccum += deltaY;
    if (Math.abs(wheelAccum) < WHEEL_STEP) return;
    if (now - lastWheelNav < WHEEL_NAV_MS) return;
    lastWheelNav = now;
    const direction = wheelAccum > 0 ? 1 : -1;
    wheelAccum = 0;
    if (direction > 0) next(); else prev();
  }
  function toggleZoom100(clientX, clientY) {
    if (!opened || spread) return;
    zoomPan.toggleZoom100(clientX, clientY);
    markActivity();
  }
  function toggleSpread(force) {
    spread = typeof force === 'boolean' ? force : !spread;
    resetRotation();
    closeJumpPopover();
    pageFx.cancel();
    if (spread && images.length) currentIndex = spreadInfo().primaryIndex;
    updateSpreadUI();
    if (opened) render();
    zoomPan.resetToFit(false);
    markActivity();
  }
  function toggleFilmstrip(force) {
    filmstripOpen = typeof force === 'boolean' ? force : !filmstripOpen;
    viewerView.classList.toggle('filmstrip-open', filmstripOpen);
    if (filmstrip) filmstrip.hidden = !filmstripOpen;
    filmstripButton?.classList.toggle('is-on', filmstripOpen);
    filmstripButton?.setAttribute('aria-pressed', String(filmstripOpen));
    if (filmstripOpen) filmstripCtl.render(images, currentIndex);
    markActivity();
  }
  function toggleInfo(force) {
    infoOpen = typeof force === 'boolean' ? force : !infoOpen;
    if (infoPanel) infoPanel.hidden = !infoOpen;
    infoButton?.classList.toggle('is-on', infoOpen);
    infoButton?.setAttribute('aria-pressed', String(infoOpen));
    if (infoOpen) {
      updateInfo();
      viewerView.classList.remove('is-idle');
      clearTimeout(idleTimer);
    } else markActivity();
  }
  function stopSlideshow() {
    clearInterval(slideshowTimer);
    slideshowTimer = 0;
    slideshowButton?.setAttribute('aria-pressed', 'false');
  }
  function startSlideshowTimer() {
    clearInterval(slideshowTimer);
    slideshowTimer = setInterval(slideshowStep, slideshowInterval);
    slideshowButton?.setAttribute('aria-pressed', 'true');
  }
  function slideshowStep() {
    if (!opened || closing || infoOpen || isModalOpen() || !images.length) return;
    if (slideshowRandom && images.length > 1) {
      if (spread) {
        const { leftIndex, rightIndex } = spreadInfo();
        const currentAnchor = leftIndex === null ? rightIndex : leftIndex;
        const target = pickRandomSpreadIndex(images, currentAnchor, spreadOptions(), Math.random);
        goTo(target, 1);
      } else {
        goTo(pickRandomIndex(images.length, currentIndex, Math.random), 1);
      }
      return;
    }
    const target = spread ? spreadInfo().stepNext : currentIndex + 1;
    goTo(target >= images.length ? 0 : target, 1);
  }
  function toggleSlideshow(force) {
    const start = typeof force === 'boolean' ? force : !slideshowTimer;
    stopSlideshow();
    if (start && opened && images.length) startSlideshowTimer();
    markActivity();
  }
  function setSlideshowInterval(value) {
    const next = normalizeSlideshowInterval(value);
    if (slideshowIntervalSelect) slideshowIntervalSelect.value = String(next);
    if (next === slideshowInterval) return;
    slideshowInterval = next;
    writeStoredValue(SLIDESHOW_INTERVAL_KEY, slideshowInterval);
    // A live slideshow must adopt the new cadence immediately.
    if (slideshowTimer) startSlideshowTimer();
    markActivity();
  }
  function toggleSlideshowRandom() {
    slideshowRandom = !slideshowRandom;
    writeStoredValue(SLIDESHOW_RANDOM_KEY, slideshowRandom);
    updateSlideshowUI();
    markActivity();
  }
  function toggleWheelMode() {
    wheelMode = wheelMode === 'zoom' ? 'page' : 'zoom';
    updateWheelModeUI();
    markActivity();
  }
  function toggleCoverSingle() {
    coverSingle = !coverSingle;
    if (spread && images.length) currentIndex = spreadInfo().primaryIndex;
    updateSpreadUI();
    if (opened && spread) render();
    markActivity();
  }
  function toggleReadingDirection() {
    readingDirection = readingDirection === 'ltr' ? 'rtl' : 'ltr';
    updateSpreadUI();
    if (opened && spread) render();
    markActivity();
  }
  function handleFavorite() {
    const image = images[currentIndex];
    if (!image) return;
    const result = toggleFavorite?.(currentIndex, image);
    updateFavoriteUI();
    Promise.resolve(result).then(updateFavoriteUI).catch(() => {});
    markActivity();
  }
  function revealAt(index = currentIndex) {
    const path = images[index]?.path;
    if (path) revealInFolder?.(path);
    markActivity();
  }
  function revealCurrent() {
    revealAt(currentIndex);
  }
  async function copyPathAt(index = currentIndex) {
    const path = images[index]?.path;
    if (!path) return;
    try {
      await navigator.clipboard.writeText(path);
      toast('路径已复制', 'success');
    } catch { toast('复制路径失败', 'error'); }
    markActivity();
  }
  function copyPath() {
    return copyPathAt(currentIndex);
  }
  function onResize() {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      if (opened && !spread && !zoomPan.isZoomed()) zoomPan.resetToFit(false);
    });
  }

  function handleKeyDown(event) {
    if (!opened || event.defaultPrevented || event.repeat || isModalOpen()) return;
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) return;
    const key = event.key, lower = key.toLowerCase();
    if (key === 'F11') { event.preventDefault(); toggleFullscreen(); return; }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && lower === 'g') {
      event.preventDefault();
      openJumpPopover();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    let handled = true;
    if (key === 'Escape') {
      if (isJumpOpen()) closeJumpPopover(true);
      else if (infoOpen) toggleInfo(false);
      else close();
    }
    else if (key === 'ArrowLeft') edgeNavigate(-1);
    else if (key === 'ArrowRight') edgeNavigate(1);
    else if (key === ' ' || key === 'Spacebar') toggleSlideshow();
    else if (key === '?' || key === 'F1') onHelp?.();
    else switch (lower) {
      case 'g': close(); break;
      case 'a': prev(); break;
      case 'd': next(); break;
      case 's': toggleSpread(); break;
      case 't': toggleFilmstrip(); break;
      case 'i': toggleInfo(); break;
      case 'f': handleFavorite(); break;
      case 'w': toggleWheelMode(); break;
      case 'h': onHelp?.(); break;
      case 'r': if (event.shiftKey) rotateCounterClockwise(); else rotateClockwise(); break;
      case 'j': openJumpPopover(); break;
      case '0': zoomPan.resetToFit(); break;
      case 'z': toggleZoom100(); break;
      default: handled = false;
    }
    if (handled) { event.preventDefault(); markActivity(); }
  }

  on(backButton, 'click', close);
  on(spreadButton, 'click', () => toggleSpread());
  on(coverButton, 'click', toggleCoverSingle);
  on(directionButton, 'click', toggleReadingDirection);
  on(wheelButton, 'click', toggleWheelMode);
  on(animStyleButton, 'click', cycleAnimStyle);
  on(filmstripButton, 'click', () => toggleFilmstrip());
  on(filmstripClose, 'click', () => toggleFilmstrip(false));
  on(slideshowButton, 'click', () => toggleSlideshow());
  on(rotationButton, 'click', () => rotateClockwise());
  on(fullscreenButton, 'click', toggleFullscreen);
  on(slideshowIntervalSelect, 'change', () => {
    setSlideshowInterval(slideshowIntervalSelect.value);
  });
  on(slideshowRandomToggle, 'click', toggleSlideshowRandom);
  on(counterEl, 'click', openJumpPopover);
  on(jumpSubmit, 'click', submitJump);
  on(jumpInput, 'keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'F11') {
      event.preventDefault();
      toggleFullscreen();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      submitJump();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeJumpPopover(true);
    }
  });
  on(scrubberInput, 'input', () => {
    const target = Number(scrubberInput.value);
    if (Number.isInteger(target)) goTo(target, 0);
    markActivity();
  });
  on(infoButton, 'click', () => toggleInfo());
  on(infoClose, 'click', () => toggleInfo(false));
  on(favoriteButton, 'click', handleFavorite);
  on(revealButton, 'click', revealCurrent);
  on(infoReveal, 'click', revealCurrent);
  on(copyPathButton, 'click', copyPath);
  on(copyLeftPathButton, 'click', () => copyPathAt(spreadInfo().leftIndex));
  on(copyRightPathButton, 'click', () => copyPathAt(spreadInfo().rightIndex));
  on(revealLeftButton, 'click', () => revealAt(spreadInfo().leftIndex));
  on(revealRightButton, 'click', () => revealAt(spreadInfo().rightIndex));
  on(helpButton, 'click', () => { onHelp?.(); markActivity(); });
  on(prevButton, 'click', () => edgeNavigate(-1));
  on(nextButton, 'click', () => edgeNavigate(1));
  on(stageEl, 'dblclick', (event) => {
    if (spread || event.target?.closest?.('button')) return;
    toggleZoom100(event.clientX, event.clientY);
  });
  on(viewerView, 'pointermove', markActivity, { passive: true });
  on(viewerView, 'pointerdown', markActivity, { passive: true });
  on(viewerView, 'pointerdown', (event) => {
    if (!isJumpOpen()) return;
    if (jumpPopover.contains(event.target) || counterEl?.contains(event.target)) return;
    closeJumpPopover();
  });
  on(viewerView, 'pointerup', markActivity, { passive: true });
  on(viewerView, 'wheel', markActivity, { passive: true });
  on(window, 'resize', onResize, { passive: true });

  function destroy() {
    disposed = true;
    opened = false;
    closing = false;
    stopSlideshow();
    clearTimeout(idleTimer);
    clearTimeout(bounceTimer);
    clearTimeout(preloadTimer);
    preloadTimer = 0;
    pageFx.cancel();
    cancelAnimationFrame(resizeFrame);
    removeGhost();
    events.abort();
    zoomPan.destroy();
    filmstripCtl.destroy();
    if (viewerView) {
      document.body.classList.remove('is-viewer-open');
      viewerView.hidden = true;
      viewerView.setAttribute('aria-hidden', 'true');
      viewerView.classList.remove('is-idle', 'filmstrip-open');
    }
    if (infoPanel) infoPanel.hidden = true;
    if (filmstrip) filmstrip.hidden = true;
    if (loader) loader.hidden = true;
    clearMinimapImage();
    viewerImg.classList.remove('is-ready');
    filmstripTrack?.replaceChildren();
    images = [];
    singleLoaded = false;
  }

  updateSpreadUI();
  updateWheelModeUI();
  updateAnimStyleUI();
  updateRotationUI();
  updateSlideshowUI();
  updateFavoriteUI();
  updateScrubber();
  Promise.resolve(window.luminaAPI?.isWindowFullscreen?.())
    .then((value) => updateFullscreenUI(Boolean(value)))
    .catch(() => {});
  filmstripCtl.render([], 0);

  return {
    open, close, isOpen: () => opened, setImages, getCurrentIndex: () => currentIndex,
    next, prev, goTo, toggleZoom100, toggleSpread, toggleFilmstrip, toggleSlideshow,
    toggleInfo, toggleWheelMode, updateFavoriteUI, handleKeyDown, destroy,
    setAnimStyle, getAnimStyle: () => animStyle,
    rotateClockwise, rotateCounterClockwise,
    setFullscreenState: updateFullscreenUI,
    getRotation: () => zoomPan.getRotation(),
  };
}
