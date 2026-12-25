// Gestures: pulling the song list down to reload it, swiping the full player to change song or
// close it, and dragging songs around in the queue. Knows the elements involved, not what the actions do.
import { hold, move, reflow } from './motion.js';

// Swipe the song left for the next one and right for the previous one, or pull the player down to
// close it. The first few pixels decide between a swipe and ordinary scrolling, because iOS only
// lets a page take a touch over before it starts to scroll.
export function swipePlayer(sheet, { active, closable, next, previous, close }) {
  let s = null;
  const card = () => sheet.querySelector('.now');

  // Lets go of it: it goes back to its place.
  function settle(el) {
    const { transform, opacity } = el?.style || {};
    if (!transform) return;
    el.style.transform = el.style.opacity = '';
    move(el, [{ transform, opacity: opacity || 1 }, { transform: 'none', opacity: 1 }]);
  }
  // The player can close or move beside the list while a finger is on it.
  const gone = () => !active() || !card() || (s.axis === 'y' && !closable());
  function cancel() {
    if (s?.axis) settle(s.axis === 'x' ? card() : sheet);
    s = null;
  }

  sheet.addEventListener('touchstart', (e) => {
    if (s) { cancel(); return; }
    if (!active() || e.touches.length !== 1 || e.target.closest('input, .grip')) return;
    const { clientX: x, clientY: y } = e.touches[0];
    const atEdge = x < 20 || x > innerWidth - 20; // the browser's own back and forward swipes
    s = { x, y, dx: 0, dy: 0, axis: null, top: closable() && sheet.scrollTop <= 0 && !(e.target.closest('.queue')?.scrollTop > 0), side: !atEdge && !!e.target.closest('.now'), trail: [] };
    // On the element touched, not the player: a new song can replace it under the finger, and its
    // events no longer reach the player then.
    const at = e.target, stop = new AbortController(), { signal } = stop;
    at.addEventListener('touchmove', moved, { passive: false, signal });
    at.addEventListener('touchend', (end) => { stop.abort(); lifted(end); }, { signal });
    at.addEventListener('touchcancel', () => { stop.abort(); cancel(); }, { signal });
  }, { passive: true });
  // iOS decides at the start of a touch whether the page may stop the scroll, so this has to be here already.
  sheet.addEventListener('touchmove', () => {}, { passive: false });

  function moved(e) {
    if (!s) return;
    if (gone()) { cancel(); return; }
    const { clientX, clientY } = e.touches[0];
    const dx = clientX - s.x, dy = clientY - s.y;
    if (!s.axis) {
      if (Math.hypot(dx, dy) < 4) return;
      if (s.side && Math.abs(dx) > Math.abs(dy)) s.axis = 'x';
      else if (s.top && dy > Math.abs(dx)) s.axis = 'y';
      else { s = null; return; }
      s.from = hold(s.axis === 'x' ? card() : sheet); // it may still have been on its way
    }
    e.preventDefault();
    s.dx = dx;
    s.dy = Math.max(0, dy);
    s.trail = [...s.trail.filter((p) => e.timeStamp - p.t < 100), { t: e.timeStamp, at: s.axis === 'x' ? dx : dy }];
    if (s.axis === 'x') {
      const x = s.from.x + dx;
      card().style.transform = `translateX(${x}px)`;
      card().style.opacity = String(1 - Math.min(0.7, Math.abs(x) / innerWidth));
    } else sheet.style.transform = `translateY(${Math.max(0, s.from.y + dy)}px)`;
  }

  function lifted(e) {
    if (!s) return;
    if (!s.axis || gone()) { cancel(); return; }
    const { axis, dx, dy, trail } = s;
    const first = trail[0], last = trail[trail.length - 1];
    // Pixels per millisecond at the end. A finger that stopped before lifting isn't a flick.
    const speed = e.timeStamp - last.t < 80 && last.t > first.t ? (last.at - first.at) / (last.t - first.t) : 0;
    if (axis === 'x') {
      const far = Math.abs(dx) > Math.min(110, innerWidth * 0.28);
      const flick = Math.abs(dx) > 24 && Math.abs(speed) > 0.4 && Math.sign(speed) === Math.sign(dx);
      const back = far && Math.abs(speed) > 0.4 && Math.sign(speed) !== Math.sign(dx); // changed their mind
      if ((!far && !flick) || back) { cancel(); return; }
      s = null;
      (dx < 0 ? next : previous)(); // inside the touch, so iOS lets it play or open Google's window
      settle(card()); // still held out: there was no other song, or it needs signing in first
      return;
    }
    if (!((dy > 130 && speed > -0.2) || (dy > 30 && speed > 0.5))) { cancel(); return; }
    s = null;
    close(); // it leaves from where the finger let go
  }
}

