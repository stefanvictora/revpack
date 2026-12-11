import chalk from 'chalk';
import stringWidth from 'string-width';
import { sanitizeTerminalText, wrapText } from '../terminal-text.js';
import type { PublishTerminal, PublishTerminalInput, PublishTerminalKey } from './publish-tui.js';

const graphemes = new Intl.Segmenter();

const editorText: Partial<Record<PublishTerminalKey, string>> = {
  edit: 'e',
  'toggle-group': 'a',
  'toggle-resolve': 'r',
  space: ' ',
  enter: '\n',
};

interface Cell {
  offset: number;
  column: number;
  text: string;
}

function editorRows(body: string, width: number): Cell[][] {
  const rows: Cell[][] = [[]];
  let column = 0;
  function append(offset: number, text: string): void {
    const size = stringWidth(text);
    if (column + size > width) {
      rows.push([]);
      column = 0;
    }
    rows[rows.length - 1].push({ offset, column, text });
    column += size;
  }
  for (const { index, segment } of graphemes.segment(body)) {
    if (segment === '\n' || segment === '\r\n' || segment === '\r') {
      append(index, ' ');
      rows.push([]);
      column = 0;
    } else {
      append(index, sanitizeTerminalText(segment) || '�');
    }
  }
  append(body.length, ' ');
  return rows;
}

class DraftBuffer {
  cursor: number;
  private preferredColumn?: number;

  constructor(public body: string) {
    this.cursor = body.length;
  }

  handle(key: PublishTerminalInput, rows: Cell[][], row: number): void {
    const cells = rows[row];
    const current = cells.find((cell) => cell.offset === this.cursor)!;
    if (key === 'up' || key === 'down') {
      this.preferredColumn ??= current.column;
      const next = rows[row + (key === 'up' ? -1 : 1)];
      if (next) this.cursor = next.filter((cell) => cell.column <= this.preferredColumn!).at(-1)!.offset;
      return;
    }
    this.preferredColumn = undefined;
    if (key === 'home' || key === 'end') {
      this.cursor = (key === 'home' ? cells[0] : cells[cells.length - 1]).offset;
      return;
    }
    const segments = graphemes.segment(this.body);
    const previous = segments.containing(this.cursor - 1)?.index ?? 0;
    const next = this.cursor + (segments.containing(this.cursor)?.segment.length ?? 0);
    if (key === 'left' || key === 'right') {
      this.cursor = key === 'left' ? previous : next;
      return;
    }
    let inserted = '';
    if (typeof key === 'object' && key.kind === 'text') inserted = key.text;
    if (typeof key === 'string') inserted = editorText[key] ?? '';
    if (!inserted && key !== 'backspace' && key !== 'delete') return;
    const start = key === 'backspace' ? previous : this.cursor;
    const end = key === 'delete' ? next : this.cursor;
    this.body = this.body.slice(0, start) + inserted + this.body.slice(end);
    this.cursor = start + inserted.length;
    // Inserting next to a combining mark can form a new grapheme across the splice.
    const joined = graphemes.segment(this.body).containing(this.cursor);
    if (joined && joined.index < this.cursor) this.cursor = joined.index + joined.segment.length;
  }
}

export async function editDraftBody(
  terminal: PublishTerminal,
  original: string,
  context: (width: number) => string[],
  save: (body: string) => Promise<void>,
): Promise<string | null | undefined> {
  const draft = new DraftBuffer(original);
  let discarding = false;
  let error = '';
  while (true) {
    const { rows: height, columns: width } = terminal.dimensions();
    const rows = editorRows(draft.body, width);
    const row = rows.findIndex((cells) => cells.some((cell) => cell.offset === draft.cursor));
    const footer = wrapText(
      discarding ? 'Discard unsaved changes?  d discard  Esc keep editing' : 'Enter newline  Ctrl+S save  Esc back',
      width,
    );
    const message = error ? wrapText(error, width).slice(0, Math.max(1, Math.floor(height / 4))) : [];
    const available = height - footer.length - message.length - 1;
    const header = context(width).slice(0, Math.max(0, Math.floor((available - 1) / 2)));
    if (header.length && header.at(-1) !== '') header.push('');
    const visible = Math.max(1, available - header.length);
    const start = Math.max(0, row - visible + 1);
    const body = rows
      .slice(start, start + visible)
      .map((cells) =>
        cells
          .map((cell) => (cell.offset === draft.cursor ? '\u001b[7m' + cell.text + '\u001b[27m' : cell.text))
          .join(''),
      );
    const padding = Array<string>(visible - body.length).fill('');
    const controls = footer.map((line) => (discarding ? chalk.yellow(line) : chalk.dim(line)));
    terminal.writeFrame(
      [...header, chalk.bold('Edit Markdown'), ...body, ...padding, ...message, ...controls].join('\n'),
    );
    const key = await terminal.readKey();
    if (key === 'interrupt') return null;
    if (discarding) {
      if (typeof key === 'object' && key.kind === 'text' && key.text === 'd') return undefined;
      if (key === 'escape') discarding = false;
      continue;
    }
    if (key === 'escape') {
      if (draft.body === original) return undefined;
      discarding = true;
    } else if (key === 'save') {
      if (!draft.body.trim()) {
        error = 'Enter some text before saving.';
        continue;
      }
      try {
        if (draft.body !== original) await save(draft.body);
        return draft.body;
      } catch (reason) {
        error = sanitizeTerminalText(reason instanceof Error ? reason.message : String(reason));
      }
    } else {
      const previous = draft.body;
      draft.handle(key, rows, row);
      if (draft.body !== previous) error = '';
    }
  }
}
