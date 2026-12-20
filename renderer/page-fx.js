// GPU-only page transitions. Every animated property is transform or opacity.
// Temporary layers use position:fixed, so snapshot rects stay aligned to the viewport.
const FX_Z = 2400;
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
export const ANIM_STYLES = { book: '仿真翻页', slide: '丝滑推拉', fade: '暗房淡融' };

const px = (v) => `${Math.round(Number(v) || 0)}px`;
const rectOf = (r = {}) => ({ left: Number(r.left ?? r.x ?? 0), top: Number(r.top ?? r.y ?? 0), width: Number(r.width ?? 0), height: Number(r.height ?? 0) });
function run(el, frames, timing) {
  if (!el || typeof el.animate !== 'function') return null;
  try { return el.animate(frames, { fill: 'both', ...timing }); } catch { return null; }
}
function makeLayer(root, rect, className) {
  const b = rectOf(rect);
  const layer = document.createElement('div');
  layer.className = `page-fx-layer ${className}`;
  layer.style.cssText = `position:fixed;left:${px(b.left)};top:${px(b.top)};width:${px(b.width)};height:${px(b.height)};margin:0;padding:0;box-sizing:border-box;overflow:hidden;pointer-events:none;z-index:${FX_Z};transform-style:preserve-3d;backface-visibility:hidden;will-change:transform,opacity`;
  root.appendChild(layer);
  return layer;
}
function paint(el, src, blankFallback = false) {
  if (src) {
    el.style.background = `url(${JSON.stringify(String(src))}) center/contain no-repeat transparent`;
  } else if (blankFallback) {
    el.style.background = 'linear-gradient(135deg, rgba(28,30,35,0.94), rgba(16,18,22,0.96))';
  } else {
    el.style.background = 'transparent';
  }
}
function makeFace(parent, src, backside = false) {
  const face = document.createElement('div');
  face.style.cssText = 'position:absolute;inset:0;backface-visibility:hidden;-webkit-backface-visibility:hidden;transform-style:preserve-3d;'
    + `transform:${backside ? 'rotateY(180deg)' : 'translateZ(0.1px)'}`;
  paint(face, src, backside);
  parent.appendChild(face);
  return face;
}
function makeShade(parent, dir) {
  const shade = document.createElement('div');
  shade.style.cssText = 'position:absolute;inset:0;pointer-events:none;'
    + `background:linear-gradient(${dir > 0 ? 'to right' : 'to left'},rgba(0,0,0,.58),transparent 64%)`;
  parent.appendChild(shade);
  return shade;
}
function snapshotsOf(a) {
  const seen = new Set();
  const out = [];
  for (const s of [a.prevSingle, a.prevLeft, a.prevRight]) {
    if (!s?.src || !s.rect) continue;
    const b = rectOf(s.rect);
    const key = `${s.src}|${b.left}|${b.top}|${b.width}|${b.height}`;
    if (!seen.has(key)) { seen.add(key); out.push(s); }
  }
  return out;
}