// Pull the page down from its top, as in other phone apps. It follows the finger at half its pace,
// and lets go by itself; the page keeps showing its spinner for as long as the reload takes.
export function pullDown(page, { active, pulled }) {
  const enough = 60;
  page.addEventListener('touchmove', () => {}, { passive: false }); // as above
  page.addEventListener('touchstart', (e) => {
    if (!active() || scrollY > 0 || e.touches.length !== 1 || e.target.closest('input')) return;
    const { clientX: x, clientY: y } = e.touches[0];
    const at = e.target, stop = new AbortController(), { signal } = stop;
    let by = null;
    const over = () => { stop.abort(); page.style.transform = ''; page.classList.remove('pulling'); page.style.removeProperty('--pulled'); };
    at.addEventListener('touchmove', (m) => {
      const dx = m.touches[0].clientX - x, dy = m.touches[0].clientY - y;
      if (by === null) {
        if (Math.hypot(dx, dy) < 4) return;
        if (m.touches.length > 1 || dy <= Math.abs(dx)) { stop.abort(); return; }
        page.classList.add('pulling');
      }
      m.preventDefault();
      by = Math.min(90, Math.max(0, dy / 2));
      page.style.transform = `translateY(${by}px)`;
      page.style.setProperty('--pulled', Math.min(1, by / enough)); // the spinner grows until letting go reloads
    }, { passive: false, signal });
    at.addEventListener('touchend', () => { const far = by >= enough; over(); if (far) pulled(); }, { signal });
    at.addEventListener('touchcancel', over, { signal });
  }, { passive: true });
}

// Drag a row by its .grip, or move it with the arrow keys. `move(id, anchor)` gets the id of the
// song it now follows, or null for the top. Between start() and end() the list must not redraw.
export function reorder(sheet, { start, end, move }) {
  let d = null;

  function place() {
    const last = d.rows.length - 1;
    const dy = Math.max(-d.from * d.h, Math.min((last - d.from) * d.h, d.y - d.startY + d.scroller.scrollTop - d.startTop));
    // A row caught while it slid to its place stays under the finger, and only a drag moves it from there.
    const at = dy + d.off, still = Math.abs(dy) < 4;
    d.to = still ? d.from : Math.max(0, Math.min(last, d.from + Math.round(at / d.h)));
    d.li.style.transform = `translateY(${at}px)`;
    d.rows.forEach((row, i) => {
      if (row === d.li) return;
      const shift = i > d.from && i <= d.to ? -d.h : i < d.from && i >= d.to ? d.h : 0;
      row.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  }
  // Holding a song near the top or bottom of the queue scrolls the list under it.
  function edge() {
    if (!d) return;
    const room = 50, box = d.scroller.getBoundingClientRect(), below = d.y - (box.bottom - room), above = box.top + room - d.y;
    const moved = d.y - d.startY; // only towards the edge the finger went to, not where it picked the song up
    const step = below > 0 && moved > 8 ? Math.min(12, below / 5) : above > 0 && moved < -8 ? -Math.min(12, above / 5) : 0;
    if (step) { d.scroller.scrollTop += step; place(); }
    d.frame = requestAnimationFrame(edge);
  }
  function finish(commit) {
    if (!d) return;
    const { rows, li, list, from, to, frame } = d;
    d = null;
    cancelAnimationFrame(frame);
    const others = rows.filter((row) => row !== li);
    const rest = () => {
      li.classList.remove('dragging');
      list.classList.remove('sorting');
      for (const row of rows) row.style.transform = '';
    };
    // The rows go to their places from where the drag left them, so a new order draws before they're let go.
    if (commit && to !== from && list.isConnected) { move(li.dataset.id, others[to - 1]?.dataset.id || null); end(); rest(); }
    else { reflow(list, rest); end(); }
  }

  sheet.addEventListener('pointerdown', (e) => {
    const grip = e.target.closest('.grip');
    if (!grip || d || e.button !== 0) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const li = grip.closest('li'), list = li.parentElement, rows = [...list.children], scroller = list.closest('.queue');
    const from = rows.indexOf(li);
    d = { pointer: e.pointerId, li, list, rows, scroller, from, to: from, h: li.offsetHeight, y: e.clientY, startY: e.clientY, startTop: scroller.scrollTop };
    // Rows may still be sliding from the last change. This one waits for the finger where it is; the
    // others go on to their places the way they make room for it.
    const offs = rows.map((row) => hold(row).y);
    d.off = offs[from];
    rows.forEach((row, i) => { if (offs[i]) row.style.transform = `translateY(${offs[i]}px)`; });
    if (offs.some(Boolean)) list.getBoundingClientRect(); // so they start from there
    li.classList.add('dragging');
    list.classList.add('sorting');
    place();
    start();
    d.frame = requestAnimationFrame(edge);
  });
  // On the page rather than the player, so a drag still ends if the player closes under it.
  document.addEventListener('pointermove', (e) => { if (d && e.pointerId === d.pointer) { d.y = e.clientY; place(); } });
  document.addEventListener('pointerup', (e) => { if (d && e.pointerId === d.pointer) finish(true); });
  document.addEventListener('pointercancel', (e) => { if (d && e.pointerId === d.pointer) finish(false); });

  sheet.addEventListener('keydown', (e) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    const li = step && e.target.closest('.grip')?.closest('li');
    if (!li || d) return;
    e.preventDefault();
    const rows = [...li.parentElement.children], i = rows.indexOf(li);
    if (!rows[i + step]) return;
    move(li.dataset.id, rows[step < 0 ? i - 2 : i + 1]?.dataset.id || null);
    end();
    sheet.querySelector(`.up-next li[data-id="${CSS.escape(li.dataset.id)}"] .grip`)?.focus();
  });
}
