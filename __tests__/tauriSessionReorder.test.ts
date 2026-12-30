import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionReorder } from '../native/desktop/psyche-build-tauri/web/sessions/session-reorder.mjs';

const ROW = 40;

type Handler = (event: Record<string, unknown>) => void;

class Target {
  handlers = new Map<string, Set<Handler>>();
  addEventListener(name: string, handler: Handler) {
    this.handlers.set(name, (this.handlers.get(name) ?? new Set()).add(handler));
  }
  removeEventListener(name: string, handler: Handler) {
    this.handlers.get(name)?.delete(handler);
  }
  emit(name: string, values: Record<string, unknown> = {}) {
    const event = {
      pointerId: 1, button: 0, pointerType: 'mouse', clientX: 10, clientY: 0,
      defaultPrevented: false, stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      ...values,
    };
    for (const handler of [...(this.handlers.get(name) ?? [])]) handler(event);
    return event;
  }
  get listening() {
    return [...this.handlers.values()].reduce((total, set) => total + set.size, 0);
  }
}

class Row {
  classes = new Set<string>();
  classList = {
    toggle: (name: string, on: boolean) => {
      if (on) this.classes.add(name); else this.classes.delete(name);
    },
  };
  constructor(readonly key: string, readonly top: number) {}
  getBoundingClientRect() { return { top: this.top, bottom: this.top + ROW, height: ROW }; }
}

function setup(keys = ['psyche:a', 'psyche:b', 'psyche:c']) {
  const view = new Target();
  const listTarget = new Target();
  const list = Object.assign(listTarget, {
    scrollTop: 0,
    clientHeight: 400,
    scrollHeight: 400,
    classList: { toggle: vi.fn() },
    getBoundingClientRect: () => ({ top: 0, bottom: 400, height: 400 }),
  });
  let rows = keys.map((key, index) => new Row(key, index * ROW));
  const move = vi.fn();
  const reorder = createSessionReorder({
    list, view, move,
    rowsOf: (projectId: string) => (projectId === 'project' ? rows : []),
  });
  const press = (key: string, values: Record<string, unknown> = {}) => {
    const top = rows.find((row) => row.key === key)!.top;
    reorder.press({
      pointerId: 1, button: 0, pointerType: 'mouse', clientX: 10, clientY: top + 20, ...values,
    }, { projectId: 'project', key });
  };
  return {
    list, view, move, reorder, press,
    rows: () => rows,
    rerender: () => { rows = keys.map((key, index) => new Row(key, index * ROW)); reorder.paint(); },
  };
}

describe('desktop session drag', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('drops a row where the line shows', () => {
    const { view, move, press, rows } = setup();
    press('psyche:a');
    view.emit('pointermove', { clientY: 75 });
    expect([...rows()[0].classes]).toEqual(['is-dragged']);
    expect([...rows()[1].classes]).toEqual(['is-drop-after']);
    view.emit('pointerup', { clientY: 75 });
    expect(move).toHaveBeenCalledExactlyOnceWith('project', 'psyche:a', 'psyche:b', true);
    expect(rows().every((row) => row.classes.size === 0)).toBe(true);
    expect(view.listening).toBe(0);
  });

  it('shows the line above the first row when the pointer is above them all', () => {
    const { view, move, press, rows } = setup();
    press('psyche:c');
    view.emit('pointermove', { clientY: -30 });
    expect([...rows()[0].classes]).toEqual(['is-drop-before']);
    view.emit('pointerup');
    expect(move).toHaveBeenCalledExactlyOnceWith('project', 'psyche:c', 'psyche:a', false);
  });

  it('is still a click while the pointer has barely moved', () => {
    const { list, view, move, press } = setup();
    press('psyche:a');
    view.emit('pointermove', { clientY: 22 });
    view.emit('pointerup', { clientY: 22 });
    expect(move).not.toHaveBeenCalled();
    expect(list.emit('click').stopped).toBe(false);
  });

  it('swallows the click and double-click that follow a drag, and nothing later', () => {
    const { list, view, press } = setup();
    press('psyche:a');
    view.emit('pointermove', { clientY: 100 });
    view.emit('pointerup', { clientY: 100 });
    expect(list.emit('click')).toMatchObject({ stopped: true, defaultPrevented: true });
    expect(list.emit('dblclick').stopped).toBe(true);
    vi.runAllTimers();
    expect(list.emit('click').stopped).toBe(false);
  });

  it('cancels on Escape without moving, opening or renaming anything', () => {
    const { list, view, move, press, rows } = setup();
    press('psyche:a');
    view.emit('pointermove', { clientY: 100 });
    expect(view.emit('keydown', { key: 'Escape' })).toMatchObject({
      defaultPrevented: true, stopped: true,
    });
    expect(rows().every((row) => row.classes.size === 0)).toBe(true);
    view.emit('pointermove', { clientY: 110 });
    expect(rows().every((row) => row.classes.size === 0)).toBe(true);
    view.emit('pointerup', { clientY: 110 });
    expect(move).not.toHaveBeenCalled();
    expect(list.emit('click').stopped).toBe(true);
  });

  it.each(['pointercancel', 'blur'])('drops nothing after %s', (name) => {
    const { view, move, press } = setup();
    press('psyche:a');
    view.emit('pointermove', { clientY: 100 });
    view.emit(name);
    view.emit('pointerup', { clientY: 100 });
    expect(move).not.toHaveBeenCalled();
    expect(view.listening).toBe(0);
  });

  it('keeps the line through a re-render of the list', () => {
    const { view, press, rows, rerender } = setup();
    press('psyche:a');
    view.emit('pointermove', { clientY: 75 });
    rerender();
    expect([...rows()[0].classes]).toEqual(['is-dragged']);
    expect([...rows()[1].classes]).toEqual(['is-drop-after']);
  });

  it('ignores other buttons, touch scrolling and a project with one session', () => {
    for (const values of [{ button: 2 }, { pointerType: 'touch' }]) {
      const { view, press } = setup();
      press('psyche:a', values);
      expect(view.listening).toBe(0);
    }
    const { view, press } = setup(['psyche:a']);
    press('psyche:a');
    expect(view.listening).toBe(0);
  });

  it('scrolls a long list while the pointer rests at its edge', () => {
    const { list, view, press } = setup();
    list.scrollHeight = 4_000;
    press('psyche:a');
    view.emit('pointermove', { clientY: 395 });
    vi.advanceTimersByTime(100);
    expect(list.scrollTop).toBeGreaterThan(0);
    const reached = list.scrollTop;
    view.emit('pointermove', { clientY: 200 });
    vi.advanceTimersByTime(100);
    expect(list.scrollTop).toBe(reached);
  });
});
