import { planInput as codex } from './providers/codex/index.mjs';
import { planInput as claude } from './providers/claude/index.mjs';
import { planInput as agy } from './providers/agy/index.mjs';
import { planInput as copilot } from './providers/copilot/index.mjs';
import { planInput as grok } from './providers/grok/index.mjs';

const planners = new Map(Object.entries({ codex, claude, agy, copilot, grok }));

// Only an explicit user choice can select a planner. A missing key never
// falls back to a different provider, and a plan cannot perform an effect.
export function planProviderInput(key, request) {
  const plan = planners.get(key);
  if (!plan) return { status: 'unsupported', code: 'unavailable' };
  return plan(request);
}
