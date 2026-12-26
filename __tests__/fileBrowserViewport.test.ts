import { expect, it } from 'vitest';
import { clipPathToWidth, clipToWidth, getVisibleRange } from '../src/utils/fileBrowserViewport.js';

it('keeps whole tail segments when possible and clips by terminal columns otherwise', () => {
  expect(clipPathToWidth('directory/src/a.ts', 10)).toBe('…/src/a.ts');
  expect(clipPathToWidth('directory/日本語', 5)).toBe('…本語');
  expect(clipToWidth('日本語', 5)).toBe('日本…');
  expect(clipToWidth('text', 0)).toBe('');
});

it('centers selection and fills the last viewport without blank rows', () => {
  expect(getVisibleRange(4, 12, 5)).toEqual({ start: 2, end: 7 });
  expect(getVisibleRange(11, 12, 5)).toEqual({ start: 7, end: 12 });
  expect(getVisibleRange(0, 0, 5)).toEqual({ start: 0, end: 0 });
});
