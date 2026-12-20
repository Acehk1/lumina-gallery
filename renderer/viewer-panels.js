const BYTE_UNITS = ['B', 'KB', 'MB', 'GB'];

/** Format a non-negative byte count using binary units. */
export function formatBytes(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size < 0) return '—';
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1);
  return `${rounded} ${BYTE_UNITS[unit]}`;
}

/** Format a timestamp as local date and time (YYYY-MM-DD HH:mm:ss). */
export function formatDate(ms) {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (value) => String(value).padStart(2, '0');
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return `${day} ${time}`;
}

/** Create a silent LRU-backed image preloader. */
export function createPreloader(limit = 14) {
  const parsedLimit = Number(limit);
  const maxSize = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.max(1, Math.floor(parsedLimit))
    : 14;
  const cache = new Map();
  function preload(urls = []) {
    const list = typeof urls === 'string' ? [urls] : urls;
    if (!list || typeof list[Symbol.iterator] !== 'function') return;
    for (const url of list) {
      if (typeof url !== 'string' || !url) continue;
      let image = cache.get(url);
      if (image) {
        cache.delete(url); // Refresh recency on cache hits.
      } else {
        image = new Image();
        image.decoding = 'async';
        image.src = url;
        // Decode in the background while the image is still cached off-screen,
        // so swapping in a large original does not stall the main thread.
        try { image.decode?.().catch(() => {}); } catch { /* decode is best-effort */ }
      }
      cache.set(url, image);
      while (cache.size > maxSize) {
        cache.delete(cache.keys().next().value);
      }
    }
  }

  return { preload, has: (url) => cache.has(url) };
}

/**
 * Resolve the two physical spread slots for the current image. A cover is
 * standalone, followed by 1-2, 3-4...; RTL puts the earlier page on the
 * right. stepPrev/stepNext are navigation targets (-1 and images.length
 * mean there is no previous/next spread).
 */
export function computeSpreadIndices(images, index, { coverSingle = false, direction = 'ltr' } = {}) {
  const list = Array.isArray(images) ? images : [];
  const total = list.length;
  if (!total) {
    return { primaryIndex: 0, leftIndex: null, rightIndex: null, stepPrev: -1, stepNext: 0 };
  }

  const numericIndex = Number(index);
  const primaryIndex = Math.max(
    0,
    Math.min(total - 1, Number.isFinite(numericIndex) ? Math.trunc(numericIndex) : 0),
  );

  let anchor;
  if (coverSingle && primaryIndex === 0) {
    anchor = 0;
  } else if (coverSingle) {
    anchor = 1 + Math.floor((primaryIndex - 1) / 2) * 2;
  } else {
    anchor = primaryIndex - (primaryIndex % 2);
  }

  const end = Math.min(total - 1, anchor + 1);
  const isSingle = (coverSingle && anchor === 0) || anchor === end;
  let leftIndex = null;
  let rightIndex = null;

  if (isSingle) {
    // The centered standalone page occupies the right slot by convention.
    rightIndex = anchor;
  } else if (direction === 'rtl') {
    leftIndex = end;
    rightIndex = anchor;
  } else {
    leftIndex = anchor;
    rightIndex = end;
  }

  return {
    primaryIndex,
    leftIndex,
    rightIndex,
    stepPrev: anchor - 1,
    stepNext: (isSingle ? anchor : end) + 1,
  };
}

/**
 * Pick a random page other than the current one. The offset trick avoids a
 * retry loop and stays uniform across the remaining total - 1 pages.
 */
export function pickRandomIndex(total, currentIndex, random = Math.random) {
  const count = Math.max(0, Math.trunc(Number(total) || 0));
  if (count <= 1) return 0;
  const current = Math.max(0, Math.min(count - 1, Math.trunc(Number(currentIndex) || 0)));
  const draw = typeof random === 'function' ? Number(random()) : Math.random();
  const safeDraw = Number.isFinite(draw) ? Math.max(0, Math.min(0.999999999, draw)) : 0;
  const offset = Math.floor(safeDraw * (count - 1));
  return offset >= current ? offset + 1 : offset;
}

/**
 * Pick a different spread anchor. Every anchor maps to one visible spread, so
 * choosing an anchor (not just any page) guarantees a visible page change.
 */
export function pickRandomSpreadIndex(images, currentIndex, options = {}, random = Math.random) {
  const list = Array.isArray(images) ? images : [];
  if (list.length <= 1) return 0;
  const anchors = [];
  const seen = new Set();
  for (let index = 0; index < list.length; index += 1) {
    const spread = computeSpreadIndices(list, index, options);
    const anchor = spread.leftIndex === null ? spread.rightIndex : spread.leftIndex;
    if (anchor === null || anchor === undefined || seen.has(anchor)) continue;
    seen.add(anchor);
    anchors.push(anchor);
  }
  const current = Math.max(0, Math.min(list.length - 1, Math.trunc(Number(currentIndex) || 0)));
  const currentSpread = computeSpreadIndices(list, current, options);
  const currentAnchor = currentSpread.leftIndex === null
    ? currentSpread.rightIndex
    : currentSpread.leftIndex;
  const candidates = anchors.filter((anchor) => anchor !== currentAnchor);
  if (!candidates.length) return currentAnchor;
  const draw = typeof random === 'function' ? Number(random()) : Math.random();
  const safeDraw = Number.isFinite(draw) ? Math.max(0, Math.min(0.999999999, draw)) : 0;
  return candidates[Math.floor(safeDraw * candidates.length)];
}