export function createPageFxController(stageEl) {
  let activeLayer = null;
  let activeAnims = [];
  let sequence = 0;
  const dispose = () => {
    activeAnims.forEach((a) => { try { a.cancel(); } catch { /* ignored */ } });
    activeAnims = [];
    activeLayer?.remove();
    activeLayer = null;
  };
  const cancel = () => { sequence += 1; dispose(); };
  const settle = (token) => {
    if (token !== sequence) return;
    sequence += 1;
    dispose();
  };
  const begin = () => {
    cancel();
    const token = sequence;
    const root = document.createElement('div');
    root.className = 'page-fx-root';
    root.style.cssText = `position:fixed;inset:0;z-index:${FX_Z};overflow:visible;pointer-events:none`;
    (stageEl?.isConnected ? stageEl : document.body).appendChild(root);
    activeLayer = root;
    return { token, root };
  };
  const finishAfter = (token) => {
    Promise.allSettled(activeAnims.slice().map((a) => a.finished)).then(() => settle(token));
  };
  const playTurn = (opts = {}) => {
    const {
      style = 'book', dir = 1, spread = false, readingDirection = 'ltr',
      prevSingle = null, nextSingle = null, prevLeft = null, prevRight = null,
      nextLeft = null, nextRight = null, targetEls = [],
    } = opts;
    const visualDir = readingDirection === 'rtl' ? -dir : dir;
    if (!visualDir) return;
    const { token, root } = begin();
    const track = (a) => { if (a) activeAnims.push(a); };
    const animateTargets = (frames, timing) => {
      for (const el of Array.isArray(targetEls) ? targetEls : []) track(run(el, frames, timing));
    };
    if (style === 'book') {
      const oldRight = prevRight || prevSingle, oldLeft = prevLeft || prevSingle;
      const leafTurn = (anchor, backSrc, angle) => {
        const leaf = makeLayer(root, anchor.rect, 'flip-leaf');
        leaf.style.overflow = 'visible';
        leaf.style.transformOrigin = angle < 0 ? 'left center' : 'right center';
        makeFace(leaf, anchor.src, false);
        makeFace(leaf, backSrc || '', true);
        const shade = makeShade(leaf, angle < 0 ? 1 : -1);
        track(run(leaf, [
          { transform: 'perspective(2000px) rotateY(0deg)' },
          { transform: `perspective(2000px) rotateY(${angle}deg)` },
        ], { duration: 420, easing: EASE }));
        track(run(shade, [{ opacity: 0 }, { opacity: 0.4, offset: 0.5 }, { opacity: 0.08 }],
          { duration: 420, easing: 'linear' }));
      };

      if (spread && visualDir > 0 && oldRight?.src) {
        leafTurn(oldRight, nextLeft?.src, -180);
      } else if (spread && visualDir < 0 && oldLeft?.src) {
        leafTurn(oldLeft, (nextRight || nextSingle)?.src, 180);
      } else {
        const old = visualDir > 0 ? (prevRight || prevSingle || prevLeft) : (prevLeft || prevSingle || prevRight);
        if (old?.src) {
          const sheet = makeLayer(root, old.rect, 'flip-sheet');
          sheet.style.transformOrigin = visualDir > 0 ? 'left center' : 'right center';
          paint(sheet, old.src);
          const crease = makeShade(sheet, visualDir);
          const angle = visualDir > 0 ? -84 : 84;
          track(run(sheet, [
            { transform: 'perspective(1800px) rotateY(0deg)', opacity: 1 },
            { transform: `perspective(1800px) rotateY(${angle}deg)`, opacity: 0.72 },
          ], { duration: 360, easing: EASE }));
          track(run(crease, [{ opacity: 0.06 }, { opacity: 0.38 }], { duration: 360, easing: 'linear' }));
        }
        const shift = visualDir > 0 ? 18 : -18;
        animateTargets([
          { transform: `scale(0.965) translateX(${shift}px)`, opacity: 0.82 },
          { transform: 'scale(1) translateX(0)', opacity: 1 },
        ], { duration: 360, easing: EASE });
      }
      finishAfter(token);
      return;
    }

    const snapshots = snapshotsOf({ prevSingle, prevLeft, prevRight });
    if (style === 'slide') {
      for (const snap of snapshots) {
        const layer = makeLayer(root, snap.rect, 'page-fx-snapshot');
        paint(layer, snap.src);
        track(run(layer, [
          { transform: 'translate3d(0, 0, 0)', opacity: 1 },
          { transform: `translate3d(${-visualDir * 36}%, 0, 0)`, opacity: 0 },
        ], { duration: 260, easing: EASE }));
      }
      animateTargets([
        { transform: `translate3d(${visualDir * 24}px, 0, 0)`, opacity: 0 },
        { transform: 'translate3d(0, 0, 0)', opacity: 1 },
      ], { duration: 260, easing: EASE });
    } else {
      for (const snap of snapshots) {
        const layer = makeLayer(root, snap.rect, 'page-fx-snapshot');
        paint(layer, snap.src);
        track(run(layer, [
          { transform: 'scale(1)', opacity: 1 },
          { transform: 'scale(1.015)', opacity: 0 },
        ], { duration: 250, easing: 'ease-out' }));
      }
      animateTargets([
        { transform: 'scale(0.992)', opacity: 0.2 },
        { transform: 'scale(1)', opacity: 1 },
      ], { duration: 250, easing: 'ease-out' });
    }
    finishAfter(token);
  };

  return { playTurn, cancel };
}

