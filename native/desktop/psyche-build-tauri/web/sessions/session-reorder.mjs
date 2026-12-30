// Dragging a session row up or down within its project. The list re-renders
// while a drag is running, so this holds keys instead of rows and paints its
// marks again after every render.

const DRAG_THRESHOLD = 5;
const EDGE = 28;
const EDGE_STEP = 9;
const FRAME_MS = 16;
const MARKS = ['is-dragged', 'is-drop-before', 'is-drop-after'];

/**
 * `rowsOf(projectId)` returns that project's rendered rows, top first, each
 * with its `key`, `classList` and `getBoundingClientRect`.
 */
export function createSessionReorder({ list, view, rowsOf, move }) {
  let drag = null;

  function paint() {
    if (!drag) return;
    const marks = {
      'is-dragged': drag.active ? drag.key : null,
      'is-drop-before': drag.drop && !drag.drop.after ? drag.drop.key : null,
      'is-drop-after': drag.drop && drag.drop.after ? drag.drop.key : null,
    };
    for (const row of rowsOf(drag.projectId)) {
      for (const mark of MARKS) row.classList.toggle(mark, marks[mark] === row.key);
    }
  }

  function aim() {
    const rows = rowsOf(drag.projectId);
    let target = null;
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (drag.y > rect.top + rect.height / 2) target = { key: row.key, after: true };
    }
    if (!target && rows.length) target = { key: rows[0].key, after: false };
    drag.drop = target;
    paint();
  }

  function stopScrolling() {
    if (drag.scroller) clearInterval(drag.scroller);
    drag.scroller = 0;
  }

  function scrollAtEdge() {
    const rect = list.getBoundingClientRect();
    const step = drag.y > rect.bottom - EDGE ? EDGE_STEP : drag.y < rect.top + EDGE ? -EDGE_STEP : 0;
    drag.step = step;
    if (!step) return stopScrolling();
    if (drag.scroller) return;
    drag.scroller = setInterval(() => {
      const furthest = Math.max(0, list.scrollHeight - list.clientHeight);
      const next = Math.min(furthest, Math.max(0, list.scrollTop + drag.step));
      if (next === list.scrollTop) return;
      list.scrollTop = next;
      aim();
    }, FRAME_MS);
  }

  // The browser still sends a click when the button comes up. It belongs to
  // the drag, so the row under it must not open or start a rename.
  function swallowClick() {
    const swallow = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    list.addEventListener('click', swallow, true);
    list.addEventListener('dblclick', swallow, true);
    setTimeout(() => {
      list.removeEventListener('click', swallow, true);
      list.removeEventListener('dblclick', swallow, true);
    }, 0);
  }

  function deactivate() {
    stopScrolling();
    drag.active = false;
    drag.drop = null;
    paint();
    list.classList.toggle('is-reordering', false);
  }

  function onMove(event) {
    if (event.pointerId !== drag.pointerId || drag.cancelled) return;
    drag.y = event.clientY;
    if (!drag.active) {
      if (Math.abs(event.clientX - drag.startX) < DRAG_THRESHOLD
        && Math.abs(event.clientY - drag.startY) < DRAG_THRESHOLD) return;
      drag.active = true;
      list.classList.toggle('is-reordering', true);
    }
    aim();
    scrollAtEdge();
  }

  function onKeyDown(event) {
    if (event.key !== 'Escape' || !drag.active) return;
    event.preventDefault();
    event.stopPropagation();
    drag.cancelled = true;
    deactivate();
  }

  function end() {
    view.removeEventListener('pointermove', onMove);
    view.removeEventListener('pointerup', onUp);
    view.removeEventListener('pointercancel', onCancel);
    view.removeEventListener('blur', onCancel);
    view.removeEventListener('keydown', onKeyDown, true);
    drag = null;
  }

  function onUp(event) {
    if (event.pointerId !== drag.pointerId) return;
    const { active, cancelled, drop, projectId, key } = drag;
    if (active || cancelled) swallowClick();
    deactivate();
    end();
    if (active && drop) move(projectId, key, drop.key, drop.after);
  }

  function onCancel() {
    deactivate();
    end();
  }

  return {
    paint,
    press(event, { projectId, key }) {
      // A finger on the list scrolls it.
      if (drag || event.button !== 0 || event.pointerType === 'touch') return;
      if (rowsOf(projectId).length < 2) return;
      drag = {
        projectId, key, pointerId: event.pointerId,
        startX: event.clientX, startY: event.clientY, y: event.clientY,
        active: false, cancelled: false, drop: null, step: 0, scroller: 0,
      };
      view.addEventListener('pointermove', onMove);
      view.addEventListener('pointerup', onUp);
      view.addEventListener('pointercancel', onCancel);
      view.addEventListener('blur', onCancel);
      view.addEventListener('keydown', onKeyDown, true);
    },
  };
}
