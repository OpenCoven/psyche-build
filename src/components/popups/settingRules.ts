import type { PsycheSettings, SettingDefinition } from '../../types.js';

type Widths = Pick<PsycheSettings, 'minPaneWidth' | 'maxPaneWidth'>;

export const getDirectSaveScope = (
  definition: SettingDefinition | null | undefined
): 'global' | 'project' | 'session' | null => {
  if (!definition) {
    return null;
  }

  if (
    definition.scopeBehavior === 'global'
    || definition.scopeBehavior === 'project'
    || definition.scopeBehavior === 'session'
  ) {
    return definition.scopeBehavior;
  }

  return null;
};

const getNumberBounds = (definition: SettingDefinition, currentSettings: Widths): { min: number; max: number } => {
  let min = definition.min ?? Number.MIN_SAFE_INTEGER;
  let max = definition.max ?? Number.MAX_SAFE_INTEGER;

  if (definition.key === 'maxPaneWidth' && typeof currentSettings.minPaneWidth === 'number') {
    min = Math.max(min, currentSettings.minPaneWidth);
  }

  if (definition.key === 'minPaneWidth' && typeof currentSettings.maxPaneWidth === 'number') {
    max = Math.min(max, currentSettings.maxPaneWidth);
  }

  if (min > max) {
    min = max;
  }

  return { min, max };
};

export const clampNumberValue = (value: number, definition: SettingDefinition, currentSettings: Widths): number => {
  const bounds = getNumberBounds(definition, currentSettings);
  return Math.max(bounds.min, Math.min(bounds.max, value));
};
