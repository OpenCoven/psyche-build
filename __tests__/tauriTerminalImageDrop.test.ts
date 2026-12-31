import { readShellFunction } from './tauriMainHarness.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = process.cwd();
const webRoot = join(repoRoot, 'native/desktop/psyche-build-tauri/web');
const mainJs = readFileSync(join(webRoot, 'main.js'), 'utf8');
const stylesCss = readFileSync(join(webRoot, 'styles.css'), 'utf8');
const inputModule = await import(
  pathToFileURL(join(webRoot, 'input/terminal-drop.mjs')).href
);

function functionSource(name: string) {
  return readShellFunction(mainJs, name);
}

function compileFunction<T extends (...args: never[]) => unknown>(
  source: string,
  dependencies: Record<string, unknown>,
) {
  const names = Object.keys(dependencies);
  const values = Object.values(dependencies);
  return Function(...names, `"use strict"; return (${source});`)(...values) as T;
}

describe('terminal image drop helpers', () => {
  it('filters supported image paths in drop order and shell-quotes them', () => {
    expect(
      inputModule.buildImageDropInsertion([
        '/tmp/cover image.PNG',
        "/tmp/witch's portrait.jpg",
        '/tmp/notes.md',
        '/tmp/reference.AVIF',
      ])
    ).toEqual({
      accepted: [
        '/tmp/cover image.PNG',
        "/tmp/witch's portrait.jpg",
        '/tmp/reference.AVIF',
      ],
      skipped: ['/tmp/notes.md'],
      text:
        "'/tmp/cover image.PNG' '/tmp/witch'\\''s portrait.jpg' '/tmp/reference.AVIF'",
    });
  });

  it('supports the approved image extensions case-insensitively', () => {
    for (const extension of [
      'png',
      'jpg',
      'jpeg',
      'gif',
      'webp',
      'avif',
      'heic',
      'heif',
      'tif',
      'tiff',
      'bmp',
      'svg',
    ]) {
      expect(inputModule.isSupportedImagePath(`/tmp/image.${extension}`)).toBe(true);
      expect(inputModule.isSupportedImagePath(`/tmp/image.${extension.toUpperCase()}`)).toBe(true);
    }

    expect(inputModule.isSupportedImagePath('/tmp/image.txt')).toBe(false);
    expect(inputModule.isSupportedImagePath('/tmp/image.png.txt')).toBe(false);
  });

  it('rejects control characters from otherwise supported image paths', () => {
    const safePaths = [
      '/tmp/雪 (final)! #1.png',
      '/tmp/portrait—draft.jpg',
    ];
    const unsafePaths = [
      '/tmp/new\nline.png',
      '/tmp/carriage\rreturn.jpg',
      '/tmp/interrupt\x03.png',
      '/tmp/escape\x1b.jpg',
      '/tmp/delete\x7f.png',
      '/tmp/c1\x85.jpg',
    ];

    for (const path of unsafePaths) {
      expect(inputModule.isSupportedImagePath(path)).toBe(false);
    }

    const insertion = inputModule.buildImageDropInsertion([
      safePaths[0],
      ...unsafePaths,
      safePaths[1],
    ]);

    expect(insertion.accepted).toEqual(safePaths);
    expect(insertion.skipped).toEqual(unsafePaths);
    expect(insertion.text).toBe(
      "'/tmp/雪 (final)! #1.png' '/tmp/portrait—draft.jpg'",
    );
    expect(insertion.accepted.join('')).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(insertion.text).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  });

  it('converts Tauri physical coordinates to CSS coordinates', () => {
    expect(inputModule.physicalToCssPosition({ x: 300, y: 180 }, 2)).toEqual({
      x: 150,
      y: 90,
    });
    expect(inputModule.physicalToCssPosition({ x: 0, y: -20 }, 2)).toEqual({
      x: 0,
      y: -10,
    });
  });

  it('rejects invalid coordinates and scale factors', () => {
    expect(inputModule.physicalToCssPosition({ x: 1, y: 2 }, 0)).toBeNull();
    expect(inputModule.physicalToCssPosition({ x: 1, y: 2 }, -1)).toBeNull();
    expect(inputModule.physicalToCssPosition({ x: 1, y: 2 }, Number.NaN)).toBeNull();
    expect(inputModule.physicalToCssPosition({ x: 1, y: 2 }, Number.POSITIVE_INFINITY)).toBeNull();
    expect(inputModule.physicalToCssPosition({ x: Number.NaN, y: 2 }, 2)).toBeNull();
    expect(inputModule.physicalToCssPosition({ x: Number.POSITIVE_INFINITY, y: 2 }, 2)).toBeNull();
    expect(inputModule.physicalToCssPosition({ x: 1, y: Number.POSITIVE_INFINITY }, 2)).toBeNull();
    expect(inputModule.physicalToCssPosition({ x: Number.NaN, y: Number.NaN }, 2)).toBeNull();
    expect(inputModule.physicalToCssPosition(null, 2)).toBeNull();
  });
});

