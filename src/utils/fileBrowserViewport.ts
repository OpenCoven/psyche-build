import stringWidth from 'string-width';

export function clipToWidth(value: string, maxWidth: number): string {
  if (maxWidth <= 0 || stringWidth(value) <= maxWidth) {
    return maxWidth <= 0 ? '' : value;
  }

  let clipped = '';
  let width = 0;
  for (const char of value) {
    const charWidth = stringWidth(char);
    if (width + charWidth > Math.max(1, maxWidth - 1)) {
      break;
    }
    clipped += char;
    width += charWidth;
  }

  return `${clipped}…`;
}

export function clipFromLeft(value: string, maxWidth: number): string {
  if (maxWidth <= 0 || stringWidth(value) <= maxWidth) {
    return maxWidth <= 0 ? '' : value;
  }

  const ellipsis = '…';
  let clipped = '';

  for (const char of Array.from(value).reverse()) {
    if (stringWidth(`${ellipsis}${clipped}`) + stringWidth(char) > maxWidth) {
      break;
    }

    clipped = `${char}${clipped}`;
  }

  return `${ellipsis}${clipped}`;
}

export function clipPathToWidth(value: string, maxWidth: number): string {
  if (maxWidth <= 0 || stringWidth(value) <= maxWidth) {
    return maxWidth <= 0 ? '' : value;
  }

  const segments = value.split('/');
  let visibleTail = segments.pop() || value;

  while (segments.length > 0) {
    const candidate = `${segments[segments.length - 1]}/${visibleTail}`;
    if (stringWidth(`…/${candidate}`) > maxWidth) {
      break;
    }

    visibleTail = candidate;
    segments.pop();
  }

  const prefixed = `…/${visibleTail}`;
  if (stringWidth(prefixed) <= maxWidth) {
    return prefixed;
  }

  return clipFromLeft(value, maxWidth);
}

export function getVisibleRange(selectedIndex: number, totalItems: number, maxVisible: number) {
  if (totalItems <= maxVisible) {
    return { start: 0, end: totalItems };
  }

  const half = Math.floor(maxVisible / 2);
  let start = Math.max(0, selectedIndex - half);
  let end = Math.min(totalItems, start + maxVisible);

  if (end - start < maxVisible) {
    start = Math.max(0, end - maxVisible);
  }

  return { start, end };
}

export function getTrailingRowCount(totalRows: number, renderedRows: number): number {
  return Math.max(0, totalRows - renderedRows);
}

export function renderSingleLine(value: string): string {
  return value.length > 0 ? value : ' ';
}
