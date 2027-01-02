import { describe, expect, test } from 'vitest';

import {
  DEFAULT_METRIC_ORDER,
  METRICS,
  chooseVisibleMetrics,
  createActivityTracker,
  createFrameSampler,
  evaluateSeverity,
  flushActivity,
  formatLiveDiagnostics,
  median,
  normalizePreferences,
  noteOperation,
  notePtyChunk,
  pushTrend,
  samplingDelay,
  sparklinePath,
  summarizeWorkspace,
} from '../native/desktop/psyche-build-tauri/web/status/status-model.mjs';

describe('tauri footer status model', () => {
  test('sanitizes preferences and restores the required connection metric', () => {
    expect(DEFAULT_METRIC_ORDER).toEqual([
      'connection',
      'agents',
      'shells',
      'tasks',
      'performance',
      'fps',
      'activity',
    ]);
    expect(METRICS.fps.panel).toBe('performance');
    expect(METRICS.performance.tooltip).toMatch(/80% CPU|85% memory/i);
    expect(METRICS.performance.tooltip).toMatch(/used\/total memory ratio/i);
    expect(METRICS.fps.tooltip).toMatch(/45 FPS|32 ?ms/i);
    expect(METRICS.activity.tooltip).toMatch(/1,?000 lines\/s|4x/i);

    expect(normalizePreferences({
      version: 9,
      visible: ['fps', 'unknown', 'fps'],
      order: ['activity', 'unknown', 'fps', 'activity'],
      pinned: ['unknown', 'fps', 'fps'],
      scope: 'elsewhere',
    })).toEqual({
      version: 1,
      visible: ['fps', 'connection'],
      order: ['activity', 'fps', 'connection', 'agents', 'shells', 'tasks', 'performance'],
      pinned: ['fps'],
      scope: 'workspace',
    });
    expect(normalizePreferences(undefined)).toMatchObject({
      version: 1,
      visible: DEFAULT_METRIC_ORDER,
      order: DEFAULT_METRIC_ORDER,
      pinned: [],
      scope: 'workspace',
    });
    expect(normalizePreferences({
      visible: ['connection'],
      pinned: ['fps'],
    })).toMatchObject({
      visible: ['connection', 'fps'],
      pinned: ['fps'],
    });
  });

  test('normalizes process-backed tasks, de-duplicates remote attachments, and merges metadata', () => {
    const summary = summarizeWorkspace({
      now: 20_000,
      activeThreadId: 'agent',
      threads: [
        {
          id: 'agent',
          name: 'Nova',
          kind: 'coven-attach',
          status: 'running',
          covenSessionId: 'session-1',
          currentTask: 'Local fallback',
          startedAt: 5_000,
          needsAttention: true,
          processBacked: true,
        },
        {
          id: 'shell',
          name: 'Tests',
          kind: 'shell',
          status: 'exited',
          startedAt: 1_000,
          finishedAt: 10_000,
          exitCode: 1,
          processBacked: true,
        },
        {
          id: 'build',
          name: 'Build',
          kind: 'exec',
          status: 'running',
          startedAt: 8_000,
          processBacked: true,
        },
        {
          id: 'web',
          name: 'Web',
          kind: 'web',
          status: 'running',
          processBacked: false,
        },
      ],
      covenSessions: [
        {
          id: 'session-1',
          title: 'Nova remote',
          harness: 'claude',
          status: 'waiting',
          model: 'claude-sonnet',
          currentTask: 'Reviewing tests',
          inputTokens: 120,
          outputTokens: 40,
          createdAt: '2026-08-10T15:48:00.000Z',
        },
        {
          id: 'session-2',
          title: 'Codex',
          harness: 'codex',
          status: 'running',
          model: 'gpt-5.5',
          currentTask: 'Answering follow-up',
          inputTokens: 12,
          outputTokens: 34,
        },
        {
          id: 'session-3',
          title: 'Archived task',
          status: 'archived',
          createdAt: '2026-08-10T15:00:00.000Z',
          archivedAt: '2026-08-10T15:15:00.000Z',
        },
      ],
    });

    expect(summary.agents).toHaveLength(2);
    expect(summary.shells).toEqual([]);
    expect(summary.tasks.map((task) => task.status).sort()).toEqual([
      'completed',
      'failed',
      'running',
      'running',
      'waiting',
    ]);
    expect(summary.counts).toEqual({
      agents: 2,
      shells: 0,
      running: 2,
      waiting: 1,
      failed: 1,
    });
    expect(summary.agents.find((agent) => agent.id === 'local:agent')).toMatchObject({
      harness: 'claude',
      model: 'claude-sonnet',
      currentTask: 'Reviewing tests',
      tokens: { input: 120, output: 40 },
      status: 'waiting',
      runtimeMs: 15_000,
    });
    expect(summary.agents.find((agent) => agent.id === 'coven:session-2')).toMatchObject({
      name: 'Codex',
      model: 'gpt-5.5',
      currentTask: 'Answering follow-up',
      tokens: { input: 12, output: 34 },
      status: 'running',
      runtimeMs: null,
    });
    expect(summary.tasks.find((task) => task.id === 'coven:session-3')?.runtimeMs).toBe(900_000);
  });

  test('keeps live remote agents visible when an attached local pane has already completed', () => {
    const summary = summarizeWorkspace({
      now: 20_000,
      threads: [
        {
          id: 'agent',
          name: 'Nova local',
          kind: 'coven-attach',
          status: 'exited',
          exitCode: 0,
          covenSessionId: 'session-1',
          startedAt: 5_000,
          finishedAt: 12_000,
          processBacked: true,
        },
      ],
      covenSessions: [
        {
          id: 'session-1',
          title: 'Nova remote',
          harness: 'claude',
          status: 'running',
          currentTask: 'Reviewing follow-up',
          createdAt: 8_000,
        },
      ],
    });

    expect(summary.agents).toEqual([
      expect.objectContaining({
        id: 'coven:session-1',
        name: 'Nova remote',
        harness: 'claude',
        currentTask: 'Reviewing follow-up',
        status: 'running',
        threadId: null,
      }),
    ]);
    expect(summary.tasks).toEqual([
      expect.objectContaining({
        id: 'local:agent',
        name: 'Nova local',
        status: 'completed',
        runtimeMs: 7_000,
        threadId: 'agent',
      }),
    ]);
    expect(summary.counts).toEqual({
      agents: 1,
      shells: 0,
      running: 0,
      waiting: 0,
      failed: 0,
    });
  });

  test('ignores non-counted pane session ids when deciding which remote sessions are attached', () => {
    const summary = summarizeWorkspace({
      now: 20_000,
      threads: [
        {
          id: 'web-pane',
          name: 'Dashboard',
          kind: 'web',
          status: 'running',
          covenSessionId: 'session-web',
          processBacked: false,
        },
        {
          id: 'build-pane',
          name: 'Build',
          kind: 'exec',
          status: 'running',
          covenSessionId: 'session-exec',
          processBacked: true,
        },
      ],
      covenSessions: [
        {
          id: 'session-web',
          title: 'Remote web session',
          status: 'running',
          currentTask: 'Streaming logs',
          createdAt: 5_000,
        },
        {
          id: 'session-exec',
          title: 'Remote exec session',
          status: 'waiting',
          currentTask: 'Reviewing build',
          createdAt: 7_000,
        },
      ],
    });

    expect(summary.agents).toEqual([
      expect.objectContaining({
        id: 'coven:session-web',
        name: 'Remote web session',
        status: 'running',
      }),
      expect.objectContaining({
        id: 'coven:session-exec',
        name: 'Remote exec session',
        status: 'waiting',
      }),
    ]);
    expect(summary.tasks).toEqual([
      expect.objectContaining({
        id: 'local:build-pane',
        name: 'Build',
        status: 'running',
      }),
      expect.objectContaining({
        id: 'coven:session-web',
        name: 'Remote web session',
        status: 'running',
      }),
      expect.objectContaining({
        id: 'coven:session-exec',
        name: 'Remote exec session',
        status: 'waiting',
      }),
    ]);
  });

  test('keeps only running shell panes in the shell summary', () => {
    const summary = summarizeWorkspace({
      now: 5_000,
      threads: [
        {
          id: 'shell-live',
          name: 'Shell live',
          kind: 'shell',
          status: 'running',
          processBacked: true,
          startedAt: 1_000,
        },
        {
          id: 'shell-done',
          name: 'Shell done',
          kind: 'shell',
          status: 'exited',
          processBacked: true,
          startedAt: 1_000,
          finishedAt: 4_000,
          exitCode: 0,
        },
        {
          id: 'git-pane',
          name: 'Git',
          kind: 'git',
          status: 'running',
          processBacked: false,
        },
      ],
      covenSessions: [],
    });

    expect(summary.shells).toEqual([
      {
        id: 'shell-live',
        name: 'Shell live',
        status: 'running',
        runtimeMs: 4_000,
        threadId: 'shell-live',
      },
    ]);
    expect(summary.counts.shells).toBe(1);
  });

  test('tracks split UTF-8 chunks, bytes, lines, operations, and per-thread rates', () => {
    const tracker = createActivityTracker();
    const encoder = new TextEncoder();

    notePtyChunk(tracker, 'a', encoder.encode('one\npar'), 0);
    notePtyChunk(tracker, 'a', encoder.encode('tial\ntwo\n'), 500);
    noteOperation(tracker, true);
    noteOperation(tracker, false);

    const first = flushActivity(tracker, 1_000);
    expect(first.workspace).toEqual({
      bytesPerSecond: 16,
      linesPerSecond: 3,
      operationsPerSecond: 2,
      errors: 1,
    });
    expect(first.threads).toEqual([{
      threadId: 'a',
      bytesPerSecond: 16,
      linesPerSecond: 3,
    }]);

    notePtyChunk(tracker, 'a', encoder.encode('tail\n'), 1_200);
    expect(flushActivity(tracker, 2_000)).toEqual({
      workspace: {
        bytesPerSecond: 5,
        linesPerSecond: 1,
        operationsPerSecond: 0,
        errors: 0,
      },
      threads: [{
        threadId: 'a',
        bytesPerSecond: 5,
        linesPerSecond: 1,
      }],
    });
  });

  test('tracks a real multibyte character split across UTF-8 byte chunks', () => {
    const tracker = createActivityTracker();
    const bytes = new TextEncoder().encode('😀\nthree\n');

    notePtyChunk(tracker, 'emoji', bytes.subarray(0, 2), 0);
    notePtyChunk(tracker, 'emoji', bytes.subarray(2), 500);

    expect(flushActivity(tracker, 1_000)).toEqual({
      workspace: {
        bytesPerSecond: 11,
        linesPerSecond: 2,
        operationsPerSecond: 0,
        errors: 0,
      },
      threads: [{
        threadId: 'emoji',
        bytesPerSecond: 11,
        linesPerSecond: 2,
      }],
    });
  });

  test('requires sustained thresholds and hysteresis before clearing', () => {
    let state = {};
    for (let index = 0; index < 4; index += 1) {
      ({ state } = evaluateSeverity({ cpuPercent: 90 }, state));
    }

    let evaluated = evaluateSeverity({ cpuPercent: 90 }, state);
    expect(evaluated.severity.cpu).toBe('warn');

    evaluated = evaluateSeverity({ cpuPercent: 72 }, evaluated.state);
    expect(evaluated.severity.cpu).toBe('warn');

    evaluated = evaluateSeverity({ cpuPercent: 65 }, evaluated.state);
    expect(evaluated.severity.cpu).toBe('neutral');

    state = {};
    for (let index = 0; index < 4; index += 1) {
      ({ state } = evaluateSeverity({
        memoryPressurePercent: 90,
        fps: 40,
        renderLatencyMs: 40,
      }, state));
    }
    evaluated = evaluateSeverity({
      memoryPressurePercent: 90,
      fps: 40,
      renderLatencyMs: 40,
    }, state);
    expect(evaluated.severity).toMatchObject({
      memory: 'warn',
      fps: 'warn',
      latency: 'warn',
    });
    evaluated = evaluateSeverity({
      memoryPressurePercent: 77,
      fps: 51,
      renderLatencyMs: 20,
    }, evaluated.state);
    expect(evaluated.severity).toMatchObject({
      memory: 'neutral',
      fps: 'neutral',
      latency: 'neutral',
    });
  });

  test('warns only on sustained absolute and relative output spikes', () => {
    let state = {};
    for (let index = 0; index < 2; index += 1) {
      ({ state } = evaluateSeverity({
        outputLinesPerSecond: 1_200,
        outputBaseline: 200,
      }, state));
    }

    let evaluated = evaluateSeverity({
      outputLinesPerSecond: 1_200,
      outputBaseline: 200,
    }, state);
    expect(evaluated.severity.activity).toBe('warn');

    evaluated = evaluateSeverity({
      outputLinesPerSecond: 700,
      outputBaseline: 100,
    }, evaluated.state);
    expect(evaluated.severity.activity).toBe('warn');

    evaluated = evaluateSeverity({
      outputLinesPerSecond: 499,
      outputBaseline: 100,
    }, evaluated.state);
    expect(evaluated.severity.activity).toBe('neutral');
  });

  test('keeps hidden warnings and pinned metrics ahead of healthy overflow', () => {
    expect(chooseVisibleMetrics({
      order: DEFAULT_METRIC_ORDER,
      visible: ['connection', 'agents', 'shells', 'performance'],
      pinned: ['fps'],
      severity: { tasks: 'danger' },
      widths: {
        connection: 90,
        agents: 80,
        shells: 80,
        tasks: 110,
        performance: 150,
        fps: 70,
        activity: 100,
      },
      availableWidth: 380,
      fixedWidth: 100,
    })).toEqual(['connection', 'tasks', 'fps']);
  });

  test('keeps connection visible when the remaining metric budget is narrower than its measured width', () => {
    expect(chooseVisibleMetrics({
      order: DEFAULT_METRIC_ORDER,
      visible: ['connection', 'agents'],
      pinned: [],
      severity: {},
      widths: {
        connection: 90,
        agents: 80,
      },
      availableWidth: 180,
      fixedWidth: 100,
    })).toEqual(['connection']);
  });

  test('caps trends at sixty finite samples and reports the observed peak', () => {
    const values: number[] = [];
    let peak = 0;

    for (let value = 1; value <= 75; value += 1) {
      ({ peak } = pushTrend(values, value, peak));
    }
    ({ peak } = pushTrend(values, Number.NaN, peak));

    expect(values).toHaveLength(60);
    expect(values[0]).toBe(16);
    expect(values.at(-1)).toBe(75);
    expect(peak).toBe(75);
  });

  test('computes medians for even, odd, and empty sets', () => {
    expect(median([9, 1, 5, 3])).toBe(4);
    expect(median([9, 1, 5])).toBe(5);
    expect(median([])).toBe(0);
  });

  test('builds a bounded sparkline path and bounded safe diagnostics', () => {
    const path = sparklinePath([1, 2, 3], 30, 10);
    expect(path).toMatch(/^M /);

    const numbers = path.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
    numbers.forEach((value, index) => {
      const max = index % 2 === 0 ? 30 : 10;
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(max);
    });

    const text = formatLiveDiagnostics({
      sampledAt: 1_700_000_000_000,
      scope: 'workspace',
      metrics: { cpuPercent: 18, memoryBytes: 640 * 1024 * 1024, errors: 3 },
      peaks: { cpuPercent: 42, memoryBytes: 900 * 1024 * 1024, errors: 4 },
      trends: {
        cpuPercent: Array.from({ length: 2_000 }, (_, index) => index % 100),
        errors: [0, 4, 3],
      },
      services: [
        { name: 'Native', status: 'ready', latencyMs: 4 },
        { name: 'Coven', status: 'unavailable', latencyMs: null },
      ],
    });

    expect(text).toContain('CPU: 18%');
    expect(text).toContain('Memory: 640 MB');
    expect(text).toContain('Errors: 3');
    expect(text).toContain('Observed peaks: CPU 42%, Memory 900 MB, Errors 4');
    expect(text).toContain('cpuPercent trend: 0 → 99');
    expect(text).toContain('errors trend: 0 → 3');
    expect(text).toContain('Native: ready (4 ms)');
    expect(text).toContain('Coven: unavailable');
    expect(text).toContain('Excludes prompts, terminal contents, file contents, diffs, and browser contents.');
    expect(text).not.toContain('FPS: 0');
    expect(text).not.toContain('Output: 0 lines/s');
    expect(Array.from(text).length).toBeLessThanOrEqual(16_384);
  });

  test('truncates diagnostics by Unicode code points without splitting astral characters', () => {
    const text = formatLiveDiagnostics({
      sampledAt: 1_700_000_000_000,
      scope: 'workspace',
      metrics: {
        cpuPercent: 18,
      },
      services: [{
        name: `Native-${'😀'.repeat(20_000)}`,
        status: 'ready',
        latencyMs: 4,
      }],
    });
    const hasUnpairedSurrogate = Array.from({ length: text.length }).some((_, index) => {
      const code = text.charCodeAt(index);
      if (code < 0xD800 || code > 0xDFFF) return false;
      if (code <= 0xDBFF) {
        const next = text.charCodeAt(index + 1);
        return !(next >= 0xDC00 && next <= 0xDFFF);
      }
      const previous = text.charCodeAt(index - 1);
      return !(previous >= 0xD800 && previous <= 0xDBFF);
    });

    expect(text).toContain('...(truncated)');
    expect(text).toContain('Native-');
    expect(hasUnpairedSurrogate).toBe(false);
    expect(text).not.toContain('\uFFFD');
    expect(Array.from(text).length).toBe(16_384);
  });

  test('uses adaptive sampling and leaves frame fields unavailable until a real interval exists', () => {
    expect(samplingDelay({ hidden: false, idleForMs: 5_000 })).toBe(1_000);
    expect(samplingDelay({ hidden: false, idleForMs: 30_000 })).toBe(5_000);
    expect(samplingDelay({ hidden: true, idleForMs: 0 })).toBeNull();

    const sampler = createFrameSampler();
    expect(sampler.flush(1_000)).toEqual({
      fps: null,
      renderLatencyMs: null,
      droppedFrames: null,
      framePacingHz: null,
    });

    sampler.frame(0);
    expect(sampler.flush(1_000)).toEqual({
      fps: null,
      renderLatencyMs: null,
      droppedFrames: null,
      framePacingHz: null,
    });

    const zeroDropSampler = createFrameSampler();
    [0, 16.7, 33.4, 50.1].forEach((time) => zeroDropSampler.frame(time));
    const zeroDropSample = zeroDropSampler.flush(1_000);
    expect(zeroDropSample.fps).toBe(4);
    expect(zeroDropSample.droppedFrames).toBe(0);
    expect(zeroDropSample.renderLatencyMs).toBeCloseTo(16.7, 1);
    expect(zeroDropSample.framePacingHz).toBeCloseTo(60, 0);

    [0, 16.7, 33.4, 83.4, 100.1].forEach((time) => sampler.frame(time));
    const sample = sampler.flush(1_000);

    expect(sample.fps).toBe(5);
    expect(sample.droppedFrames).toBeGreaterThanOrEqual(2);
    expect(sample.renderLatencyMs).toBeCloseTo(25.025, 3);
  });

  test('calibrates dropped-frame accounting to a high-refresh requestAnimationFrame cadence', () => {
    const sampler = createFrameSampler();
    const frameMs = 1000 / 240;
    [0, frameMs, frameMs * 2, frameMs * 3, frameMs * 5, frameMs * 6].forEach((time) => sampler.frame(time));

    const sample = sampler.flush(1_000);

    expect(sample.framePacingHz).toBeCloseTo(240, 0);
    expect(sample.renderLatencyMs).toBeCloseTo((frameMs * 6) / 5, 6);
    expect(sample.droppedFrames).toBe(1);
  });

  test.each([60, 120, 144, 240])('calibrates a stable %i Hz rAF cadence', (hz) => {
    const sampler = createFrameSampler();
    const frameMs = 1000 / hz;
    [0, 1, 2, 3, 4].forEach((frame) => sampler.frame(frame * frameMs));

    const sample = sampler.flush(1_000);

    expect(sample.framePacingHz).toBeCloseTo(hz, 0);
    expect(sample.droppedFrames).toBe(0);
  });

  test('leaves cadence and dropped frames unavailable for sparse or non-increasing timestamps', () => {
    const sampler = createFrameSampler();
    [Number.NaN, 0, 0, -1].forEach((time) => sampler.frame(time));

    expect(sampler.flush(1_000)).toEqual({
      fps: null,
      renderLatencyMs: null,
      droppedFrames: null,
      framePacingHz: null,
    });

    [0, 1000 / 240].forEach((time) => sampler.frame(time));
    const sparseSample = sampler.flush(1_000);
    expect(sparseSample.fps).toBe(2);
    expect(sparseSample.renderLatencyMs).toBeCloseTo(1000 / 240, 6);
    expect(sparseSample.droppedFrames).toBeNull();
    expect(sparseSample.framePacingHz).toBeNull();

    const invalidIntervals = createFrameSampler();
    [0, 0, -1, 1000 / 240].forEach((time) => invalidIntervals.frame(time));
    const validOnlySample = invalidIntervals.flush(1_000);
    expect(validOnlySample.fps).toBe(2);
    expect(validOnlySample.renderLatencyMs).toBeCloseTo(1000 / 240, 6);
    expect(validOnlySample.droppedFrames).toBeNull();
    expect(validOnlySample.framePacingHz).toBeNull();
  });

  test('does not mistake an alternating callback cadence for dropped frames', () => {
    const sampler = createFrameSampler();
    const fastFrameMs = 1000 / 240;
    const slowFrameMs = 1000 / 120;
    [0, fastFrameMs, fastFrameMs + slowFrameMs,
      (fastFrameMs * 2) + slowFrameMs, (fastFrameMs * 2) + (slowFrameMs * 2),
      (fastFrameMs * 3) + (slowFrameMs * 2), (fastFrameMs * 3) + (slowFrameMs * 3)]
      .forEach((time) => sampler.frame(time));

    const sample = sampler.flush(1_000);

    expect(sample.framePacingHz).toBeNull();
    expect(sample.droppedFrames).toBeNull();
  });

  test('counts delayed callbacks without carrying a prior cadence into a new one', () => {
    const sampler = createFrameSampler();
    const slowFrameMs = 1000 / 60;
    const fastFrameMs = 1000 / 240;
    [0, slowFrameMs, slowFrameMs * 2, slowFrameMs * 3,
      slowFrameMs * 3 + fastFrameMs, slowFrameMs * 3 + fastFrameMs * 2,
      slowFrameMs * 3 + fastFrameMs * 3].forEach((time) => sampler.frame(time));

    const changedCadence = sampler.flush(1_000);
    expect(changedCadence.framePacingHz).toBeCloseTo(240, 0);
    expect(changedCadence.droppedFrames).toBe(0);

    const slowerCadence = createFrameSampler();
    [0, fastFrameMs, fastFrameMs * 2, fastFrameMs * 3,
      fastFrameMs * 3 + slowFrameMs, fastFrameMs * 3 + slowFrameMs * 2,
      fastFrameMs * 3 + slowFrameMs * 3].forEach((time) => slowerCadence.frame(time));
    const slowedSample = slowerCadence.flush(1_000);
    expect(slowedSample.framePacingHz).toBeCloseTo(60, 0);
    expect(slowedSample.droppedFrames).toBe(0);

    const delayed = createFrameSampler();
    [0, fastFrameMs, fastFrameMs * 2, fastFrameMs * 6, fastFrameMs * 7, fastFrameMs * 8]
      .forEach((time) => delayed.frame(time));
    expect(delayed.flush(1_000).droppedFrames).toBe(3);

    // A drop followed by three or more normal callbacks must still be counted.
    // [normal, normal, drop, normal, normal, normal] — the trailing run of three
    // must not mask the gap that precedes it.
    const delayedWithLongTail = createFrameSampler();
    [0, fastFrameMs, fastFrameMs * 2, fastFrameMs * 6,
      fastFrameMs * 7, fastFrameMs * 8, fastFrameMs * 9]
      .forEach((time) => delayedWithLongTail.frame(time));
    expect(delayedWithLongTail.flush(1_000).droppedFrames).toBe(3);
  });

  test('records the measured rAF cadence in diagnostics without claiming a display mode', () => {
    const text = formatLiveDiagnostics({
      sampledAt: 1_700_000_000_000,
      scope: 'workspace',
      metrics: { fps: 238, framePacingHz: 240 },
      services: [],
    });

    expect(text).toContain('rAF cadence: 240 Hz');
    expect(text).not.toContain('display mode');
  });
});

test('activity keeps only numeric counters and releases thread entries after each flush', () => {
  const tracker = createActivityTracker();
  const bytes = new Uint8Array(65_536).fill(65);
  notePtyChunk(tracker, 'fixture', bytes, 500);
  expect(Object.values(tracker.threads.get('fixture') ?? {}).every(Number.isFinite)).toBe(true);
  expect(flushActivity(tracker, 1000).workspace.bytesPerSecond).toBe(bytes.length);
  expect(tracker.threads.size).toBe(0);
});