describe('native terminal image drop targeting', () => {
  it('accepts only live running terminal threads', () => {
    const acceptsImageDrop = compileFunction<(thread: Record<string, unknown> | null) => boolean>(
      functionSource('acceptsImageDrop'),
      {},
    );
    const running = {
      kind: 'shell',
      closing: false,
      closeStarted: false,
      status: 'running',
      ptyStarted: true,
    };

    expect(acceptsImageDrop(running)).toBe(true);
    expect(acceptsImageDrop({ ...running, kind: 'coven' })).toBe(true);
    expect(acceptsImageDrop(null)).toBe(false);
    expect(acceptsImageDrop({ ...running, kind: 'web' })).toBe(false);
    expect(acceptsImageDrop({ ...running, status: 'starting', ptyStarted: false })).toBe(false);
    expect(acceptsImageDrop({ ...running, status: 'failed', ptyStarted: false })).toBe(false);
    expect(acceptsImageDrop({ ...running, status: 'exited', ptyStarted: false })).toBe(false);
    expect(acceptsImageDrop({ ...running, closing: true })).toBe(false);
    expect(acceptsImageDrop({ ...running, closeStarted: true })).toBe(false);
  });

  it.each([
    ['MacIntel', 2, 2, 620, 180],
    ['MacIntel', 2, 2.5, 496, 144],
    ['Win32', 2, 2, 310, 90],
  ] as const)('maps %s native drops at display scale %s and DPR %s once', (platform, scale, dpr, x, y) => {
    const hits: number[][] = [];
    const resolve = compileFunction<(point: {x: number; y: number}, factor: number) => unknown>(
      functionSource('resolveImageDropTarget'), {
        window: { navigator: { platform }, devicePixelRatio: dpr },
        PsycheTerminalInput: inputModule,
        document: { elementFromPoint(left: number, top: number) {
          hits.push([left, top]);
          return { closest: () => ({ dataset: { threadId: left < 400 ? 'left' : 'right' } }) };
        } },
        findThread: (id: string) => id,
        acceptsImageDrop: () => true,
      },
    );
    expect(resolve({ x: 620, y: 180 }, scale)).toBe(x < 400 ? 'left' : 'right');
    expect(hits).toEqual([[x, y]]);
  });

  it('resolves physical coordinates to the nearest accepted terminal pane', () => {
    const thread = { id: 'thread-a', status: 'running', ptyStarted: true };
    const coordinateCalls: Array<[unknown, number]> = [];
    const pointCalls: Array<[number, number]> = [];
    const closestCalls: string[] = [];
    const findCalls: string[] = [];
    const resolveImageDropTarget = compileFunction<
      (position: { x: number; y: number }, scaleFactor: number) => typeof thread | null
    >(functionSource('resolveImageDropTarget'), {
      PsycheTerminalInput: {
        physicalToCssPosition(position: unknown, scaleFactor: number) {
          coordinateCalls.push([position, scaleFactor]);
          return { x: 150, y: 90 };
        },
      },
      document: {
        elementFromPoint(x: number, y: number) {
          pointCalls.push([x, y]);
          return {
            closest(selector: string) {
              closestCalls.push(selector);
              return { dataset: { threadId: 'thread-a' } };
            },
          };
        },
      },
      findThread(id: string) {
        findCalls.push(id);
        return thread;
      },
      acceptsImageDrop(value: typeof thread) {
        return value === thread;
      },
    });

    expect(resolveImageDropTarget({ x: 300, y: 180 }, 2)).toBe(thread);
    expect(coordinateCalls).toEqual([[{ x: 300, y: 180 }, 2]]);
    expect(pointCalls).toEqual([[150, 90]]);
    expect(closestCalls).toEqual(['.terminal-pane[data-thread-id]']);
    expect(findCalls).toEqual(['thread-a']);
  });

  it('returns no target for invalid coordinates, missing panes, or rejected threads', () => {
    const resolveWith = (cssPosition: unknown, pane: unknown, accepted: boolean) =>
      compileFunction<(position: unknown, scaleFactor: number) => unknown>(
        functionSource('resolveImageDropTarget'),
        {
          PsycheTerminalInput: { physicalToCssPosition: () => cssPosition },
          document: {
            elementFromPoint: () => pane
              ? { closest: () => pane }
              : null,
          },
          findThread: () => ({ id: 'thread-a' }),
          acceptsImageDrop: () => accepted,
        },
      )({}, 2);

    expect(resolveWith(null, null, true)).toBeNull();
    expect(resolveWith({ x: 1, y: 2 }, null, true)).toBeNull();
    expect(resolveWith({ x: 1, y: 2 }, { dataset: { threadId: 'thread-a' } }, false)).toBeNull();
  });

  it('sets and clears a single pane highlight', () => {
    const removed: string[] = [];
    const added: string[] = [];
    const pane = {
      classList: {
        add: (name: string) => added.push(name),
        remove: (name: string) => removed.push(name),
      },
    };
    const thread = { id: 'thread-a', pane };
    const controls = Function(
      'acceptsImageDrop',
      `"use strict";
       var imageDropTarget = null;
       var clearImageDropTarget = ${functionSource('clearImageDropTarget')};
       var setImageDropTarget = ${functionSource('setImageDropTarget')};
       return {
         set: setImageDropTarget,
         clear: clearImageDropTarget,
         target: function () { return imageDropTarget; }
       };`,
    )(() => true) as {
      set: (value: typeof thread | null) => unknown;
      clear: () => void;
      target: () => typeof thread | null;
    };

    controls.set(Object.assign({}, thread, { attachments: { canReview: () => false } }));
    expect(controls.target()).toBeNull();
    controls.set(thread);
    controls.set(thread);
    expect(controls.target()).toBe(thread);
    expect(added).toEqual(['image-drop-target']);
    expect(removed).toEqual([]);

    controls.clear();
    expect(controls.target()).toBeNull();
    expect(removed).toEqual(['image-drop-target']);
  });
});

