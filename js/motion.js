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
  try { change(); } finally { quiet = was; }
}

const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)'; // off quickly, then a long settle
const REST = { transform: 'none', opacity: 1 };
export function play(el, frames, options = {}) {
  return !el || calm() ? null : el.animate(frames, { duration: 300, easing: EASE, ...options });
}
export const appear = (el, x = 0, y = 0, options) => play(el, [{ transform: `translate(${x}px, ${y}px)`, opacity: 0 }, REST], options);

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
  const tops = new Map(was.map(([li, top]) => [idOf(li), top]));
  change();
  if (!was.length) return;
  for (const [li, top] of onScreen(list)) {
    const from = tops.get(idOf(li));
    if (from === undefined) play(li, [{ opacity: 0 }, { opacity: 1 }]);
    else if (Math.abs(from - top) > 1) play(li, [{ transform: `translateY(${from - top}px)` }, { transform: 'none' }]);
  }
}
// Another list altogether: its rows come in one after another.
export function enter(list, x = 0, y = 12) {
  if (calm()) return;
  onScreen(list).forEach(([li], i) => appear(li, x, y, { delay: Math.min(i, 12) * 18, fill: 'backwards' }));
}
// Something above these came, went or changed size, or they moved sideways.
export function slide(els, change) {
  const was = calm() ? [] : els.filter((el) => el.offsetParent).map((el) => [el, el.getBoundingClientRect()]);
  change();
  for (const [el, from] of was) {
    if (!el.offsetParent) continue;
    const to = el.getBoundingClientRect(), x = from.left - to.left, y = from.top - to.top;
    if (Math.abs(x) + Math.abs(y) > 1) play(el, [{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }]);
  }
}

// ---------- The song in the player ----------
// Call it before the song in `card` changes, and what it returns afterwards. The old song leaves the
// way it's going (`dir`: 1 for the next one, -1 for the one before, 0 for any other), from wherever a
// finger dragged it to, and the new one follows right behind it.
const turning = new WeakMap(); // card → its movement, which another change of song replaces
export function turnCard(card, dir) {
  const at = new DOMMatrix(getComputedStyle(card).transform).m41, opacity = getComputedStyle(card).opacity;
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
    const [out, follow] = dir ? [
      play(old, [{ transform: `translateX(${at}px)`, opacity }, { transform: `translateX(${-far}px)`, opacity: 0.3 }], { duration: 420, fill: 'forwards' }),
      play(card, [{ transform: `translateX(${at + far}px)`, opacity: 0.3 }, REST], { duration: 420 }),
    ] : [
      play(old, [{ transform: `translateX(${at}px)`, opacity }, { transform: 'scale(0.96)', opacity: 0 }], { duration: 120, easing: 'ease-in', fill: 'forwards' }),
      play(card, [{ transform: 'scale(0.96)', opacity: 0 }, REST], { delay: 100, fill: 'backwards' }),
    ];
    out.onfinish = () => old.remove();
    turning.get(card)?.cancel();
    turning.set(card, follow);
  };
}

