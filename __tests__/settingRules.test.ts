import { expect, it } from 'vitest';
import { clampNumberValue, getDirectSaveScope } from '../src/components/popups/settingRules.js';
import type { SettingDefinition } from '../src/types.js';

const width: SettingDefinition = {
  key: 'minPaneWidth', type: 'number', label: 'Minimum', description: '', min: 10, max: 150,
};

it('respects both setting limits and the opposing pane width', () => {
  const current = { minPaneWidth: 30, maxPaneWidth: 90 };
  expect(clampNumberValue(110, width, current)).toBe(90);
  expect(clampNumberValue(0, width, current)).toBe(10);
  expect(clampNumberValue(15, { ...width, key: 'maxPaneWidth' }, current)).toBe(30);
});

it('routes explicit scopes directly and leaves ambiguous scopes to the chooser', () => {
  expect(getDirectSaveScope({ ...width, scopeBehavior: 'project' })).toBe('project');
  expect(getDirectSaveScope({ ...width, scopeBehavior: 'choose' })).toBeNull();
  expect(getDirectSaveScope(undefined)).toBeNull();
});