describe('native terminal file selection', () => {
  it('stages the ordered batch on the original pane without a focus or write effect', async () => {
    const calls: string[][] = [];
    const drop = compileFunction<(thread: object, paths: string[]) => Promise<boolean>>(
      functionSource('insertDroppedImages'), {},
    );
    const attachments = { drop: (paths: string[]) => { calls.push(paths); return true; } };
    const paths = ['one.png', 'two.txt'];
    await expect(drop({ attachments }, paths)).resolves.toBe(true);
    await expect(drop({}, paths)).resolves.toBe(false);
    expect(calls).toEqual([paths]);
  });

  it('does not coerce missing physical coordinates to the first pane', () => {
    expect(inputModule.physicalToCssPosition({ x: null, y: 10 }, 2)).toBeNull();
  });
});

describe('native terminal image drop events', () => {
  it('highlights enter and over targets, and clears on leave', async () => {
    const thread = { id: 'thread-a' };
    const actions: string[] = [];
    const handleTerminalImageDropEvent = compileFunction<
      (event: { payload: Record<string, unknown> }) => Promise<boolean>
    >(functionSource('handleTerminalImageDropEvent'), {
      guardFileDrag: () => true,
      imageDropScaleFactor: 2,
      resolveImageDropTarget: (_position: unknown, scale: number) => {
        actions.push(`resolve:${scale}`);
        return thread;
      },
      setImageDropTarget: (value: unknown) => actions.push(`set:${value === thread}`),
      clearImageDropTarget: () => actions.push('clear'),
      insertDroppedImages: async () => true,
      toast: () => undefined,
    });

    await expect(handleTerminalImageDropEvent({
      payload: { type: 'enter', position: { x: 300, y: 180 } },
    })).resolves.toBe(true);
    await expect(handleTerminalImageDropEvent({
      payload: { type: 'over', position: { x: 320, y: 200 } },
    })).resolves.toBe(true);
    await expect(handleTerminalImageDropEvent({ payload: { type: 'leave' } }))
      .resolves.toBe(false);
    expect(actions).toEqual([
      'resolve:2', 'set:true',
      'resolve:2', 'set:true',
      'clear',
    ]);
  });

  it('clears before inserting a valid drop and preserves path order', async () => {
    const thread = { id: 'thread-a' };
    const actions: string[] = [];
    const paths = ['/images/b.jpg', '/images/a.png'];
    const handleTerminalImageDropEvent = compileFunction<
      (event: { payload: Record<string, unknown> }) => Promise<boolean>
    >(functionSource('handleTerminalImageDropEvent'), {
      guardFileDrag: () => true,
      imageDropScaleFactor: 2,
      resolveImageDropTarget: () => thread,
      setImageDropTarget: () => actions.push('set'),
      clearImageDropTarget: () => actions.push('clear'),
      insertDroppedImages: async (value: unknown, received: string[]) => {
        actions.push(`insert:${value === thread}:${received.join('|')}`);
        return true;
      },
      toast: () => undefined,
    });

    await expect(handleTerminalImageDropEvent({
      payload: { type: 'drop', position: { x: 300, y: 180 }, paths },
    })).resolves.toBe(true);
    expect(actions).toEqual([
      'set',
      'clear',
      'insert:true:/images/b.jpg|/images/a.png',
    ]);
  });

  it('explains a native drop without file paths and leaves the existing review alone', async () => {
    const actions: string[] = [];
    const handle = compileFunction<(event: unknown) => Promise<boolean>>(
      functionSource('handleTerminalImageDropEvent'), {
        guardFileDrag: () => true, imageDropScaleFactor: 1,
        resolveImageDropTarget: () => ({}), setImageDropTarget: () => {},
        clearImageDropTarget: () => actions.push('clear'),
        insertDroppedImages: async () => { actions.push('insert'); return true; },
        toast: (message: string) => actions.push(message),
      },
    );
    expect(await handle({ payload: { type: 'drop', paths: [] } })).toBe(false);
    expect(actions).toEqual(['clear', 'No file paths received. Use Attach to choose files.']);
  });

  it('warns and does not insert when a drop has no valid target', async () => {
    const actions: string[] = [];
    const handleTerminalImageDropEvent = compileFunction<
      (event: { payload: Record<string, unknown> }) => Promise<boolean>
    >(functionSource('handleTerminalImageDropEvent'), {
      guardFileDrag: () => true,
      imageDropScaleFactor: 1,
      resolveImageDropTarget: () => null,
      setImageDropTarget: () => actions.push('set'),
      clearImageDropTarget: () => actions.push('clear'),
      insertDroppedImages: async () => { actions.push('insert'); return true; },
      toast: (message: string) => actions.push(`toast:${message}`),
    });

    await expect(handleTerminalImageDropEvent({
      payload: { type: 'drop', position: { x: 1, y: 2 }, paths: ['/a.png'] },
    })).resolves.toBe(false);
    expect(actions).toEqual([
      'set',
      'clear',
      'toast:Drop files onto a running terminal pane',
    ]);
  });
});