// Things that change place and size, such as the picture when the queue opens: each grows or shrinks
// from where it was. Text goes by its letters, since its box can wrap differently.
export function reshape(els, change) {
  const look = (el) => {
    const { left, top, width } = el.getBoundingClientRect(), style = getComputedStyle(el);
    return { left, top, size: el.matches('.art') ? width : parseFloat(style.fontSize), radius: parseFloat(style.borderTopLeftRadius) || 0 };
  };
  const was = calm() ? [] : els.filter((el) => el.offsetParent).map((el) => [el, look(el)]);
  change();
  for (const [el, from] of was) {
    const to = look(el), scale = from.size / to.size;
    play(el, [
      { transformOrigin: '0 0', transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${scale})`, borderRadius: `${from.radius / scale}px` },
      { transformOrigin: '0 0', transform: 'none', borderRadius: `${to.radius}px` },
    ], { duration: 400 });
  }
}

// ---------- Sheets ----------
// Shows or hides a sheet. One that closes is out of use at once, and its content goes when it's out of
// sight. The player comes out of the bar and goes back into it, so it takes a `dock`: { bar, small,
// large }, the bar and the song's picture in each. A sheet beside the list takes `side` instead.
const moving = new Map(); // sheet → { open, all: its animations }
export function present(sheet, open, { dock, side } = {}) {
  const now = moving.get(sheet);
  if (now ? now.open === open : open === !sheet.hidden) return;
  // Where it is right now: halfway through the opposite movement, or held by a finger.
  const { transform, opacity } = getComputedStyle(sheet);
  const y = sheet.hidden ? null : new DOMMatrix(transform).m42;
  now?.all.forEach((a) => { a.onfinish = null; a.cancel(); });
  moving.delete(sheet);
  sheet.style.transform = '';
  sheet.hidden = false;
  sheet.inert = !open;

  const end = () => {
    next.all.forEach((a) => a.cancel());
    moving.delete(sheet);
    if (open) return;
    sheet.hidden = true;
    sheet.inert = false;
    sheet.replaceChildren();
  };
  const next = { open, all: [] };
  if (calm()) { end(); return; }

  const bar = dock?.bar.getBoundingClientRect();
  const down = dock ? Math.max(bar.height ? bar.top : innerHeight, open ? 0 : y) : 40;
  const away = side ? 'translateX(40px)' : `translateY(${down}px)`;
  const corners = dock ? { borderRadius: '18px 18px 0 0' } : {}, square = dock ? { borderRadius: '0' } : {};
  const here = y === null ? { transform: away, opacity: 0, ...corners } : { transform: `translateY(${y}px)`, opacity, ...(y ? corners : square) };
  const timing = { duration: dock ? (open ? 440 : 360) : open ? 320 : 200, fill: 'both' };
  const add = (el, frames) => { const a = play(el, frames, timing); next.all.push(a); return a; };
  moving.set(sheet, next);
  // Mostly solid, so two screens don't show through each other. The player and the bar only fade into
  // each other where they meet.
  const solid = open ? [{ opacity: 1, offset: 0.35 }] : dock ? [{ opacity: 1, offset: 0.7 }] : [];
  const main = add(sheet, open ? [here, ...solid, { ...REST, ...square }] : [here, ...solid, { transform: away, opacity: 0, ...corners }]);
  main.onfinish = end;

  // The picture moves inside the sheet, which moves too: with the same timing, the sum is a straight
  // line between its places in the bar and in the player.
  if (!bar?.height || !dock.small || !dock.large) return;
  const sheetTop = sheet.getBoundingClientRect().top, small = dock.small.getBoundingClientRect(), large = dock.large.getBoundingClientRect();
  if (!large.width) return;
  const scale = small.width / large.width;
  const radius = (el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
  const place = (part) => {
    const s = 1 - (1 - scale) * part;
    return { transformOrigin: '0 0', transform: `translate(${(small.left - large.left) * part}px, ${(small.top - (large.top - sheetTop) - down) * part}px) scale(${s})`,
      borderRadius: `${(radius(dock.large) * (1 - part) + radius(dock.small) * part) / s}px` };
  };
  const part = now ? Math.min(1, y / down) : open ? 1 : 0; // a sheet dragged by a finger still has its picture in place
  add(dock.large, [place(part), place(open ? 0 : 1)]);
}

// The song menu and the ones like it slide up from the bottom and back, or grow into place where
// they're `centered`. However one closes, the page is free at once; `leaving` keeps it in sight.
export function slideMenu(menu, centered) {
  let now = null;
  new MutationObserver(() => { // before the browser draws the change
    const { open } = menu;
    menu.classList.toggle('leaving', !open && !calm());
    const { transform, opacity } = getComputedStyle(menu);
    const from = now && { transform, opacity };
    if (now) { now.onfinish = null; now.cancel(); }
    const away = centered() ? { transform: 'scale(0.96)', opacity: 0 } : { transform: 'translateY(calc(100% + 2px))', opacity: 1 };
    now = play(menu, open ? [from || away, REST] : [from || REST, away], { duration: centered() ? 180 : open ? 340 : 280, fill: 'both' });
    if (now) now.onfinish = () => { menu.classList.remove('leaving'); now.cancel(); now = null; };
  }).observe(menu, { attributeFilter: ['open'] });
}