let enterSequence = 0;
let enterAnims = [];
let enterLayer = null;
const disposeEnter = () => {
  enterAnims.forEach((a) => { try { a.cancel(); } catch { /* ignored */ } });
  enterAnims = [];
  enterLayer?.remove();
  enterLayer = null;
};
export function playCollectionEnter({ galleryEl, originRect = null, coverSrc = '', style = 'book' } = {}) {
  if (!galleryEl) return;
  enterSequence += 1;
  const token = enterSequence;
  disposeEnter();
  const track = (a) => { if (a) enterAnims.push(a); };

  // Keep the gallery container transition transform-lightweight (no 3D perspective
  // over backdrop-filter + hundreds of cards) so entering large folders stays 120fps.
  if (style === 'book') {
    if (originRect && coverSrc) {
      const origin = rectOf(originRect);
      const ratio = origin.height > 0 ? origin.width / origin.height : 0.75;
      const targetH = Math.min(window.innerHeight * 0.56, 460);
      const targetW = Math.min(window.innerWidth * 0.36, targetH * ratio);
      const targetLeft = (window.innerWidth - targetW) / 2;
      const targetTop = (window.innerHeight - targetH) / 2;
      const sx = targetW ? origin.width / targetW : 0.5;
      const sy = targetH ? origin.height / targetH : 0.5;

      const ghost = document.createElement('div');
      ghost.className = 'page-fx-cover-ghost';
      ghost.style.cssText = `position:fixed;left:${px(targetLeft)};top:${px(targetTop)};width:${px(targetW)};height:${px(targetH)};transform-origin:0 0;border-radius:12px;overflow:hidden;pointer-events:none;z-index:${FX_Z + 1};will-change:transform,opacity`;
      const cover = document.createElement('div');
      cover.style.cssText = 'position:absolute;inset:0;transform-origin:left center;'
        + `background:url(${JSON.stringify(String(coverSrc))}) center/cover no-repeat #17130f`;
      ghost.appendChild(cover);
      document.body.appendChild(ghost);
      enterLayer = ghost;

      track(run(ghost, [
        { transform: `translate3d(${origin.left - targetLeft}px, ${origin.top - targetTop}px, 0) scale(${sx}, ${sy})`, opacity: 1 },
        { transform: 'translate3d(0, 0, 0) scale(1, 1)', opacity: 0.96, offset: 0.55 },
        { transform: 'translate3d(-18px, 0, 0) scale(1.02, 1.02)', opacity: 0 },
      ], { duration: 280, easing: EASE }));
      track(run(cover, [
        { transform: 'perspective(1200px) rotateY(0deg)' },
        { transform: 'perspective(1200px) rotateY(-76deg)' },
      ], { duration: 280, easing: EASE }));
    }
    track(run(galleryEl, [
      { opacity: 0, transform: 'translate3d(0, 10px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 260, easing: EASE }));
  } else if (style === 'slide') {
    track(run(galleryEl, [
      { opacity: 0.25, transform: 'translate3d(0, 18px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 240, easing: EASE }));
  } else {
    track(run(galleryEl, [
      { opacity: 0 },
      { opacity: 1 },
    ], { duration: 220, easing: 'ease-out' }));
  }

  Promise.allSettled(enterAnims.slice().map((a) => a.finished)).then(() => {
    if (token !== enterSequence) return;
    enterSequence += 1;
    disposeEnter();
  });
}