describe('native terminal image drop wiring', () => {
  it('listens once on the current webview when Finder targets the view instead of the window', async () => {
    const calls: string[] = [];
    const drop = () => {};
    const install = compileFunction<() => Promise<boolean>>(functionSource('installTerminalImageDrop'), {
      currentWindow: {
        scaleFactor: async () => 2,
        onDragDropEvent: async () => calls.push('window'),
      },
      window: {
        __TAURI__: { webview: { getCurrentWebview: () => ({
          onDragDropEvent: async (handler: unknown) => {
            expect(handler).toBe(drop);
            calls.push('webview');
          },
        }) } },
        addEventListener: () => {},
      },
      imageDropScaleFactor: 1,
      handleTerminalImageDropEvent: drop,
      cancelTerminalDrag: () => {},
      clearImageDropTarget: () => {},
      setStatus: () => {},
    });
    await expect(install()).resolves.toBe(true);
    expect(calls).toEqual(['webview']);
  });

  it('awaits scale and listener registration, tracks scale changes, and clears on blur', async () => {
    const actions: string[] = [];
    const listeners: {
      scale?: (event: { payload: { scaleFactor: number } }) => void;
      drag?: (event: { payload: Record<string, unknown> }) => Promise<boolean>;
      blur?: () => void;
    } = {};
    const controls = Function(
      'currentWindow',
      'window',
      'setStatus',
      'clearImageDropTarget',
      'handleTerminalImageDropEvent',
      `"use strict";
       var imageDropScaleFactor = 1;
       var cancelTerminalDrag = () => { setStatus('cancel', 'drag'); clearImageDropTarget(); };
       var scheduleTerminalPaneFits = () => setStatus('refit', 'scale');
       var installTerminalImageDrop = ${functionSource('installTerminalImageDrop')};
       return {
         install: installTerminalImageDrop,
         scale: function () { return imageDropScaleFactor; }
       };`,
    )(
      {
        async scaleFactor() {
          actions.push('scale');
          return 2;
        },
        async onScaleChanged(listener: typeof listeners.scale) {
          actions.push('scale-listener');
          listeners.scale = listener;
        },
        async onDragDropEvent(listener: typeof listeners.drag) {
          actions.push('drag-listener');
          listeners.drag = listener;
        },
      },
      {
        addEventListener(name: string, listener: () => void) {
          actions.push(`window:${name}`);
          if (name === 'blur') listeners.blur = listener;
        },
      },
      (text: string, level: string) => actions.push(`status:${level}:${text}`),
      () => actions.push('clear'),
      async () => true,
    ) as { install: () => Promise<boolean>; scale: () => number };

    await expect(controls.install()).resolves.toBe(true);
    expect(actions).toEqual(['scale', 'scale-listener', 'drag-listener', 'window:blur']);
    expect(listeners.drag).toBeDefined();
    expect(controls.scale()).toBe(2);

    listeners.scale?.({ payload: { scaleFactor: 3 } });
    expect(controls.scale()).toBe(3);
    expect(actions.slice(-3)).toEqual(['status:scale:refit', 'status:drag:cancel', 'clear']);

    listeners.scale?.({ payload: { scaleFactor: Number.NaN } });
    expect(controls.scale()).toBe(3);
    listeners.blur?.();
    expect(actions.at(-1)).toBe('clear');
  });

  it('warns when the Tauri window API is missing or registration fails', async () => {
    const statuses: Array<[string, string]> = [];
    const installMissing = compileFunction<() => Promise<boolean>>(
      functionSource('installTerminalImageDrop'),
      {
        currentWindow: null,
        imageDropScaleFactor: 1,
        window: { addEventListener: () => undefined },
        setStatus: (text: string, level: string) => statuses.push([text, level]),
        clearImageDropTarget: () => undefined,
        handleTerminalImageDropEvent: () => undefined,
      },
    );

    await expect(installMissing()).resolves.toBe(false);
    expect(statuses).toEqual([
      ['image drop unavailable: Tauri window API missing', 'warn'],
    ]);

    const actions: string[] = [];
    const installFailing = compileFunction<() => Promise<boolean>>(
      functionSource('installTerminalImageDrop'),
      {
        currentWindow: {
          scaleFactor: async () => { throw new Error('scale exploded'); },
          onDragDropEvent: async () => undefined,
        },
        imageDropScaleFactor: 1,
        window: { addEventListener: () => undefined },
        setStatus: (text: string, level: string) => actions.push(`${level}:${text}`),
        clearImageDropTarget: () => actions.push('clear'),
        handleTerminalImageDropEvent: () => undefined,
      },
    );

    await expect(installFailing()).resolves.toBe(false);
    expect(actions).toEqual([
      'clear',
      'warn:image drop unavailable: Error: scale exploded',
    ]);
  });

  it.each([
    Number.NaN,
    0,
  ])('warns when the initial scale factor is invalid (%s)', async (scaleResult) => {
    const actions: string[] = [];
    const installInvalidScale = compileFunction<() => Promise<boolean>>(
      functionSource('installTerminalImageDrop'),
      {
        currentWindow: {
          scaleFactor: async () => scaleResult,
          onScaleChanged: async () => actions.push('scale-listener'),
          onDragDropEvent: async () => actions.push('drag-listener'),
        },
        imageDropScaleFactor: 1,
        window: { addEventListener: () => actions.push('blur-listener') },
        setStatus: (text: string, level: string) => actions.push(`${level}:${text}`),
        clearImageDropTarget: () => actions.push('clear'),
        handleTerminalImageDropEvent: () => undefined,
      },
    );

    await expect(installInvalidScale()).resolves.toBe(false);
    expect(actions).toEqual([
      'clear',
      'warn:image drop unavailable: Error: invalid window scale factor',
    ]);
  });

  it('installs image drop once at the start of boot', () => {
    expect(mainJs).toContain('var imageDropScaleFactor = 1;');
    expect(mainJs).toContain('var imageDropTarget = null;');
    expect(functionSource('boot')).toMatch(
      /state\.env = env \|\| \{\};\s*await installTerminalImageDrop\(\);/,
    );
    expect(functionSource('boot').match(/installTerminalImageDrop\(\)/g)).toHaveLength(1);
  });

  it('styles the pane target with the required visible instruction', () => {
    const targetRule = stylesCss.match(/\.terminal-pane\.image-drop-target\s*\{([^}]*)\}/s)?.[1];
    const overlayRule = stylesCss.match(/\.terminal-pane\.image-drop-target::after\s*\{([^}]*)\}/s)?.[1];

    expect(targetRule).toBeTruthy();
    expect(targetRule).toContain('border-color: rgba(var(--rgb-accent), 0.72);');
    expect(targetRule).toContain('box-shadow:');
    expect(overlayRule).toBeTruthy();
    expect(overlayRule).toContain('content: "Drop files to review";');
    expect(overlayRule).toContain('left: 50%;');
    expect(overlayRule).toContain('top: 50%;');
    expect(overlayRule).toContain('transform: translate(-50%, -50%);');
    expect(overlayRule).toContain('padding: 8px 12px;');
    expect(overlayRule).toContain('border: 1px solid rgba(var(--rgb-accent), 0.26);');
    expect(overlayRule).toContain('border-radius: 999px;');
    expect(overlayRule).toContain('background: var(--surface-1);');
    expect(overlayRule).toContain('pointer-events: none;');
    expect(overlayRule).not.toContain('inset:');
    expect(overlayRule).not.toContain('display: grid;');
    expect(overlayRule).not.toContain('place-items: center;');
    expect(stylesCss).toMatch(/\.terminal-pane\s*\{[^}]*position:\s*relative/s);
  });
});

