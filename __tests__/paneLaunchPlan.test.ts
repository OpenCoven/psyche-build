import { describe, expect, it } from 'vitest';
import { planPaneAgent } from '../src/utils/paneLaunchPlan.js';

describe('agent selection before pane allocation', () => {
  it('preserves explicit selection, even with auto-selection disabled', () => {
    expect(planPaneAgent('claude', true, 'codex', ['codex'])).toEqual({ kind: 'ready', agent: 'claude' });
  });

  it('allows a shell without an agent when skipped or none available', () => {
    expect(planPaneAgent(undefined, true, 'codex', ['codex'])).toEqual({ kind: 'ready', agent: undefined });
    expect(planPaneAgent(undefined, false, 'codex', [])).toEqual({ kind: 'ready', agent: undefined });
  });

  it('uses an available default or the only available agent', () => {
    expect(planPaneAgent(undefined, false, 'codex', ['claude', 'codex'])).toEqual({ kind: 'ready', agent: 'codex' });
    expect(planPaneAgent(undefined, false, 'codex', ['claude'])).toEqual({ kind: 'ready', agent: 'claude' });
  });

  it('requires a decision for multiple agents without an available default', () => {
    expect(planPaneAgent(undefined, false, '', ['claude', 'codex'])).toEqual({ kind: 'choose' });
    expect(planPaneAgent(undefined, false, undefined, ['claude', 'codex'])).toEqual({ kind: 'choose' });
  });
});
