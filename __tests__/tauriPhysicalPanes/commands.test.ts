import { describe, expect, it } from 'vitest';
import {
  mainJs,
  functionSource,
  compileFunction,
} from './fixtures.js';

describe('Tauri physical terminal panes', () => {
  it('routes /new-thread through ensureProjectCoven(activeProject())', async () => {
    const project = { id: 'project', root: '/repo' };
    let ensured: typeof project | null = null;
    const result = { kind: 'coven-code' };
    const runNewThreadCommand = compileFunction<() => Promise<typeof result | null>>(
      functionSource('runNewThreadCommand'),
      {
        activeProject: () => project,
        ensureProjectCoven: async (value: typeof project | null) => {
          ensured = value;
          return result;
        },
      },
    );
    await expect(runNewThreadCommand()).resolves.toBe(result);
    expect(ensured).toBe(project);
    expect(mainJs).toMatch(/cmd: "\/new-thread"[\s\S]*?run: runNewThreadCommand/);
  });

  it('resolves null from /new-thread when there is no active project', async () => {
    let ensured: null = null;
    const runNewThreadCommand = compileFunction<() => Promise<null>>(
      functionSource('runNewThreadCommand'),
      {
        activeProject: () => null,
        ensureProjectCoven: async (value: null) => {
          ensured = value;
          return null;
        },
      },
    );
    await expect(runNewThreadCommand()).resolves.toBeNull();
    expect(ensured).toBeNull();
  });

  it('accepts guarded /new-psyche creation with its distinct spawn path', async () => {
    const terminalHost = { hidden: true };
    let spawned = 0;
    const runNewPsycheCommand = compileFunction<() => Promise<{ kind: string } | null>>(
      functionSource('runNewPsycheCommand'),
      {
        prepareDefaultThreadCreation: async () => {
          terminalHost.hidden = false;
          return true;
        },
        spawnPsycheThread: () => {
          expect(terminalHost.hidden).toBe(false);
          spawned += 1;
          return { kind: 'psyche' };
        },
      },
    );
    await expect(runNewPsycheCommand()).resolves.toEqual({ kind: 'psyche' });
    expect(spawned).toBe(1);
    expect(mainJs).toMatch(/cmd: "\/new-psyche"[\s\S]*?run: runNewPsycheCommand/);
  });

  it('cancels /new-psyche without creating a thread or PTY', async () => {
    let spawned = 0;
    const runNewPsycheCommand = compileFunction<() => Promise<null>>(
      functionSource('runNewPsycheCommand'),
      {
        prepareDefaultThreadCreation: async () => false,
        spawnPsycheThread: () => { spawned += 1; return { kind: 'wrong' }; },
      },
    );
    await expect(runNewPsycheCommand()).resolves.toBeNull();
    expect(spawned).toBe(0);
  });
});