describe('terminal input bundle wiring', () => {
  const packageJson = JSON.parse(
    readFileSync(join(repoRoot, 'native/desktop/psyche-build-tauri/package.json'), 'utf8')
  ) as { scripts: Record<string, string> };
  const indexHtml = readFileSync(join(webRoot, 'index.html'), 'utf8');

  it('builds and loads PsycheTerminalInput before the application shell', () => {
    expect(packageJson.scripts['build:web']).toBe('node scripts/build-web.mjs');
    const inputScript = '<script src="./input.bundle.js" defer></script>';
    const mainScript = '<script src="./main.js" defer></script>';
    expect(indexHtml).toContain(inputScript);
    expect(indexHtml.indexOf(inputScript)).toBeLessThan(indexHtml.indexOf(mainScript));
  });
});

describe('attachment dispatch in the PTY input queue', () => {
  it.each(['unchanged', 'generation', 'scope', 'closed', 'file'] as const)(
    'checks %s at the last asynchronous boundary', async (change) => {
      const calls: unknown[] = [];
      const queue = { pendingInputBytes: 0, pendingInputWrites: 0, inputTail: Promise.resolve(), closed: false };
      const thread = { id: 'pane', ptyGeneration: 8, ptyIoQueue: queue };
      let current = true;
      const send = compileFunction<(target: object, text: string, guard: object) => Promise<boolean>>(
        functionSource('sendToThread'), {
          MAX_PENDING_PTY_INPUT_BYTES: 1024, MAX_PENDING_PTY_INPUT_WRITES: 8,
          invoke: async (_command: string, args: object) => { calls.push(args); },
        },
      );
      const delivered = await send(thread, 'abc', {
        current: () => current,
        validate: async () => {
          await Promise.resolve();
          if (change === 'generation') thread.ptyGeneration++;
          if (change === 'scope') current = false;
          if (change === 'closed') queue.closed = true;
          return change !== 'file';
        },
      });
      expect(delivered).toBe(change === 'unchanged');
      expect(calls).toEqual(change === 'unchanged'
        ? [{ threadId: 'pane', thread_id: 'pane', bytes: [97, 98, 99], generation: 8 }] : []);
      expect(queue.pendingInputBytes).toBe(0);
      expect(queue.pendingInputWrites).toBe(0);
    },
  );
});

