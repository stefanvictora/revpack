import stringWidth from 'string-width';

function skipCsiSequence(value: string, start: number): number {
  for (let index = start; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 10) return index;
    if (code >= 0x40 && code <= 0x7e) return index + 1;
  }
  return value.length;
}

function skipControlString(value: string, start: number): number {
  for (let index = start; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 10) return index;
    if (code === 7 || code === 0x9c) return index + 1;
    if (code === 27 && value.charCodeAt(index + 1) === 0x5c) return index + 2;
  }
  return value.length;
}

export function sanitizeTerminalText(value: string): string {
  let sanitized = '';
  let index = 0;
  while (index < value.length) {
    const code = value.charCodeAt(index);
    if (code === 10) {
      sanitized += '\n';
      index += 1;
      continue;
    }
    if (code === 9) {
      sanitized += '  ';
      index += 1;
      continue;
    }
    if (code === 27) {
      const next = value.charCodeAt(index + 1);
      if (next === 0x5b) index = skipCsiSequence(value, index + 2);
      else if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        index = skipControlString(value, index + 2);
      } else index += index + 1 < value.length ? 2 : 1;
      continue;
    }
    if (code === 0x9b) {
      index = skipCsiSequence(value, index + 1);
      continue;
    }
    if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
      index = skipControlString(value, index + 1);
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      index += 1;
      continue;
    }
    sanitized += value[index];
    index += 1;
  }
  return sanitized;
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter();
const ANSI_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'g');
const ANSI_RESET = `${String.fromCharCode(27)}[0m`;

function sliceByDisplayWidth(value: string, width: number): string {
  let result = '';
  let usedWidth = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(value)) {
    const segmentWidth = stringWidth(segment);
    if (usedWidth + segmentWidth > width) break;
    result += segment;
    usedWidth += segmentWidth;
  }
  return result;
}

function sliceAnsiByDisplayWidth(value: string, width: number): string {
  const ansiPattern = new RegExp(ANSI_PATTERN.source, 'g');
  let result = '';
  let usedWidth = 0;
  let cursor = 0;

  const appendVisibleText = (text: string): boolean => {
    for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
      const segmentWidth = stringWidth(segment);
      if (usedWidth + segmentWidth > width) return false;
      result += segment;
      usedWidth += segmentWidth;
    }
    return true;
  };

  for (const match of value.matchAll(ansiPattern)) {
    if (!appendVisibleText(value.slice(cursor, match.index))) return result;
    result += match[0];
    cursor = match.index + match[0].length;
  }
  appendVisibleText(value.slice(cursor));
  return result;
}

function truncateByDisplayWidth(value: string, width: number): string {
  if (width <= 0) return '';
  const truncated = `${sliceAnsiByDisplayWidth(value, width - 1)}…`;
  return new RegExp(ANSI_PATTERN.source).test(value) ? `${truncated}${ANSI_RESET}` : truncated;
}

function takeWrappedLine(value: string, width: number): string {
  // A grapheme wider than the whole line still needs a line of its own.
  return sliceByDisplayWidth(value, width) || GRAPHEME_SEGMENTER.segment(value).containing(0)?.segment || '';
}

function splitAtDisplayWidth(value: string, width: number): { line: string; remaining: string } {
  const candidate = sliceByDisplayWidth(value, width + 1);
  const breakAt = candidate.lastIndexOf(' ');
  if (breakAt > 0) {
    return {
      line: value.slice(0, breakAt),
      remaining: value.slice(breakAt + 1).trimStart(),
    };
  }
  const line = takeWrappedLine(value, width);
  return {
    line,
    remaining: value.slice(line.length),
  };
}

export function wrapText(text: string, width: number): string[] {
  const safeWidth = Math.max(1, width);
  const result: string[] = [];
  for (const sourceLine of text.replace(/\r\n/g, '\n').split('\n')) {
    let remaining = sourceLine;
    while (stringWidth(remaining) > safeWidth) {
      const split = splitAtDisplayWidth(remaining, safeWidth);
      if (split.line === remaining) break;
      result.push(split.line);
      remaining = split.remaining;
    }
    result.push(remaining);
  }
  return result;
}

export function wrapTextPreservingWhitespace(
  text: string,
  firstLineWidth: number,
  continuationLineWidth = firstLineWidth,
): string[] {
  const safeFirstLineWidth = Math.max(1, firstLineWidth);
  const safeContinuationLineWidth = Math.max(1, continuationLineWidth);
  const result: string[] = [];
  for (const sourceLine of text.replace(/\r\n/g, '\n').split('\n')) {
    let remaining = sourceLine;
    let availableWidth = safeFirstLineWidth;
    while (stringWidth(remaining) > availableWidth) {
      const line = takeWrappedLine(remaining, availableWidth);
      result.push(line);
      remaining = remaining.slice(line.length);
      availableWidth = safeContinuationLineWidth;
    }
    if (remaining !== '' || sourceLine === '') result.push(remaining);
  }
  return result;
}

export function visibleText(value: string): string {
  return value.replace(ANSI_PATTERN, '');
}

export function fitColumn(value: string, width: number): string {
  const visible = visibleText(value);
  const visibleWidth = stringWidth(visible);
  if (visibleWidth > width) {
    const truncated = truncateByDisplayWidth(value, width);
    return truncated + ' '.repeat(Math.max(0, width - stringWidth(visibleText(truncated))));
  }
  return value + ' '.repeat(width - visibleWidth);
}

export function truncateColumn(value: string, width: number): string {
  const visible = visibleText(value);
  if (stringWidth(visible) <= width) return value;
  return truncateByDisplayWidth(value, width);
}
