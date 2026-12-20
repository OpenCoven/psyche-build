import { expect, it } from 'vitest';
import { cardDirection, editColonCommand } from '../src/hooks/inputModes.js';

it('deletes one character before leaving the colon command on an empty backspace', () => {
  expect(editColonCommand('d', '\x7f', {})).toEqual({ kind: 'edit', buffer: '' });
  expect(editColonCommand('', '', { backspace: true })).toEqual({ kind: 'cancel' });
});

it('submits trimmed text and ignores modifiers and multi-character events', () => {
  expect(editColonCommand(' pair ', '', { return: true })).toEqual({ kind: 'submit', command: 'pair' });
  expect(editColonCommand('p', 'a', { meta: true })).toEqual({ kind: 'edit', buffer: 'p' });
  expect(editColonCommand('p', 'air', {})).toEqual({ kind: 'edit', buffer: 'p' });
});

it('retains vertical priority for simultaneous direction flags', () => {
  expect(cardDirection({ downArrow: true, rightArrow: true })).toBe('down');
  expect(cardDirection({ leftArrow: true })).toBe('left');
  expect(cardDirection({})).toBeNull();
});