describe('explicit Codex image path paste', () => {
  it('uses xterm paste framing only with bracketed paste enabled and no composition', () => {
    const encode = compileFunction<(thread: object, text: string) => string | null>(
      functionSource('encodeImagePathPaste'), {},
    );
    const thread = { attachmentPaste: null as string[] | null, term: {
      modes: { bracketedPasteMode: false }, textarea: { value: '' },
      paste: (text: string) => thread.attachmentPaste?.push('\x1b[200~' + text + '\x1b[201~'),
    } };
    expect(encode(thread, "'/p/a.png'")).toBeNull();
    thread.term.modes.bracketedPasteMode = true;
    thread.term.textarea.value = 'draft';
    expect(encode(thread, "'/p/a.png'")).toBeNull();
    thread.term.textarea.value = '';
    expect(encode(thread, "'/p/a.png'")).toBe("\x1b[200~'/p/a.png'\x1b[201~");
    expect(thread.attachmentPaste).toBeNull();
    expect(encode(thread, 'a\nb')).toBeNull();
  });
});

it('captures a synchronous xterm paste without a second ordinary input write', () => {
  const consume = compileFunction<(target: object, data: string) => boolean>(
    functionSource('consumeTerminalDataSuppression'), { isTerminalFocusReport: () => false },
  );
  const thread = { attachmentPaste: [] as string[] };
  expect(consume(thread, 'reference')).toBe(true);
  expect(thread.attachmentPaste).toEqual(['reference']);
  expect(consume({}, 'ordinary')).toBe(false);
});

it('invalidates Finder gestures on a round trip through another project or worktree', () => {
  const state = { activeProjectId: 'p' };
  let changes = 0;
  const deps = { state, cancelTerminalDrag: () => changes++, syncFilesPanelScope() {} };
  const project = compileFunction<(id: string, options: object) => void>(functionSource('assignActiveProjectId'), deps);
  const worktree = compileFunction<(project: object, path: string) => void>(functionSource('assignSelectedWorktreePath'), deps);
  for (const id of ['q', 'p']) project(id, { resetAgentControl: false });
  const active = { id: 'p', selectedWorktreePath: '/p' };
  for (const path of ['/q', '/p']) worktree(active, path);
  expect(changes).toBe(4);
});
