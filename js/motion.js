// Motion: how things get from one state to the next. Every screen rests exactly where the styles put
// it. Nothing here decides what shows, and nothing waits for it: the page's state has already changed
// when a movement starts, so a tap in the middle of one works.
// Only for movement that depends on where things are; the rest is in style.css.
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let quiet = true; // the page appears in place when it opens
export const begin = () => { quiet = false; };
export const calm = () => quiet || reduced.matches;
// Runs `change` without movement if `yes`, for when the browser has already shown its own.
export function still(yes, change) {
  const was = quiet;
  quiet = was || !!yes;
  try { change(); menuMoved(); } finally { quiet = was; }
}

const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)'; // off quickly, then a long settle
const REST = { transform: 'none', opacity: 1 };
const IDENTITY = Object.freeze({ m11: 1, m41: 0, m42: 0 });
export function play(el, frames, options = {}) {
  return !el || calm() ? null : el.animate(frames, { duration: 300, easing: EASE, ...options });
}

// What takes an element to its place. There's one at a time: a new one starts from where the last has
// got to, and measures the place itself with the last one out of the way.
const moves = new WeakMap(); // element → its movement
const cleanups = new WeakMap(); // element → cleanup fn (e.g. restore borderRadius after clipPath anim)
const listMoves = new WeakMap(); // list → Set of children currently animating
const busy = (el) => moves.get(el)?.playState === 'running';
function offset(el) {
  const t = getComputedStyle(el).transform;
  return !t || t === 'none' ? IDENTITY : new DOMMatrix(t);
}
function stop(el) {
  const clean = cleanups.get(el);
  if (clean) { cleanups.delete(el); clean(); }
  const last = moves.get(el);
  if (!last) return;
  last.onfinish = null;
  last.cancel();
  moves.delete(el);
}
export function move(el, frames, options) {
  if (el) stop(el);
  const next = play(el, frames, options);
  if (next) moves.set(el, next);
  return next;
}
function moveInList(list, el, frames, options) {
  const anim = move(el, frames, options);
  if (!anim) return null;
  let set = listMoves.get(list);
  if (!set) { set = new Set(); listMoves.set(list, set); }
  set.add(el);
  anim.onfinish = () => set.delete(el);
  return anim;
}
function stopList(list) {
  const set = listMoves.get(list);
  if (!set) return;
  for (const el of set) stop(el);
  set.clear();
}
export const appear = (el, x = 0, y = 0, options) => move(el, [{ transform: `translate(${x}px, ${y}px)`, opacity: 0 }, REST], options);
// A finger takes hold of something, which stops it. Returns how far from its place that is, for the
// drag to go on from.
export function hold(el) {
  const { m41: x, m42: y } = offset(el);
  stop(el);
  moving.delete(el);
  return { x, y };
}

// ---------- Icons ----------
// A button's icon changes with a small pop. The first one is just there.
export function swapIcon(el, html) {
  const first = !el.firstElementChild;
  el.innerHTML = html;
  if (first) return;
  const now = el.firstElementChild;
  if (now.matches('.spinner')) play(now, [{ opacity: 0 }, { opacity: 1 }], { duration: 200 }); // it's already turning
  else play(now, [{ transform: 'scale(0.5)', opacity: 0 }, REST], { duration: 220 });
}
export function pop(el) {
  play(el, [{ transform: 'scale(0.4)', opacity: 0 }, { transform: 'scale(1.3)', opacity: 1, offset: 0.45 }, REST], { duration: 380, easing: 'ease-out' });
}

// ---------- Lists ----------
const idOf = (li) => li.dataset.id || li.firstElementChild?.dataset.id;
// The rows on screen and their tops. Rows are equally high, so a long list needn't be measured whole.
function onScreen(list) {
  const rows = list.children, out = [];
  if (!rows.length || !list.offsetParent) return out;
  const height = rows[0].offsetHeight || 60;
  for (let i = Math.max(0, Math.floor(-list.getBoundingClientRect().top / height) - 1); i < rows.length; i++) {
    const { top, bottom } = rows[i].getBoundingClientRect();
    if (top > innerHeight) break;
    if (bottom > 0) out.push([rows[i], top]);
  }
  return out;
}
// Rows that stay slide to their new places, and new ones fade in.
export function reflow(list, change) {
  const was = calm() ? [] : onScreen(list);
  const before = new Map(was.map(([li, top]) => [idOf(li), { top, opacity: busy(li) ? getComputedStyle(li).opacity : 1 }]));
  change();
  if (!was.length) return;
  stopList(list);
  const after = onScreen(list);
  for (const [li, top] of after) {
    const from = before.get(idOf(li));
    if (!from) moveInList(list, li, [{ opacity: 0 }, { opacity: 1 }]);
    else if (Math.abs(from.top - top) > 1 || from.opacity < 1) moveInList(list, li, [{ transform: `translateY(${from.top - top}px)`, opacity: from.opacity }, REST]);
  }
}
// Another list altogether: its rows come in one after another.
export function enter(list, x = 0, y = 12) {
  if (calm()) return;
  stopList(list);
  onScreen(list).forEach(([li], i) => moveInList(list, li, [{ transform: `translate(${x}px, ${y}px)`, opacity: 0 }, REST], { delay: Math.min(i, 12) * 18, fill: 'backwards' }));
}
// Something above these came, went or changed size, or they moved sideways.
export function slide(els, change) {
  const was = calm() ? [] : els.filter((el) => el.offsetParent).map((el) => [el, el.getBoundingClientRect()]);
  change();
  if (!was.length) return;
  for (const [el] of was) stop(el);
  // Batch all layout reads before writing animations to avoid interleaved read/write thrashing.
  const measured = [];
  for (const [el, from] of was) {
    if (!el.offsetParent) continue;
    const to = el.getBoundingClientRect(), x = from.left - to.left, y = from.top - to.top;
    if (Math.abs(x) + Math.abs(y) > 1) measured.push([el, x, y]);
  }
  for (const [el, x, y] of measured) move(el, [{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }]);
}

