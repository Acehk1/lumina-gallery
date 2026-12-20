/**
 * Lumina Gallery — pure showcase-shelf model helpers.
 *
 * These functions intentionally have no DOM, localStorage, or Electron bridge
 * dependencies, so `renderer/app.js` and Node's built-in test runner can use the
 * exact same implementation. Keeping them in `renderer/` also means the
 * electron-builder `renderer/**\/*` glob already packages them.
 */

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Supported showcase-shelf sort modes. */
export const SHELF_SORTS = Object.freeze(['custom', 'recent', 'name', 'count']);

/** Return the last path segment for both Windows and POSIX separators. */
export const basename = (filePath = '') => (
  String(filePath).split(/[\\/]/).filter(Boolean).pop() || filePath
);

/** True when a URL points at an animated GIF that must never be thumbnailed. */
export function isAnimatedGif(url) {
  return /\.gif(?:[?#]|$)/i.test(String(url || ''));
}

/**
 * Ask the main process for its persistent WebP thumbnail. Only signed
 * lumina:// image URLs are candidates; GIFs must keep their animation and are
 * always streamed untouched. The viewer / export / share paths never call this
 * helper, so they keep using the original `image.url`.
 */
export function toThumbProtocolUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !/^lumina:/i.test(rawUrl)) return rawUrl;
  if (isAnimatedGif(rawUrl)) return rawUrl;
  if (/[?&]thumb=1(?:&|$)/.test(rawUrl)) return rawUrl;
  return `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}thumb=1`;
}

/** Human label for a shelf entry, falling back to its folder name. */
export function shelfItemLabel(item) {
  return String(item?.label || basename(item?.path || ''));
}

/** Case-insensitive search across the label, folder name, and full path. */
export function shelfItemMatchesQuery(item, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return true;
  const label = shelfItemLabel(item).toLowerCase();
  const rawPath = String(item?.path || '');
  const path = rawPath.toLowerCase();
  const tail = basename(rawPath).toLowerCase();
  return label.includes(needle) || tail.includes(needle) || path.includes(needle);
}

/**
 * Last-viewed timestamp from progress/recent, falling back to the moment the
 * folder was added to the shelf. Missing or malformed values become 0.
 */
export function shelfLastViewedAt(item, recent = [], progress = {}) {
  const savedAt = Number(progress?.[item?.path]?.at);
  const recentEntry = Array.isArray(recent)
    ? recent.find((entry) => entry?.path === item?.path)
    : null;
  const recentAt = Number(recentEntry?.at);
  const viewedAt = Math.max(
    Number.isFinite(savedAt) ? savedAt : 0,
    Number.isFinite(recentAt) ? recentAt : 0,
  );
  if (viewedAt > 0) return viewedAt;
  const addedAt = Number(item?.addedAt);
  return Number.isFinite(addedAt) ? addedAt : 0;
}

/**
 * Filter by keyword and apply one of the four shelf sorts.
 * `custom` keeps the persisted manual order; ties always fall back to that
 * order so sorting is deterministic and stable.
 */
export function filterAndSortShelf(items, { query = '', sort = 'custom', recent = [], progress = {} } = {}) {
  const source = Array.isArray(items) ? items : [];
  const indexed = [];
  source.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    if (!shelfItemMatchesQuery(item, query)) return;
    indexed.push({ item, index });
  });

  if (sort === 'name' || sort === 'count') {
    indexed.sort((a, b) => {
      if (sort === 'count') {
        const countDelta = (Number(b.item.count) || 0) - (Number(a.item.count) || 0);
        if (countDelta) return countDelta;
      }
      return collator.compare(shelfItemLabel(a.item), shelfItemLabel(b.item))
        || collator.compare(String(a.item.path || ''), String(b.item.path || ''))
        || a.index - b.index;
    });
  } else if (sort === 'recent') {
    indexed.sort((a, b) => (
      shelfLastViewedAt(b.item, recent, progress)
      - shelfLastViewedAt(a.item, recent, progress)
      || a.index - b.index
    ));
  }

  return indexed.map((entry) => entry.item);
}

/** Dragging/keyboard reordering is only meaningful in the manual, unfiltered view. */
export function canReorderShelf(sort, query) {
  return sort === 'custom' && !String(query || '').trim();
}

/**
 * Move `sourcePath` before/after `targetPath`. Returns a new array, or null when
 * the move is impossible (missing paths, same item). The input is never mutated.
 */
export function reorderShelfItems(items, sourcePath, targetPath, position = 'before') {
  const list = Array.isArray(items) ? items.slice() : [];
  if (!sourcePath || !targetPath || sourcePath === targetPath) return null;
  const from = list.findIndex((item) => item?.path === sourcePath);
  if (from < 0) return null;
  const targetIndex = list.findIndex((item) => item?.path === targetPath);
  if (targetIndex < 0) return null;
  const [moved] = list.splice(from, 1);
  const insertAt = list.findIndex((item) => item?.path === targetPath)
    + (position === 'after' ? 1 : 0);
  list.splice(insertAt, 0, moved);
  return list;
}

/**
 * Move an item by a signed offset (Alt+Arrow keyboard reordering). Returns null
 * at the boundaries or for invalid input, so callers can skip a re-render.
 */
export function moveShelfItemByOffset(items, sourcePath, offset) {
  const list = Array.isArray(items) ? items.slice() : [];
  const step = Number.isInteger(offset) ? offset : 0;
  if (!step) return null;
  const from = list.findIndex((item) => item?.path === sourcePath);
  if (from < 0) return null;
  const to = Math.max(0, Math.min(list.length - 1, from + step));
  if (to === from) return null;
  const [moved] = list.splice(from, 1);
  list.splice(to, 0, moved);
  return list;
}