/** Create the filmstrip view. Rebuild only when thumbnails/labels change. */
export function createFilmstripController({
  trackEl, indexEl, onSelect, resolveThumb = null, isVisible = null,
} = {}) {
  const events = new AbortController();
  let images = [];
  let itemButtons = [];
  let lastActive = -1;
  let renderedOnce = false;
  let renderedSources = [];
  let renderedLabels = [];
  let scrollFrame = 0;
  let pendingScrollIndex = -1;
  let lastScrollAt = 0;

  const sourceOf = (image) => {
    if (typeof image === 'string') return image;
    let resolved = '';
    if (typeof resolveThumb === 'function') {
      try { resolved = resolveThumb(image) || ''; } catch { resolved = ''; }
    }
    return resolved || image?.thumbUrl || image?.thumbnail || image?.url || '';
  };
  const labelOf = (image) => (
    typeof image === 'string' ? '' : image?.name || image?.filename || ''
  );

  // Compare the previous render without JSON.stringify (which allocated a big
  // string on every single page turn).
  function itemsUnchanged() {
    if (!renderedOnce || images.length !== renderedSources.length) return false;
    for (let index = 0; index < images.length; index += 1) {
      if (sourceOf(images[index]) !== renderedSources[index]) return false;
      if (labelOf(images[index]) !== renderedLabels[index]) return false;
    }
    return true;
  }

  function scrollToActive(index) {
    if (!trackEl) return;
    if (index < 0) {
      pendingScrollIndex = -1;
      return;
    }
    pendingScrollIndex = index;
    if (scrollFrame) return;
    // Coalesce multiple page turns in one frame. A burst of navigation uses
    // instant positioning instead of stacking competing smooth-scroll animations.
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      const button = itemButtons[pendingScrollIndex];
      if (!button || !trackEl) return;
      const visible = typeof isVisible === 'function'
        ? isVisible()
        : trackEl.offsetParent !== null;
      if (!visible) return;
      const now = performance.now();
      const behavior = now - lastScrollAt < 420 ? 'auto' : 'smooth';
      lastScrollAt = now;
      const left = Math.max(
        0,
        button.offsetLeft - (trackEl.clientWidth - button.offsetWidth) / 2,
      );
      try {
        trackEl.scrollTo({ left, behavior });
      } catch {
        trackEl.scrollLeft = left;
      }
    });
  }

  function setActive(activeIndex, total) {
    const count = Math.max(0, Number(total) || 0);
    const active = Number.isInteger(activeIndex) && activeIndex >= 0 && activeIndex < count
      ? activeIndex
      : -1;

    if (trackEl && lastActive !== active) {
      // O(1): only the previously active and the newly active thumbnails.
      if (lastActive >= 0) itemButtons[lastActive]?.classList.remove('is-active');
      if (active >= 0) itemButtons[active]?.classList.add('is-active');
      lastActive = active;
      scrollToActive(active);
    }
    if (indexEl) {
      indexEl.textContent = count > 0 ? `${active + 1} / ${count}` : '0 / 0';
    }
  }

  function render(list = [], activeIndex = 0) {
    images = Array.isArray(list) ? list : [];

    if (!itemsUnchanged()) {
      renderedOnce = true;
      renderedSources = images.map((image) => sourceOf(image));
      renderedLabels = images.map((image) => labelOf(image));
      itemButtons = [];
      lastActive = -1;

      if (trackEl) {
        const fragment = document.createDocumentFragment();

        images.forEach((image, index) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'filmstrip-item';
          button.dataset.index = String(index);

          const label = labelOf(image);
          button.title = label;
          button.setAttribute('aria-label', label || `第 ${index + 1} 张`);

          const thumb = document.createElement('img');
          thumb.loading = 'lazy';
          thumb.decoding = 'async';
          thumb.alt = '';
          const source = sourceOf(image);
          if (source) thumb.src = source;

          button.append(thumb);
          fragment.append(button);
          itemButtons.push(button);
        });

        if (!images.length) {
          const empty = document.createElement('div');
          empty.className = 'filmstrip-empty';
          empty.textContent = '暂无照片';
          fragment.append(empty);
        }
        trackEl.replaceChildren(fragment);
      }
    }
    setActive(activeIndex, images.length);
  }

  trackEl?.addEventListener('click', (event) => {
    const item = event.target?.closest?.('.filmstrip-item');
    if (!item || !trackEl.contains(item)) return;

    const index = Number(item.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= images.length) return;
    onSelect?.(index, images[index]);
  }, { signal: events.signal });

  // Mouse-wheel over a horizontal strip should scroll it, not the page.
  trackEl?.addEventListener('wheel', (event) => {
    if (!trackEl || trackEl.scrollWidth <= trackEl.clientWidth) return;
    const deltaY = event.deltaMode === 1
      ? event.deltaY * 32
      : (event.deltaMode === 2 ? event.deltaY * 320 : event.deltaY);
    if (!deltaY) return;
    event.preventDefault();
    trackEl.scrollLeft += deltaY;
  }, { passive: false, signal: events.signal });

  function destroy() {
    events.abort();
    if (scrollFrame) cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
    pendingScrollIndex = -1;
    itemButtons = [];
    lastActive = -1;
    renderedOnce = false;
  }

  return { render, setActive, destroy };
}
