import { describe, expect, it } from 'vitest';
import {
  stylesCss,
  PsychePanes,
  functionSource,
  cssDeclarations,
  compileFunction,
} from './fixtures.js';

describe('Tauri physical terminal panes', () => {
  describe('span and focus modes', () => {
    type Leaf = { type: 'leaf'; id: string; threadId: string };
    type Layout = {
      root: Record<string, unknown>;
      focusedLeafId: string | null;
      spanMode?: string | null;
      spanRoot?: unknown;
      spanSignature?: string | null;
      maximizedLeafId?: string | null;
      activeSetId?: string | null;
    };

    function tree(): Record<string, unknown> {
      return {
        type: 'split', id: 'split-1', orientation: 'column', ratio: 0.5,
        first: { type: 'leaf', id: 'leaf-a', threadId: 'thread-a' },
        second: { type: 'leaf', id: 'leaf-b', threadId: 'thread-b' },
      };
    }

    type FocusSet = { id: string; index: number; name: string; key: string; threadIds: string[] };

    function compileModeHelpers(
      layout: Layout,
      extras: Record<string, unknown> = {},
      sets: FocusSet[] = [],
    ) {
      const factory = Function(
        'PsychePanes', 'activePaneLayout', 'paneLayoutFor', 'state',
        'focusThread', 'renderPaneWorkspace', 'paneSurfaceFocusEligible', 'seedSets',
        `"use strict";
         var SPAN_ORIENTATION = { column: "row", row: "column" };
         var focusSets = seedSets;
         var findFocusSet = ${functionSource('findFocusSet')};
         var scopedPaneRoot = ${functionSource('scopedPaneRoot')};
         var spanSignature = ${functionSource('spanSignature')};
         var effectivePaneRoot = ${functionSource('effectivePaneRoot')};
         var paneLayoutForThread = ${functionSource('paneLayoutForThread')};
         var cyclePaneSpan = ${functionSource('cyclePaneSpan')};
         var togglePaneMaximize = ${functionSource('togglePaneMaximize')};
         var exitPaneMaximize = ${functionSource('exitPaneMaximize')};
         return { effectivePaneRoot, scopedPaneRoot, cyclePaneSpan, togglePaneMaximize,
                  exitPaneMaximize };`,
      );
      return factory(
        PsychePanes,
        () => layout,
        () => layout,
        { activeThreadId: 'thread-a', ...(extras.state as object ?? {}) },
        extras.focusThread ?? (() => undefined),
        extras.renderPaneWorkspace ?? (() => undefined),
        extras.paneSurfaceFocusEligible ?? (() => true),
        sets,
      ) as {
        effectivePaneRoot: (value: Layout) => Record<string, unknown> | null;
        scopedPaneRoot: (value: Layout) => Record<string, unknown> | null;
        cyclePaneSpan: (thread: { id: string }) => void;
        togglePaneMaximize: (thread: { id: string }) => void;
        exitPaneMaximize: () => boolean;
      };
    }

    it('resolves the recorded return pane, then an available pane when Files is absent', () => {
      const layout: Layout = { root: tree(), focusedLeafId: 'leaf-b' };
      const threads = new Map([
        ['thread-a', {
          id: 'thread-a', projectId: 'project', worktreePath: '/repo', hidden: false,
        }],
        ['thread-b', {
          id: 'thread-b', projectId: 'project', worktreePath: '/repo', hidden: false,
        }],
      ]);
      const project = { id: 'project' };
      const fileFocusThreadIsAvailable = compileFunction<
        (
          thread: Record<string, unknown> | null,
          root: Record<string, unknown>,
          value: typeof project,
          workspaceRoot: string,
        ) => boolean
      >(functionSource('fileFocusThreadIsAvailable'), { PsychePanes });
      const resolveFileFocusThreadId = compileFunction<
        (preferredId?: string | null) => string | null
      >(functionSource('resolveFileFocusThreadId'), {
        activeProject: () => project,
        activeWorkspaceRoot: () => '/repo',
        activePaneLayout: () => layout,
        scopedPaneRoot: (value: Layout) => value.root,
        activeFilesPane: () => null,
        findThread: (id: string) => threads.get(id) || null,
        PsychePanes,
        fileFocusThreadIsAvailable,
      });

      expect(resolveFileFocusThreadId('thread-a')).toBe('thread-a');
      threads.get('thread-a')!.hidden = true;
      expect(resolveFileFocusThreadId('thread-a')).toBe('thread-b');
      layout.focusedLeafId = 'leaf-missing';
      expect(resolveFileFocusThreadId('thread-a')).toBe('thread-b');
      threads.get('thread-b')!.hidden = true;
      expect(resolveFileFocusThreadId('thread-a')).toBeNull();
    });

    it('lists the active file before pane entries in the minimap helper', () => {
      const threads = new Map([
        ['thread-a', { id: 'thread-a', name: 'Agent', status: 'running' }],
        [
          'thread-b',
          {
            id: 'thread-b',
            name: 'Tests',
            status: 'running',
            needsAttention: true,
            attentionReason: 'waiting-on-user',
          },
        ],
      ]);
      const layout: Layout = {
        root: PsychePanes.insertBelow(
          PsychePanes.createLeaf('leaf-a', 'thread-a'),
          'leaf-a',
          PsychePanes.createLeaf('leaf-b', 'thread-b'),
          'split-a',
        ),
        focusedLeafId: 'leaf-a',
      };
      const paneMinimapItems = compileFunction<
        (value: Layout, activeFile: { id: string; name: string; rel: string } | null) => Array<unknown>
      >(functionSource('paneMinimapItems'), {
        scopedPaneRoot: (value: Layout) => value.root,
        PsychePanes,
        findThread: (id: string) => threads.get(id) || null,
        canvasSurfaceById: (id: string) => threads.get(id) || null,
        PsycheSessions: { attentionLabel: () => 'Waiting for you' },
      });

      expect(paneMinimapItems(layout, {
        id: 'file-a',
        name: 'Button.tsx',
        rel: 'src/Button.tsx',
      })).toEqual([
        {
          kind: 'file',
          id: 'file-a',
          label: 'Button.tsx',
          detail: 'src/Button.tsx',
          current: true,
          thread: null,
        },
        {
          kind: 'pane',
          id: 'thread-a',
          label: 'Agent',
          detail: 'running',
          current: false,
          thread: threads.get('thread-a'),
        },
        {
          kind: 'pane',
          id: 'thread-b',
          label: 'Tests',
          detail: 'running · Waiting for you',
          current: false,
          thread: threads.get('thread-b'),
        },
      ]);
    });

    it('keeps the Files pane in the minimap while another pane is maximized', () => {
      const thread = { id: 'thread-a', name: 'Agent', status: 'running' };
      const filesPane = {
        id: 'files-project-repo',
        kind: 'files',
        name: 'Files',
        activeFileId: 'file-a',
        workspaceRoot: '/repo',
      };
      const file = {
        id: 'file-a',
        name: 'Button.tsx',
        rel: 'src/Button.tsx',
      };
      const layout: Layout = {
        root: PsychePanes.insertBelow(
          PsychePanes.createLeaf('leaf-a', thread.id),
          'leaf-a',
          PsychePanes.createLeaf('leaf-files', filesPane.id),
          'split-files',
        ),
        focusedLeafId: 'leaf-a',
        maximizedLeafId: 'leaf-a',
      };
      const paneMinimapItems = compileFunction<
        (value: Layout, activeFile: typeof file | null) => Array<unknown>
      >(functionSource('paneMinimapItems'), {
        scopedPaneRoot: (value: Layout) => value.root,
        PsychePanes,
        findThread: (id: string) => id === thread.id ? thread : null,
        canvasSurfaceById: (id: string) => {
          if (id === thread.id) return thread;
          if (id === filesPane.id) return filesPane;
          return null;
        },
        findOpenFile: (id: string) => id === file.id ? file : null,
        PsycheSessions: { attentionLabel: () => '' },
      });

      expect(paneMinimapItems(layout, null)).toEqual([
        {
          kind: 'pane',
          id: thread.id,
          label: 'Agent',
          detail: 'running',
          current: true,
          thread,
        },
        {
          kind: 'file',
          id: file.id,
          label: 'Button.tsx',
          detail: 'src/Button.tsx',
          current: false,
          thread: null,
          surface: filesPane,
        },
      ]);
    });

      it('cycles tiled → full column → full row → tiled without editing the tiled tree', () => {
        const layout: Layout = { root: tree(), focusedLeafId: 'leaf-a' };
        const snapshot = JSON.stringify(layout.root);
        const helpers = compileModeHelpers(layout);

      expect(helpers.effectivePaneRoot(layout)).toBe(layout.root);

      helpers.cyclePaneSpan({ id: 'thread-a' });
      expect(layout.spanMode).toBe('column');
      // Mode "column" means the pane gets a column, so the top split runs across.
      expect(helpers.effectivePaneRoot(layout)).toMatchObject({ orientation: 'row' });

      helpers.cyclePaneSpan({ id: 'thread-a' });
      expect(layout.spanMode).toBe('row');
      expect(helpers.effectivePaneRoot(layout)).toMatchObject({ orientation: 'column' });

      helpers.cyclePaneSpan({ id: 'thread-a' });
      expect(layout.spanMode).toBeNull();
      expect(helpers.effectivePaneRoot(layout)).toBe(layout.root);
      expect(JSON.stringify(layout.root)).toBe(snapshot);
    });

    it('restarts the cycle when a different pane is spanned', () => {
      const layout: Layout = { root: tree(), focusedLeafId: 'leaf-a' };
      const helpers = compileModeHelpers(layout, { state: { activeThreadId: 'thread-a' } });

      helpers.cyclePaneSpan({ id: 'thread-a' });
      helpers.cyclePaneSpan({ id: 'thread-a' });
      expect(layout.spanMode).toBe('row');

      // Spanning a different pane starts from the first mode again rather than
      // inheriting where the previous pane had got to — otherwise one click on
      // a fresh pane could land it straight back in tiled.
      helpers.cyclePaneSpan({ id: 'thread-b' });
      expect(layout.spanMode).toBe('column');
      expect(layout.focusedLeafId).toBe('leaf-b');
    });

    it('caches the derived tree until membership or the spanned pane changes', () => {
      const layout: Layout = { root: tree(), focusedLeafId: 'leaf-a', spanMode: 'column' };
      const helpers = compileModeHelpers(layout);

      const first = helpers.effectivePaneRoot(layout);
      // Same inputs: the same object, so a divider drag on it survives a render.
      expect(helpers.effectivePaneRoot(layout)).toBe(first);

      layout.focusedLeafId = 'leaf-b';
      expect(helpers.effectivePaneRoot(layout)).not.toBe(first);
    });

    it('renders only the maximised pane and restores the tiling on exit', () => {
      const layout: Layout = { root: tree(), focusedLeafId: 'leaf-a' };
      const helpers = compileModeHelpers(layout);

      helpers.togglePaneMaximize({ id: 'thread-b' });
      expect(layout.maximizedLeafId).toBe('leaf-b');
      const maximized = helpers.effectivePaneRoot(layout) as unknown as Leaf;
      expect(maximized.type).toBe('leaf');
      expect(maximized.threadId).toBe('thread-b');

      expect(helpers.exitPaneMaximize()).toBe(true);
      expect(layout.maximizedLeafId).toBeNull();
      expect(helpers.effectivePaneRoot(layout)).toBe(layout.root);
      // Nothing to leave: esc must fall through to the next cascade step.
      expect(helpers.exitPaneMaximize()).toBe(false);
    });

    it('drops a maximised pane that is no longer in the tree', () => {
      const layout: Layout = {
        root: tree(), focusedLeafId: 'leaf-a', maximizedLeafId: 'leaf-gone',
      };
      const helpers = compileModeHelpers(layout);

      expect(helpers.effectivePaneRoot(layout)).toBe(layout.root);
      expect(layout.maximizedLeafId).toBeNull();
    });

    it('maximising wins over spanning, so focus mode is always one pane', () => {
      const layout: Layout = {
        root: tree(), focusedLeafId: 'leaf-a', spanMode: 'column', maximizedLeafId: 'leaf-a',
      };
      const helpers = compileModeHelpers(layout);

      expect((helpers.effectivePaneRoot(layout) as unknown as Leaf).type).toBe('leaf');
    });

    it('resizes the derived tree while spanning so visible dividers move', () => {
      expect(functionSource('updateActiveSplit'))
        .toMatch(/var spanning = Boolean\(layout\.spanMode\)[\s\S]*if \(spanning\) layout\.spanRoot = nextRoot;/);
    });

    describe('focus-set scoping', () => {
      const set = (threadIds: string[]): FocusSet => ({
        id: 'set-1', index: 1, name: 'Set 1', key: 'k', threadIds,
      });

      it('draws only the set\'s panes without editing the tiling', () => {
        const layout: Layout = { root: tree(), focusedLeafId: 'leaf-a', activeSetId: 'set-1' };
        const snapshot = JSON.stringify(layout.root);
        const helpers = compileModeHelpers(layout, {}, [set(['thread-b'])]);

        const scoped = helpers.effectivePaneRoot(layout) as unknown as Leaf;
        expect(scoped.type).toBe('leaf');
        expect(scoped.threadId).toBe('thread-b');
        expect(JSON.stringify(layout.root)).toBe(snapshot);
      });

      it('stops scoping when the set has lost every pane', () => {
        const layout: Layout = { root: tree(), focusedLeafId: 'leaf-a', activeSetId: 'set-1' };
        const helpers = compileModeHelpers(layout, {}, [set([])]);

        expect(helpers.effectivePaneRoot(layout)).toBe(layout.root);
        expect(layout.activeSetId).toBeNull();
      });

      it('stops scoping when the set names panes that are no longer tiled', () => {
        const layout: Layout = { root: tree(), focusedLeafId: 'leaf-a', activeSetId: 'set-1' };
        const helpers = compileModeHelpers(layout, {}, [set(['thread-gone'])]);

        expect(helpers.effectivePaneRoot(layout)).toBe(layout.root);
        expect(layout.activeSetId).toBeNull();
      });

      it('ignores an activeSetId that names no set at all', () => {
        const layout: Layout = { root: tree(), focusedLeafId: 'leaf-a', activeSetId: 'ghost' };
        const helpers = compileModeHelpers(layout, {}, []);

        expect(helpers.effectivePaneRoot(layout)).toBe(layout.root);
        expect(layout.activeSetId).toBeNull();
      });

      it('spans within the set, not around it', () => {
        // Three panes, two of them in the set: spanning inside the set must
        // stack only the set's other member beside the spanned pane.
        const root = PsychePanes.insertBelow(
          tree(), 'leaf-b', PsychePanes.createLeaf('leaf-c', 'thread-c'), 'split-2',
        );
        const layout: Layout = {
          root, focusedLeafId: 'leaf-a', spanMode: 'column', activeSetId: 'set-1',
        };
        const helpers = compileModeHelpers(layout, {}, [set(['thread-a', 'thread-c'])]);

        const spanned = helpers.effectivePaneRoot(layout);
        expect(PsychePanes.leafIds(spanned)).toEqual(['leaf-a', 'leaf-c']);
      });

      it('keeps focus mode above scoping — one pane means one pane', () => {
        const layout: Layout = {
          root: tree(), focusedLeafId: 'leaf-a', activeSetId: 'set-1', maximizedLeafId: 'leaf-a',
        };
        const helpers = compileModeHelpers(layout, {}, [set(['thread-b'])]);

        const shown = helpers.effectivePaneRoot(layout) as unknown as Leaf;
        expect(shown.threadId).toBe('thread-a');
      });
    });
  });

  describe('pane frame', () => {
    it('gives terminal headers six tracks and web/tool panes their own five-track override', () => {
      expect(stylesCss).toMatch(
        /\.terminal-pane-header\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*auto minmax\(0, 1fr\) auto auto auto auto;/s,
      );
      expect(stylesCss).toMatch(
        /\.terminal-pane:is\(\.is-web,\s*\.is-tool\)\s+\.terminal-pane-header\s*\{[^}]*grid-template-columns:\s*auto minmax\(0, 1fr\) auto auto auto;/s,
      );
      expect(functionSource('mountTerminal')).toMatch(
        /header\.appendChild\(glyph\);[\s\S]*header\.appendChild\(label\);[\s\S]*header\.appendChild\(attention\);[\s\S]*header\.appendChild\(hide\);[\s\S]*header\.appendChild\(maximize\);[\s\S]*header\.appendChild\(close\)/,
      );
    });

    it('degrades on its own width rather than the window\'s', () => {
      expect(stylesCss).toMatch(/\.terminal-pane\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*pane;/s);
      expect(stylesCss).toMatch(/@container pane \(max-width: 460px\)\s*\{\s*\.terminal-pane-meta\s*\{\s*display:\s*none;/);
      expect(stylesCss).toMatch(/@container pane \(max-width: 300px\)/);
    });

    it('keeps the CSS pane floor and the tree\'s minimums in agreement', () => {
      expect(stylesCss).toMatch(/--pane-min-w:\s*200px;/);
      expect(stylesCss).toMatch(/--pane-min-h:\s*137px;/);
      expect(stylesCss).toMatch(/\.terminal-pane\s*\{[^}]*min-width:\s*var\(--pane-min-w\);[^}]*min-height:\s*var\(--pane-min-h\);/s);
    });

    it('renders exception status as pane glow instead of a header status chip', () => {
      const legacyStatusToken = ['terminal', 'pane', 'status'].join('-');
      const startingSelector =
        '.terminal-pane-branch[data-status="starting"]';
      const failedSelector =
        '.terminal-pane-branch[data-status="failed"]';
      const exitedSelector =
        '.terminal-pane-branch[data-status="exited"]';
      const glowSelector =
        '.terminal-pane-branch:is([data-status="starting"], [data-status="failed"], [data-status="exited"])';
      const rootStartingSelector =
        '.terminal-host > .terminal-pane[data-status="starting"]:not(.needs-attention)';
      const rootFailedSelector =
        '.terminal-host > .terminal-pane[data-status="failed"]:not(.needs-attention)';
      const rootExitedSelector =
        '.terminal-host > .terminal-pane[data-status="exited"]:not(.needs-attention)';
      const rootGlowSelector =
        '.terminal-host > .terminal-pane:is([data-status="starting"], [data-status="failed"], [data-status="exited"]):not(.needs-attention)';
      const focusedRootGlowSelector =
        '.terminal-host > .terminal-pane.focused:is([data-status="starting"], [data-status="failed"], [data-status="exited"]):not(.needs-attention)';

      expect(functionSource('mountTerminal')).not.toContain(legacyStatusToken);
      expect(functionSource('mountBrowserPane')).not.toContain(legacyStatusToken);
      expect(functionSource('mountToolPane')).not.toContain(legacyStatusToken);
      expect(stylesCss).not.toContain(legacyStatusToken);
      expect(stylesCss).not.toMatch(/\.terminal-pane-branch:has\(/);
      expect(cssDeclarations(startingSelector).get('--pane-status-rgb')).toBe('251, 191, 36');
      expect(cssDeclarations(failedSelector).get('--pane-status-rgb')).toBe('248, 113, 113');
      expect(cssDeclarations(exitedSelector).get('--pane-status-rgb')).toBe('138, 132, 153');
      expect(cssDeclarations(rootStartingSelector).get('--pane-status-rgb')).toBe('251, 191, 36');
      expect(cssDeclarations(rootFailedSelector).get('--pane-status-rgb')).toBe('248, 113, 113');
      expect(cssDeclarations(rootExitedSelector).get('--pane-status-rgb')).toBe('138, 132, 153');
      expect(stylesCss).not.toMatch(/\[data-status="running"\]/);
      expect(cssDeclarations(glowSelector)).toEqual(new Map([
        ['position', 'relative'],
        ['z-index', '1'],
        ['border-radius', '4px'],
        [
          'box-shadow',
          '0 0 0 1px rgba(var(--pane-status-rgb), 0.2), 0 0 12px rgba(var(--pane-status-rgb), 0.24)',
        ],
      ]));
      expect(cssDeclarations(rootGlowSelector)).toEqual(new Map([
        [
          'box-shadow',
          '0 0 0 1px rgba(var(--pane-status-rgb), 0.2), 0 0 12px rgba(var(--pane-status-rgb), 0.24)',
        ],
      ]));
      expect(cssDeclarations(focusedRootGlowSelector)).toEqual(new Map([
        ['border-color', 'rgba(var(--rgb-accent), 0.55)'],
        [
          'box-shadow',
          '0 0 0 1px rgba(var(--rgb-accent), 0.22), 0 0 12px rgba(var(--pane-status-rgb), 0.24)',
        ],
      ]));
      expect(cssDeclarations('.terminal-pane.focused')).toEqual(new Map([
        ['border-color', 'rgba(var(--rgb-accent), 0.55)'],
        ['box-shadow', '0 0 0 1px rgba(var(--rgb-accent), 0.22)'],
      ]));
      expect(() => cssDeclarations(
        '.terminal-pane:is([data-status="starting"], [data-status="failed"], [data-status="exited"]):not(.needs-attention)',
      )).toThrow();
      expect(() => cssDeclarations(
        '.terminal-pane.focused:is([data-status="starting"], [data-status="failed"], [data-status="exited"]):not(.needs-attention)',
      )).toThrow();
    });

    it('double-clicking the header enters focus mode, but not on its buttons', () => {
      expect(functionSource('mountTerminal')).toMatch(
        /header\.addEventListener\("dblclick"[\s\S]*closest\("button"\)\) return;[\s\S]*togglePaneMaximize\(thread\)/,
      );
    });
  });
  it('restores project focus-set membership when pane teardown rolls back', async () => {
    const project = {
      id: 'project',
      root: '/repo',
      name: 'Repo',
      closing: false,
    };
    const first = { id: 'first', projectId: project.id, worktreePath: '/repo' };
    const second = { id: 'second', projectId: project.id, worktreePath: '/repo' };
    const state = {
      activeProjectId: project.id,
      activeThreadId: first.id,
      activeFileId: null,
      projects: [project],
      threads: [first, second],
      openFiles: [],
    };
    const focusSets = [{
      id: 'set-1',
      key: 'project\u0000/repo',
      name: 'Set 1',
      index: 1,
      threadIds: [first.id],
    }];
    const removeProject = compileFunction<(
      id: string,
    ) => Promise<boolean>>(functionSource('removeProject'), {
      findProject: () => project,
      state,
      focusSets,
      fileNavigationInFlight: false,
      fileDecisionInFlight: false,
      guardDirtyFiles: async () => true,
      covenDiscovery: {},
      PsycheSessions: { invalidateCovenRequests: (value: unknown) => value },
      closeThread: async (id: string) => {
        if (id === first.id) {
          state.threads = state.threads.filter(thread => thread.id !== id);
          focusSets.splice(0, focusSets.length);
          return true;
        }
        return false;
      },
      invoke: async () => true,
      setStatus: () => undefined,
      startCovenPolling: () => undefined,
      setActiveProject: async () => true,
      renderPaneWorkspace: () => undefined,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      syncPaneMetricsVisibility: () => undefined,
      syncProjectBrowser: () => undefined,
      saveWorkspaceNow: async () => true,
      saveWorkspaceSoon: () => undefined,
      refreshStatusController: () => undefined,
      fileViewEl: null,
      terminalHost: null,
    });

    await expect(removeProject(project.id)).resolves.toBe(false);

    expect(state.threads).toEqual([first, second]);
    expect(focusSets).toEqual([{
      id: 'set-1',
      key: 'project\u0000/repo',
      name: 'Set 1',
      index: 1,
      threadIds: [first.id],
    }]);
  });

  it('restores a project without revoking authority when removal persistence fails', async () => {
    const project: {
      id: string;
      root: string;
      name: string;
      closing?: boolean;
    } = {
      id: 'project',
      root: '/repo',
      name: 'Repo',
    };
    const file = {
      id: 'file',
      projectId: project.id,
      workspaceRoot: project.root,
    };
    const state = {
      activeProjectId: project.id,
      activeThreadId: null,
      activeFileId: file.id,
      projects: [project],
      threads: [],
      openFiles: [file],
    };
    const fileViewEl = { hidden: false };
    const statuses: Array<[string, string]> = [];
    let saveAttempts = 0;
    let revokeAttempts = 0;
    let fileRenderCount = 0;
    const removeProject = compileFunction<(
      id: string,
    ) => Promise<boolean>>(functionSource('removeProject'), {
      findProject: () => project,
      state,
      fileNavigationInFlight: false,
      fileDecisionInFlight: false,
      guardDirtyFiles: async () => true,
      covenDiscovery: {},
      PsycheSessions: { invalidateCovenRequests: (value: unknown) => value },
      closeThread: async () => true,
      beginWorkspaceSaveCriticalSection: async () => ({}),
      flushWorkspaceSaveCriticalSection: async () => {
        saveAttempts += 1;
        if (saveAttempts === 1) throw new Error('disk full');
      },
      finishWorkspaceSaveCriticalSection: async () => { saveAttempts += 1; },
      invoke: async () => {
        revokeAttempts += 1;
      },
      setStatus: (message: string, level: string) => {
        statuses.push([message, level]);
      },
      startCovenPolling: () => undefined,
      setActiveProject: async () => true,
      renderPaneWorkspace: () => undefined,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      syncPaneMetricsVisibility: () => undefined,
      syncProjectBrowser: () => undefined,
      saveWorkspaceSoon: () => undefined,
      refreshStatusController: () => undefined,
      fileViewEl,
      renderFileView: () => { fileRenderCount += 1; },
      terminalHost: null,
    });

    await expect(removeProject(project.id)).resolves.toBe(false);

    expect(saveAttempts).toBe(2);
    expect(revokeAttempts).toBe(0);
    expect(project.closing).toBe(false);
    expect(state.projects).toEqual([project]);
    expect(state.openFiles).toEqual([file]);
    expect(state.activeFileId).toBe(file.id);
    expect(fileViewEl.hidden).toBe(false);
    expect(fileRenderCount).toBe(1);
    expect(statuses.at(-1)).toEqual([
      'failed to save removal of Repo; the project was restored: Error: disk full',
      'error',
    ]);
  });

  it('keeps exited panes removed when native project authority revocation fails', async () => {
    const project = {
      id: 'project',
      root: '/repo',
      name: 'Repo',
      lastActiveThreadId: 'thread',
      closing: false,
    };
    const thread = {
      id: 'thread',
      projectId: project.id,
      worktreePath: '/repo',
      name: 'Shell',
      kind: 'shell',
      launch: { launchKind: 'shell' },
      persistentLive: true,
      spawning: false,
      closeStarted: false,
      closing: false,
    };
    const state = {
      activeProjectId: project.id,
      activeThreadId: thread.id as string | null,
      activeFileId: null,
      projects: [project],
      threads: [thread],
      openFiles: [],
    };
    const statuses: Array<[string, string]> = [];
    let saves = 0;
    let revokeAttempts = 0;
    let quarantined = false;
    const removeProject = compileFunction<(
      id: string,
    ) => Promise<boolean>>(functionSource('removeProject'), {
      findProject: () => project,
      state,
      fileNavigationInFlight: false,
      fileDecisionInFlight: false,
      guardDirtyFiles: async () => true,
      covenDiscovery: {},
      PsycheSessions: { invalidateCovenRequests: (value: unknown) => value },
      closeThread: async () => {
        thread.closeStarted = true;
        thread.closing = true;
        state.threads = [];
        state.activeThreadId = null;
        return true;
      },
      invoke: async () => {
        revokeAttempts += 1;
        throw new Error('native bridge unavailable');
      },
      waitForProjectCloseRetry: async () => undefined,
      quarantineNativeProjectRevocation: () => { quarantined = true; },
      createThreadPtyIoQueue: () => ({ closed: false }),
      setStatus: (message: string, level: string) => {
        statuses.push([message, level]);
      },
      startCovenPolling: () => undefined,
      setActiveProject: async () => true,
      renderPaneWorkspace: () => undefined,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      syncPaneMetricsVisibility: () => undefined,
      syncProjectBrowser: () => undefined,
      beginWorkspaceSaveCriticalSection: async () => ({}),
      flushWorkspaceSaveCriticalSection: async () => { saves += 1; },
      finishWorkspaceSaveCriticalSection: async () => { saves += 1; },
      saveWorkspaceSoon: () => undefined,
      refreshStatusController: () => undefined,
      fileViewEl: null,
      terminalHost: null,
    });

    await expect(removeProject(project.id)).resolves.toBe(false);

    expect(saves).toBe(2);
    expect(revokeAttempts).toBe(3);
    expect(quarantined).toBe(true);
    expect(state.projects).toEqual([]);
    expect(state.threads).toEqual([]);
    expect(state.activeThreadId).toBeNull();
    expect(statuses.at(-1)?.[0]).toContain(
      'was removed from the workspace, but native project authority revocation failed after 3 attempts',
    );
  });

  it('refuses project removal while a native project session is being created', async () => {
    const project = {
      id: 'project',
      root: '/repo',
      name: 'Repo',
      localSessionCreatesInFlight: 1,
    };
    const state = {
      activeProjectId: project.id,
      activeThreadId: null,
      activeFileId: null,
      projects: [project],
      threads: [],
      openFiles: [],
    };
    let revokeAttempts = 0;
    const removeProject = compileFunction<(
      id: string,
    ) => Promise<boolean>>(functionSource('removeProject'), {
      findProject: () => project,
      state,
      fileNavigationInFlight: false,
      fileDecisionInFlight: false,
      guardDirtyFiles: async () => true,
      projectNativeSessionCreateCount: () => project.localSessionCreatesInFlight,
      covenDiscovery: {},
      PsycheSessions: { invalidateCovenRequests: (value: unknown) => value },
      closeThread: async () => true,
      invoke: async () => {
        revokeAttempts += 1;
      },
      setStatus: () => undefined,
      startCovenPolling: () => undefined,
      setActiveProject: async () => true,
      renderPaneWorkspace: () => undefined,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      syncPaneMetricsVisibility: () => undefined,
      syncProjectBrowser: () => undefined,
      saveWorkspaceSoon: () => undefined,
      refreshStatusController: () => undefined,
      fileViewEl: null,
      terminalHost: null,
    });

    await expect(removeProject(project.id)).resolves.toBe(false);
    expect(revokeAttempts).toBe(0);
    expect(state.projects).toEqual([project]);
  });
});