// ---------- The song in the player ----------
// Call it before the song in `card` changes, and what it returns afterwards. The old song leaves the
// way it's going (`dir`: 1 for the next one, -1 for the one before, 0 for any other), from wherever a
// finger dragged it to, and the new one follows right behind it.
export function turnCard(card, dir) {
  const at = offset(card).m41, { opacity } = getComputedStyle(card);
  card.style.transform = card.style.opacity = '';
  if (calm() || !card.offsetParent) return () => {};
  for (const old of card.parentElement.querySelectorAll('.now.old')) old.remove();
  const old = card.cloneNode(true);
  old.classList.add('old');
  old.inert = true;
  Object.assign(old.style, { left: `${card.offsetLeft}px`, top: `${card.offsetTop}px`, width: `${card.offsetWidth}px`, height: `${card.offsetHeight}px` });
  return () => {
    card.after(old);
    const far = (card.offsetWidth + 40) * dir;
    const [out] = dir ? [
      play(old, [{ transform: `translateX(${at}px)`, opacity }, { transform: `translateX(${-far}px)`, opacity: 0.3 }], { duration: 420, fill: 'forwards' }),
      move(card, [{ transform: `translateX(${at + far}px)`, opacity: 0.3 }, REST], { duration: 420 }),
    ] : [
      play(old, [{ transform: `translateX(${at}px)`, opacity }, { transform: 'scale(0.96)', opacity: 0 }], { duration: 120, easing: 'ease-in', fill: 'forwards' }),
      move(card, [{ transform: 'scale(0.96)', opacity: 0 }, REST], { delay: 100, fill: 'backwards' }),
    ];
    out.onfinish = () => old.remove();
  };
}

// Things that change place and size, such as the picture when the queue opens: each grows or shrinks
// from where it was. Text goes by its letters, since its box can wrap differently.
function liveRadius(style, scale) {
  const clipMatch = /round\s+([\d.]+)px/.exec(style.clipPath || '');
  if (clipMatch) return (parseFloat(clipMatch[1]) || 0) * scale;
  return (parseFloat(style.borderTopLeftRadius) || 0) * scale;
}
const look = (el) => { // as it's drawn, so with the scale and radius it has halfway through a movement
  const { left, top, width } = el.getBoundingClientRect(), style = getComputedStyle(el), scale = offset(el).m11;
  return { left, top, size: el.matches('.art') ? width : parseFloat(style.fontSize) * scale, radius: liveRadius(style, scale) };
};
// Uses composited clipPath instead of borderRadius when rounding changes, avoiding per-frame paint.
const placed = (x, y, scale, radius, round) => ({
  transformOrigin: '0 0',
  transform: `translate(${x}px, ${y}px) scale(${scale})`,
  ...(round ? { clipPath: `inset(0 round ${radius / scale}px)` } : {}),
});
function moveRounded(el, frames, options, round) {
  const anim = move(el, frames, options);
  if (anim && round) {
    // Neutralize the element's static border-radius while animating clip-path so shrinking artwork
    // doesn't double-clip against the scaled destination border-radius.
    el.style.borderRadius = '0px';
    const restore = () => { el.style.borderRadius = ''; };
    cleanups.set(el, restore);
    anim.onfinish = () => {
      if (cleanups.get(el) === restore) { cleanups.delete(el); restore(); }
    };
  }
  return anim;
}
export function reshape(els, change) {
  const was = calm() ? [] : els.filter((el) => el.offsetParent).map((el) => [el, look(el)]);
  change();
  if (!was.length) return;
  for (const [el] of was) stop(el);
  // Batch all layout reads before writing animations.
  const measured = [];
  for (const [el, from] of was) {
    if (!el.offsetParent) continue;
    measured.push([el, from, look(el)]);
  }
  for (const [el, from, to] of measured) {
    const round = from.radius > 0 || to.radius > 0;
    moveRounded(el, [placed(from.left - to.left, from.top - to.top, from.size / to.size, from.radius, round), placed(0, 0, 1, to.radius, round)], { duration: 400 }, round);
  }
}

