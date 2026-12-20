const FIT_MARGIN = 0.92, IDLE_MS = 1200, FRAME_MS = 1000 / 60;
const SPREAD_FIT = 1, SPREAD_MIN = 1, SPREAD_MAX = 6, SPREAD_DOUBLE_ZOOM = 2;

/** Snap any angle to the only supported quarter turns: 0 | 90 | 180 | 270. */
export function normalizeRotation(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  const snapped = Math.round(numeric / 90) * 90;
  return ((snapped % 360) + 360) % 360;
}

/**
 * Effective on-screen image box for the current rotation. A quarter turn swaps
 * width and height, which every fit / pan / 100% calculation must respect.
 */
export function orientedImageSize(width, height, rotation) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  return normalizeRotation(rotation) % 180 === 0
    ? { width: w, height: h }
    : { width: h, height: w };
}

export function createZoomPanController(options = {}) {
  const {
    stageEl, imgEl, spreadEl: spreadElOption = null, zoomIndicatorEl,
    minimapEl, minimapCanvasEl,
    minimapImgEl, minimapPercentEl, minimapViewportEl,
    onActivity = () => {}, onWheelPage = () => {},
    onMinimapVisibility = () => {},
    getWheelMode = () => 'zoom', isActive = () => true, isSpread = null,
  } = options;
  if (!stageEl || !imgEl) throw new Error('stageEl and imgEl are required');

  // The spread surface lives inside the stage; resolve it when the caller does
  // not pass it explicitly so double-page zoom works without extra wiring.
  const spreadEl = spreadElOption || stageEl.querySelector?.('#spread-stage') || null;

  let scale = 1, targetScale = 1, panX = 0, panY = 0, targetPanX = 0, targetPanY = 0;
  let velX = 0, velY = 0, fitScale = 1, rafId = 0, lastFrame = 0, indicatorTimer = 0;
  let rotation = 0;
  let dragging = false, dragId = null, lastX = 0, lastY = 0, lastT = 0;
  let mapDragging = false, mapId = null, lastSpread = null, mapRect = null;
  // Stage/minimap geometry is cached and refreshed by ResizeObserver instead of
  // being read inside every animation frame.
  let stageWidth = 0, stageHeight = 0, minimapWidth = 0, minimapHeight = 0;
  let stageResizeObserver = null, minimapResizeObserver = null;
  let lastPannable = null, minimapVisible = false, lastPercent = null, lastViewport = null;

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function measureStage() {
    stageWidth = stageEl.clientWidth || 0;
    stageHeight = stageEl.clientHeight || 0;
  }
  function measureMinimap() {
    if (!minimapCanvasEl) return;
    minimapWidth = minimapCanvasEl.clientWidth || 0;
    minimapHeight = minimapCanvasEl.clientHeight || 0;
  }
  function measureAll() {
    measureStage();
    measureMinimap();
  }
  function setMinimapVisible(visible) {
    // The navigator rectangles are computed in unrotated image coordinates, so
    // a quarter turn is intentionally unsupported and hidden rather than drawn
    // in the wrong orientation.
    const next = !!visible && !spreadMode() && rotation % 180 === 0;
    if (next === minimapVisible) return;
    minimapVisible = next;
    if (minimapEl) minimapEl.classList.toggle('is-visible', next);
    if (!next) lastViewport = null;
    if (next) {
      try { onMinimapVisibility(true); } catch { /* caller callback is best-effort */ }
    }
  }

  function spreadMode() {
    if (!spreadEl) return false;
    if (typeof isSpread === 'function') {
      try { return !!isSpread(); } catch { return false; }
    }
    return !spreadEl.hidden;
  }

  function active() {
    let open = true;
    if (typeof isActive === 'function') {
      try { open = !!isActive(); } catch { open = false; }
    }
    if (open) return true;
    // Legacy guards report false while the spread is showing (`!spread`).
    // A spread surface that is actually on screen is active too, otherwise
    // wheel paging/zoom would be dead in double-page mode.
    return spreadMode() && !!spreadEl && !spreadEl.hidden && spreadEl.offsetParent !== null;
  }

  const activity = () => { if (typeof onActivity === 'function') onActivity(); };

  function bounds(s = targetScale) {
    if (spreadMode()) {
      // The spread surface is laid out from the stage box, so overflow beyond
      // scale 1 is measured against the cached stage dimensions.
      return {
        x: Math.max(0, (stageWidth * s - stageWidth) / 2),
        y: Math.max(0, (stageHeight * s - stageHeight) / 2),
      };
    }
    const size = orientedImageSize(imgEl.naturalWidth, imgEl.naturalHeight, rotation);
    const w = size.width * s, h = size.height * s;
    return { x: Math.max(0, (w - stageWidth) / 2), y: Math.max(0, (h - stageHeight) / 2) };
  }

  function clampTargetPan() {
    const b = bounds(), x = clamp(targetPanX, -b.x, b.x), y = clamp(targetPanY, -b.y, b.y);
    const hit = { x: Math.abs(x - targetPanX) > 0.01, y: Math.abs(y - targetPanY) > 0.01 };
    targetPanX = x; targetPanY = y;
    return hit;
  }

  function canPan() { const b = bounds(); return b.x > 0.5 || b.y > 0.5; }

  function computeFitScale() {
    if (spreadMode()) { fitScale = SPREAD_FIT; return fitScale; }
    const { width: nw, height: nh } = orientedImageSize(
      imgEl.naturalWidth,
      imgEl.naturalHeight,
      rotation,
    );
    fitScale = nw && nh && stageWidth && stageHeight
      ? clamp(
        Math.min(1, (stageWidth * FIT_MARGIN) / nw, (stageHeight * FIT_MARGIN) / nh),
        0.01,
        1,
      )
      : 1;
    return fitScale;
  }

  function minScale() { return spreadMode() ? SPREAD_MIN : Math.max(0.01, fitScale); }
  function maxScale() { return spreadMode() ? SPREAD_MAX : Math.max(8, fitScale * 8); }

  function applyTransform() {
    if (spreadMode()) {
      if (spreadEl) spreadEl.style.transform = `translate3d(${panX}px, ${panY}px, 0) scale(${scale})`;
      imgEl.style.transform = '';
      return;
    }
    if (spreadEl) spreadEl.style.transform = '';
    imgEl.style.transform =
      `translate3d(calc(-50% + ${panX}px), calc(-50% + ${panY}px), 0) scale(${scale}) rotate(${rotation}deg)`;
  }

  function updateViewport() {
    const percent = Math.round(scale * 100);
    if (minimapPercentEl && percent !== lastPercent) {
      lastPercent = percent;
      minimapPercentEl.textContent = `${percent}%`;
    }
    if (spreadMode()) {
      setMinimapVisible(false);
      return;
    }
    if (rotation % 180 !== 0) {
      setMinimapVisible(false);
      return;
    }
    if (!minimapEl || !minimapViewportEl) return;
    const size = orientedImageSize(imgEl.naturalWidth, imgEl.naturalHeight, rotation);
    const iw = size.width * scale, ih = size.height * scale;
    if (!iw || !ih || !stageWidth || !stageHeight) {
      setMinimapVisible(false);
      return;
    }
    const overflow = iw > stageWidth + 0.5 || ih > stageHeight + 0.5;
    if (!overflow) {
      setMinimapVisible(false);
      return;
    }
    setMinimapVisible(true);
    const width = Math.min(100, (stageWidth / iw) * 100);
    const height = Math.min(100, (stageHeight / ih) * 100);
    const left = clamp((0.5 - panX / iw) * 100 - width / 2, 0, 100 - width);
    const top = clamp((0.5 - panY / ih) * 100 - height / 2, 0, 100 - height);

    const previous = lastViewport;
    if (
      previous
      && Math.abs(previous.left - left) < 0.06
      && Math.abs(previous.top - top) < 0.06
      && Math.abs(previous.width - width) < 0.06
      && Math.abs(previous.height - height) < 0.06
    ) {
      return;
    }
    if (!minimapWidth || !minimapHeight) measureMinimap();
    if (!minimapWidth || !minimapHeight) return;
    // Cache only after the geometry is usable; otherwise a temporary 0×0
    // minimap would make the next real update look unchanged and be skipped.
    lastViewport = { left, top, width, height };
    // Keep the viewport box at 100% x 100% and move/scale it with one composited
    // transform. Writing left/top/width/height per frame forced layout.
    const x = (left / 100) * minimapWidth;
    const y = (top / 100) * minimapHeight;
    minimapViewportEl.style.transform =
      `translate3d(${x}px, ${y}px, 0) scale(${width / 100}, ${height / 100})`;
  }

  function updateUI() {
    const pannable = canPan();
    if (pannable !== lastPannable) {
      lastPannable = pannable;
      stageEl.classList.toggle('is-pannable', pannable);
    }
    updateViewport();
  }

  function showZoomIndicator() {
    if (!zoomIndicatorEl) return;
    zoomIndicatorEl.textContent = `${Math.round(targetScale * 100)}%`;
    zoomIndicatorEl.classList.add('is-visible');
    clearTimeout(indicatorTimer);
    indicatorTimer = setTimeout(() => zoomIndicatorEl.classList.remove('is-visible'), IDLE_MS);
  }

  function stopAnimation() { if (rafId) cancelAnimationFrame(rafId); rafId = 0; }

  function startAnimation() {
    if (rafId) return;
    lastFrame = performance.now();
    rafId = requestAnimationFrame(tick);
  }

  function tick(now) {
    rafId = 0;
    const dt = clamp((now - lastFrame) / FRAME_MS, 1, 2.5);
    lastFrame = now;
    if (!dragging && (Math.abs(velX) > 0.02 || Math.abs(velY) > 0.02)) {
      targetPanX += velX * dt; targetPanY += velY * dt;
      const hit = clampTargetPan(), decay = Math.pow(0.9, dt);
      if (hit.x) velX = 0;
      if (hit.y) velY = 0;
      velX *= decay; velY *= decay;
    }
    const ease = 1 - Math.pow(0.82, dt);
    scale += (targetScale - scale) * ease;
    panX += (targetPanX - panX) * ease;
    panY += (targetPanY - panY) * ease;
    if (Math.abs(targetScale - scale) < 0.0005) scale = targetScale;
    if (Math.abs(targetPanX - panX) < 0.05) panX = targetPanX;
    if (Math.abs(targetPanY - panY) < 0.05) panY = targetPanY;
    applyTransform(); updateUI();
    const moving = Math.abs(targetScale - scale) > 0.0005 ||
      Math.abs(targetPanX - panX) > 0.05 || Math.abs(targetPanY - panY) > 0.05 ||
      Math.abs(velX) > 0.02 || Math.abs(velY) > 0.02;
    if (moving) rafId = requestAnimationFrame(tick);
    else velX = velY = 0;
  }

  function zoomAt(next, mx = 0, my = 0) {
    const from = targetScale || scale || 1;
    next = clamp(next, minScale(), maxScale());
    if (Math.abs(next - from) < 0.0001) return;
    const ratio = next / from;
    targetPanX = mx - (mx - targetPanX) * ratio;
    targetPanY = my - (my - targetPanY) * ratio;
    targetScale = next;
    clampTargetPan(); updateUI(); startAnimation(); showZoomIndicator();
  }

  function resetToFit(animate = true) {
    computeFitScale();
    targetScale = fitScale; targetPanX = targetPanY = 0; velX = velY = 0;
    lastViewport = null;
    if (animate) { startAnimation(); showZoomIndicator(); return; }
    stopAnimation();
    scale = targetScale; panX = panY = 0;
    applyTransform(); updateUI();
  }

  // Switching single <-> spread must drop the previous layer's transform so a
  // stale zoom can never leak into the other view.
  function syncMode() {
    const mode = spreadMode();
    if (mode === lastSpread) return false;
    lastSpread = mode;
    resetToFit(false);
    return true;
  }

  function toggleZoom100(clientX, clientY) {
    syncMode();
    const rect = stageEl.getBoundingClientRect();
    const mx = Number.isFinite(clientX) ? clientX - rect.left - rect.width / 2 : 0;
    const my = Number.isFinite(clientY) ? clientY - rect.top - rect.height / 2 : 0;
    if (spreadMode()) {
      if (targetScale > SPREAD_MIN * 1.01) {
        targetScale = SPREAD_MIN; targetPanX = targetPanY = 0; velX = velY = 0;
        updateUI(); startAnimation(); showZoomIndicator();
        return;
      }
      zoomAt(SPREAD_DOUBLE_ZOOM, mx, my);
      return;
    }
    if (targetScale > fitScale * 1.01) {
      targetScale = fitScale; targetPanX = targetPanY = 0; velX = velY = 0;
      updateUI(); startAnimation(); showZoomIndicator();
      return;
    }
    const smallSize = orientedImageSize(imgEl.naturalWidth, imgEl.naturalHeight, rotation);
    const small = smallSize.width <= stageWidth && smallSize.height <= stageHeight;
    zoomAt(Math.max(fitScale, small ? 2 : 1), mx, my);
  }

  /**
   * Apply a quarter-turn rotation and re-fit. Pan/zoom are reset because the
   * effective image box changes; the minimap is hidden for 90/270 turns.
   */
  function setRotation(deg) {
    const next = normalizeRotation(deg);
    if (next === rotation) return rotation;
    rotation = next;
    lastViewport = null;
    setMinimapVisible(false);
    resetToFit(false);
    return rotation;
  }

  function onWheel(e) {
    if (!active()) return;
    syncMode();
    const deltaY = e.deltaMode === 1 ? e.deltaY * 32 : (e.deltaMode === 2 ? e.deltaY * 320 : e.deltaY);
    const mode = typeof getWheelMode === 'function' ? getWheelMode() : 'zoom';
    if (mode !== 'zoom' && !e.ctrlKey) {
      e.preventDefault();
      activity();
      if (typeof onWheelPage === 'function') onWheelPage(deltaY);
      return;
    }
    e.preventDefault(); activity();
    const rect = stageEl.getBoundingClientRect();
    const mx = e.clientX - rect.left - rect.width / 2, my = e.clientY - rect.top - rect.height / 2;
    zoomAt(targetScale * Math.exp(-deltaY * 0.0015), mx, my);
  }

  function onDoubleClick(e) {
    if (!spreadMode() || !active() || e.target?.closest?.('button')) return;
    // The single-image path owns dblclick outside spread mode; handle the
    // spread toggle here and keep the two listeners from firing together.
    e.preventDefault();
    e.stopImmediatePropagation();
    toggleZoom100(e.clientX, e.clientY);
    activity();
  }

  function onPointerDown(e) {
    if (e.button !== 0 || !active()) return;
    syncMode();
    if (!canPan()) return;
    e.preventDefault();
    dragging = true; dragId = e.pointerId;
    lastX = e.clientX; lastY = e.clientY; lastT = performance.now(); velX = velY = 0;
    stageEl.classList.add('is-panning');
    stageEl.setPointerCapture?.(e.pointerId);
    activity(); startAnimation();
  }

  function onPointerMove(e) {
    if (!dragging || e.pointerId !== dragId) return;
    const now = performance.now(), dt = Math.max(1, now - lastT);
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY; lastT = now;
    targetPanX += dx; targetPanY += dy;
    clampTargetPan();
    const f = FRAME_MS / dt;
    velX = velX * 0.6 + dx * f * 0.4;
    velY = velY * 0.6 + dy * f * 0.4;
    activity(); startAnimation();
  }

  function endDrag(e) {
    if (!dragging || (e && e.pointerId !== dragId)) return;
    dragging = false; dragId = null;
    stageEl.classList.remove('is-panning');
    if (Math.abs(velX) > 0.02 || Math.abs(velY) > 0.02) startAnimation();
  }

  function moveFromMinimap(e) {
    if (!minimapCanvasEl || spreadMode() || rotation % 180 !== 0) return;
    const size = orientedImageSize(imgEl.naturalWidth, imgEl.naturalHeight, rotation);
    const iw = size.width * scale, ih = size.height * scale;
    const rect = mapRect || minimapCanvasEl.getBoundingClientRect();
    if (!iw || !ih || !rect.width || !rect.height) return;
    const nx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const ny = clamp((e.clientY - rect.top) / rect.height, 0, 1);
    targetPanX = (0.5 - nx) * iw; targetPanY = (0.5 - ny) * ih;
    velX = velY = 0;
    clampTargetPan(); updateUI(); startAnimation(); activity();
  }

  function onMapDown(e) {
    if (e.button !== 0 || !active() || !canPan()) return;
    e.preventDefault();
    mapDragging = true; mapId = e.pointerId;
    // Cache once per drag: pointer moves must not force a layout read.
    mapRect = minimapCanvasEl.getBoundingClientRect();
    minimapCanvasEl.setPointerCapture?.(e.pointerId);
    moveFromMinimap(e);
  }

  function onMapMove(e) { if (mapDragging && e.pointerId === mapId) moveFromMinimap(e); }

  function onMapUp(e) {
    if (mapDragging && (!e || e.pointerId === mapId)) {
      mapDragging = false;
      mapId = null;
      mapRect = null;
    }
  }

  function onWindowResize() {
    measureAll();
    clampTargetPan();
    updateUI();
  }

  function destroy() {
    stopAnimation(); clearTimeout(indicatorTimer);
    stageResizeObserver?.disconnect();
    minimapResizeObserver?.disconnect();
    stageResizeObserver = null;
    minimapResizeObserver = null;
    window.removeEventListener('resize', onWindowResize);
    stageEl.removeEventListener('wheel', onWheel);
    stageEl.removeEventListener('dblclick', onDoubleClick);
    stageEl.removeEventListener('pointerdown', onPointerDown);
    stageEl.removeEventListener('pointermove', onPointerMove);
    stageEl.removeEventListener('pointerup', endDrag);
    stageEl.removeEventListener('pointercancel', endDrag);
    stageEl.removeEventListener('lostpointercapture', endDrag);
    if (minimapCanvasEl) {
      minimapCanvasEl.removeEventListener('pointerdown', onMapDown);
      minimapCanvasEl.removeEventListener('pointermove', onMapMove);
      minimapCanvasEl.removeEventListener('pointerup', onMapUp);
      minimapCanvasEl.removeEventListener('pointercancel', onMapUp);
      minimapCanvasEl.removeEventListener('lostpointercapture', onMapUp);
    }
    stageEl.classList.remove('is-panning', 'is-pannable');
    minimapEl?.classList.remove('is-visible');
    zoomIndicatorEl?.classList.remove('is-visible');
    dragging = false; mapDragging = false; mapRect = null;
    minimapVisible = false;
    lastViewport = null;
  }

  measureAll();

  if (typeof ResizeObserver === 'function') {
    stageResizeObserver = new ResizeObserver(() => {
      measureStage();
      clampTargetPan();
      updateUI();
    });
    stageResizeObserver.observe(stageEl);
    if (minimapCanvasEl) {
      minimapResizeObserver = new ResizeObserver(() => {
        measureMinimap();
        lastViewport = null;
        updateUI();
      });
      minimapResizeObserver.observe(minimapCanvasEl);
    }
  }
  window.addEventListener('resize', onWindowResize, { passive: true });

  stageEl.addEventListener('wheel', onWheel, { passive: false });
  stageEl.addEventListener('dblclick', onDoubleClick);
  stageEl.addEventListener('pointerdown', onPointerDown);
  stageEl.addEventListener('pointermove', onPointerMove);
  stageEl.addEventListener('pointerup', endDrag);
  stageEl.addEventListener('pointercancel', endDrag);
  stageEl.addEventListener('lostpointercapture', endDrag);
  if (minimapCanvasEl) {
    minimapCanvasEl.addEventListener('pointerdown', onMapDown);
    minimapCanvasEl.addEventListener('pointermove', onMapMove);
    minimapCanvasEl.addEventListener('pointerup', onMapUp);
    minimapCanvasEl.addEventListener('pointercancel', onMapUp);
    minimapCanvasEl.addEventListener('lostpointercapture', onMapUp);
  }

  lastSpread = spreadMode();
  resetToFit(false);

  return {
    resetToFit, toggleZoom100, setRotation,
    getRotation: () => rotation,
    hideMinimap: () => setMinimapVisible(false),
    syncImage: () => {
      // Image decode updates naturalWidth/Height and may change the stage after
      // a layout pass; refresh the cached box once here, never per frame.
      measureStage();
      resetToFit(false);
    },
    getScale: () => scale,
    isZoomed: () => targetScale > fitScale * 1.01,
    destroy,
  };
}