// ---------- Sheets ----------
// Shows or hides a sheet. One that closes is out of use at once, and its content goes when it's out of
// sight. The player comes out of the bar and goes back into it, so it takes a `dock`: { bar, small,
// large }, the bar and the song's picture in each. A sheet beside the list takes `side` instead.
const moving = new Map(); // sheet → whether it's opening or closing
export function present(sheet, open, { dock, side } = {}) {
  const turned = moving.has(sheet);
  if (turned ? moving.get(sheet) === open : open === !sheet.hidden) return;
  // Where it is right now: halfway through the opposite movement, or held by a finger.
  const { opacity } = getComputedStyle(sheet), { m41: x, m42: y } = offset(sheet), hidden = sheet.hidden;
  const large = dock?.large, picture = large && !hidden && !(turned && !moves.has(large)) ? look(large) : null;
  stop(sheet);
  if (large) stop(large);
  moving.delete(sheet);
  sheet.style.transform = '';
  sheet.hidden = false;
  sheet.inert = !open;

  const end = () => {
    stop(sheet);
    moving.delete(sheet);
    if (open) return;
    sheet.hidden = true;
    sheet.inert = false;
    sheet.replaceChildren();
  };
  if (calm()) { end(); return; }

  const bar = dock?.bar.getBoundingClientRect();
  const down = dock ? Math.max(bar.height ? bar.top : innerHeight, open || hidden ? 0 : y) : 40;
  const away = side ? 'translateX(40px)' : `translateY(${down}px)`;
  // Composited clipPath keeps the rounded sheet transition on the GPU instead of repainting borderRadius.
  const corners = dock ? { clipPath: 'inset(0 round 18px 18px 0 0)' } : {}, square = dock ? { clipPath: 'inset(0 round 0px)' } : {};
  const here = hidden ? { transform: away, opacity: 0, ...corners } : { transform: `translate(${x}px, ${y}px)`, opacity, ...(y ? corners : square) };
  const timing = { duration: dock ? (open ? 440 : 360) : open ? 320 : 200, fill: open ? 'none' : 'both' }; // closed, it stays away until it's hidden
  moving.set(sheet, open);
  // Mostly solid, so two screens don't show through each other. The player and the bar only fade into
  // each other where they meet.
  const solid = open ? [{ opacity: 1, offset: 0.35 }] : dock ? [{ opacity: 1, offset: 0.7 }] : [];
  move(sheet, [here, ...solid, open ? { ...REST, ...square } : { transform: away, opacity: 0, ...corners }], timing).onfinish = end;

  // The picture moves inside the sheet, which moves too: with the same timing, the sum is a straight
  // line between its places in the bar and in the player.
  if (!bar?.height || !dock.small || !large) return;
  const small = look(dock.small), full = look(large), sheetTop = sheet.getBoundingClientRect().top;
  if (!full.size) return;
  const aside = offset(large.closest('.now')).m41; // the song may still be sliding in
  const round = full.radius > 0 || small.radius > 0;
  const place = (part) => placed((small.left - (full.left - aside)) * part, (small.top - (full.top - sheetTop) - down) * part,
    1 - (1 - small.size / full.size) * part, full.radius * (1 - part) + small.radius * part, round);
  // From where it's drawn. A player that opens again halfway down is a new one, so there its height tells.
  const from = picture ? placed(picture.left - full.left, picture.top - full.top, picture.size / full.size, picture.radius, round) : place(hidden ? 1 : Math.min(1, y / down));
  moveRounded(large, [from, place(open ? 0 : 1)], timing, round);
}

// The song menu and the ones like it slide up from the bottom and back, or grow into place where
// they're `centered`. However one closes, the page is free at once; `leaving` keeps it in sight.
let menuMoved = () => {}; // handles an opening or closing now, instead of right after the running code
export function slideMenu(menu, centered) {
  let now = null;
  const changed = () => { // before the browser draws it
    const { open } = menu;
    menu.inert = !open; // `showMenu` lifts it earlier, for the focus
    menu.classList.toggle('leaving', !open && !calm());
    const { transform, opacity } = getComputedStyle(menu);
    const from = now && { transform, opacity };
    if (now) { now.onfinish = null; now.cancel(); }
    const away = centered() ? { transform: 'scale(0.96)', opacity: 0 } : { transform: 'translateY(calc(100% + 2px))', opacity: 1 };
    now = play(menu, open ? [from || away, REST] : [from || REST, away], { duration: centered() ? 180 : open ? 340 : 280, fill: 'both' });
    if (now) now.onfinish = () => { menu.classList.remove('leaving'); now.cancel(); now = null; };
  };
  const watch = new MutationObserver(changed);
  watch.observe(menu, { attributeFilter: ['open'] });
  menuMoved = () => { if (watch.takeRecords().length) changed(); };
}
