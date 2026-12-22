import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import stringWidth from 'string-width';
import {
  createNodePublishTerminal,
  runGuidedPublish,
  runStalePublishPrompt,
  type GuidedPublishModel,
  type PublishTerminal,
  type PublishTerminalInput,
  type PublishTerminalKey,
} from './publish-tui.js';

type FakeTerminalInput =
  PublishTerminalKey | PublishTerminalInput | { key: PublishTerminalKey; size: { columns: number; rows: number } };

class FakeTerminal implements PublishTerminal {
  interactive = true;
  frames: string[] = [];
  starts = 0;
  stops = 0;

  constructor(
    private readonly keys: FakeTerminalInput[],
    private readonly size = { columns: 120, rows: 30 },
  ) {}

  dimensions(): { columns: number; rows: number } {
    return this.size;
  }

  start(): void {
    this.starts += 1;
  }

  stop(): void {
    this.stops += 1;
  }

  readKey(): Promise<PublishTerminalInput> {
    const input = this.keys.shift();
    if (!input) return Promise.reject(new Error('Fake terminal ran out of keys.'));
    if (typeof input === 'string') return Promise.resolve(input);
    if ('kind' in input) return Promise.resolve(input);
    Object.assign(this.size, input.size);
    return Promise.resolve(input.key);
  }

  writeFrame(frame: string): void {
    this.frames.push(frame);
  }
}

function guidedModel(overrides: Partial<GuidedPublishModel> = {}): GuidedPublishModel {
  return {
    saveBody: vi.fn().mockResolvedValue(undefined),
    provider: 'gitlab',
    findings: [
      {
        index: 4,
        value: {
          oldPath: 'src/old.ts',
          newPath: 'src/new.ts',
          oldStartLine: 14,
          oldLine: 16,
          newStartLine: 15,
          newLine: 17,
          body: 'The complete finding body.',
          severity: 'high',
          category: 'correctness',
          generation: { model: 'GPT-5.6' },
        },
      },
      {
        index: 9,
        value: {
          oldPath: 'src/other.ts',
          newPath: 'src/other.ts',
          oldLine: 5,
          body: 'Another finding.',
          severity: 'low',
          category: 'testing',
          generation: { model: 'GPT-5.6' },
        },
      },
    ],
    findingContexts: new Map([
      [
        4,
        [
          '      14 │ before();',
          '      15 │ validate();',
          '-     16 │ previous();',
          '+ |   17 │ replacement();',
          '      18 │ after();',
        ].join('\n'),
      ],
      [9, '- |    5 │ removed();'],
    ]),
    replies: [
      {
        index: 3,
        value: {
          threadId: 'T-001',
          body: 'The complete draft reply.',
          resolve: true,
          generation: { model: 'GPT-5.6' },
        },
      },
    ],
    replyContexts: new Map(),
    summary: { state: 'pending', content: 'Complete summary.' },
    note: { content: 'Complete review note.' },
    checkpoint: { state: 'outdated', targetHeadSha: '1234567890abcdef' },
    ...overrides,
  };
}

type NodeTerminalFailure = 'raw-mode' | 'hide-cursor' | 'show-cursor';

function createFixture({
  readableFlowing = null,
  failOn,
}: {
  readableFlowing?: boolean | null;
  failOn?: NodeTerminalFailure;
} = {}) {
  const input = Object.assign(new EventEmitter(), {
    isTTY: true,
    isRaw: false,
    readableFlowing,
    resume: vi.fn(),
    pause: vi.fn(),
    isPaused: vi.fn(() => false),
    setRawMode: vi.fn((raw: boolean) => {
      if (failOn === 'raw-mode' && raw) throw new Error('raw mode failed');
    }),
  });
  const output = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 100,
    rows: 24,
    write: vi.fn((value: string) => {
      if (failOn === 'hide-cursor' && value === '\u001b[?25l') throw new Error('hide cursor failed');
      if (failOn === 'show-cursor' && value === '\u001b[?25h') throw new Error('show cursor failed');
      return true;
    }),
  });
  const terminal = createNodePublishTerminal({
    input: input as unknown as NodeJS.ReadStream,
    output: output as unknown as NodeJS.WriteStream,
  });
  return { input, output, terminal };
}

describe('guided publish TUI', () => {
  it('edits the focused deferred finding as Markdown and keeps the selection', async () => {
    const model = guidedModel();
    const terminal = new FakeTerminal([
      'space',
      'edit',
      'backspace',
      'enter',
      { kind: 'text', text: '*Changed*' },
      'save',
      'enter',
      'enter',
    ]);
    const selection = await runGuidedPublish(model, terminal);
    expect(model.saveBody).toHaveBeenCalledWith('finding', 4, 'The complete finding body\n*Changed*');
    expect(selection?.findingIndexes).toEqual([9]);
    const editor = stripVTControlCharacters(terminal.frames.find((frame) => frame.includes('Edit Markdown'))!);
    expect(editor).toContain('replacement();');
    expect(editor).toContain('after();\n\nEdit Markdown\nThe complete finding body.');
    expect(editor.split('\n')).toHaveLength(terminal.dimensions().rows);
    expect(editor.split('\n').at(-1)).toContain('Ctrl+S save');
    expect(terminal.frames.at(-2)).toContain('Changed');
  });

  it('separates the quote from the draft and keeps the cursor and controls visible after resizing', async () => {
    const model = guidedModel({
      findings: [],
      replyContexts: new Map([
        [
          3,
          {
            provider: 'gitlab',
            targetRef: { provider: 'gitlab', repository: 'group/repo', targetType: 'merge_request', targetId: '4' },
            threadId: 'thread-1',
            resolved: false,
            resolvable: true,
            comments: [
              {
                id: '1',
                author: 'maya',
                body: 'Does this cover empty input?',
                origin: 'human',
                system: false,
                createdAt: '2026-01-01T00:00:00Z',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
          },
        ],
      ]),
    });
    const terminal = new FakeTerminal([
      'edit',
      'enter',
      { kind: 'text', text: 'A second line with enough text to wrap.' },
      { key: 'resize', size: { columns: 20, rows: 8 } },
      'save',
      'escape',
    ]);
    await runGuidedPublish(model, terminal);
    const frames = terminal.frames.filter((frame) => frame.includes('Edit Markdown'));
    expect(stripVTControlCharacters(frames[0])).toContain(
      '> Does this cover empty input?\n\nEdit Markdown\nThe complete draft reply.',
    );
    for (const frame of frames.slice(0, -1)) {
      expect(frame.split('\n')).toHaveLength(30);
      expect(frame.split('\n').at(-1)).toContain('Ctrl+S save');
    }
    const compact = frames.at(-1)!;
    expect(compact.split('\n')).toHaveLength(8);
    expect(compact).toContain('\u001b[7m');
    expect(stripVTControlCharacters(compact)).toMatch(/Esc\s+back$/);
    expect(model.saveBody).toHaveBeenCalledWith(
      'reply',
      3,
      'The complete draft reply.\nA second line with enough text to wrap.',
    );
  });

  it('keeps resolution visible and confirms discard only for changed text', async () => {
    const model = guidedModel({ findings: [] });
    const terminal = new FakeTerminal([
      'edit',
      'escape',
      'edit',
      'toggle-group',
      'escape',
      'escape',
      'edit',
      'escape',
      { kind: 'text', text: 'd' },
      'escape',
    ]);
    await expect(runGuidedPublish(model, terminal)).resolves.toBeNull();
    expect(terminal.frames.filter((frame) => frame.includes('Discard unsaved changes?'))).toHaveLength(2);
    expect(
      terminal.frames
        .filter((frame) => frame.includes('Edit Markdown'))
        .every((frame) => frame.includes('resolves thread')),
    ).toBe(true);
    expect(model.saveBody).not.toHaveBeenCalled();
  });

  it('moves and deletes whole graphemes within multiline Markdown while preserving raw whitespace', async () => {
    const model = guidedModel({ findings: [] });
    model.replies[0].value.body = 'First\r\n\t👩‍💻中last';
    const terminal = new FakeTerminal([
      'edit',
      'home',
      'right',
      'delete',
      'right',
      'backspace',
      'up',
      'end',
      { kind: 'text', text: '!' },
      'down',
      'end',
      { kind: 'text', text: '.' },
      'save',
      'escape',
    ]);
    await runGuidedPublish(model, terminal);
    expect(model.saveBody).toHaveBeenCalledWith('reply', 3, 'First!\r\n\tlast.');
  });

  it('closes without prompting when an edit restores the original body', async () => {
    const model = guidedModel();
    const terminal = new FakeTerminal(['edit', 'space', 'backspace', 'escape', 'escape']);
    await expect(runGuidedPublish(model, terminal)).resolves.toBeNull();
    expect(terminal.frames.join('\n')).not.toContain('Discard unsaved changes?');
    expect(model.saveBody).not.toHaveBeenCalled();
  });

  it('retains the editor buffer after whitespace validation and a failed save', async () => {
    const model = guidedModel({ findings: [] });
    model.replies[0].value.body = 'x';
    const save = vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined);
    model.saveBody = save;
    const terminal = new FakeTerminal([
      'edit',
      'backspace',
      'space',
      'save',
      'toggle-group',
      'edit',
      'save',
      'save',
      'escape',
    ]);
    await runGuidedPublish(model, terminal);
    expect(terminal.frames.some((frame) => frame.includes('Enter some text before saving.'))).toBe(true);
    expect(terminal.frames.some((frame) => frame.includes('disk full'))).toBe(true);
    expect(save.mock.calls).toEqual([
      ['reply', 3, ' ae'],
      ['reply', 3, ' ae'],
    ]);
  });

  it('selects pending drafts and leaves the checkpoint off until explicitly selected', async () => {
    const terminal = new FakeTerminal(['enter', 'enter']);

    const selection = await runGuidedPublish(guidedModel(), terminal);

    expect(selection).toEqual({
      findingIndexes: [4, 9],
      replyIndexes: [3],
      resolveReplyIndexes: [3],
      summary: true,
      note: true,
      checkpoint: false,
    });
    expect(terminal.frames[0]).toContain('[ ] Mark 12345678 as reviewed');
    expect(terminal.frames.at(-1)).not.toContain('Checkpoint');
  });

  it('selects a modified summary without selecting a checkpoint when the head is unknown', async () => {
    const model = guidedModel({
      summary: { state: 'modified since publish', content: 'Updated summary' },
      checkpoint: { state: 'unknown', targetHeadSha: '' },
    });
    const terminal = new FakeTerminal(['enter', 'enter']);
    const selection = await runGuidedPublish(model, terminal);
    expect(terminal.frames[0]).toContain('[ ] Mark this commit as reviewed');
    expect(selection).toMatchObject({ summary: true, checkpoint: false });
  });

  it('keeps the checkpoint off when publishing a reply after a fix', async () => {
    const model = guidedModel({ findings: [], summary: { state: 'empty', content: '' }, note: { content: '' } });
    const selection = await runGuidedPublish(model, new FakeTerminal(['enter', 'enter']));
    expect(selection).toMatchObject({ replyIndexes: [3], checkpoint: false });
  });

  it('can mark a commit reviewed with no findings or other drafts', async () => {
    const model = guidedModel({
      findings: [],
      replies: [],
      summary: { state: 'empty', content: '' },
      note: { content: '' },
      checkpoint: { state: 'none', targetHeadSha: 'abcdef123456' },
    });
    const terminal = new FakeTerminal(['toggle-group', 'space', 'enter', 'enter']);
    const selection = await runGuidedPublish(model, terminal);

    expect(terminal.frames[0]).toContain('> [ ] Mark abcdef12 as reviewed');
    expect(terminal.frames[1]).toContain('> [ ] Mark abcdef12 as reviewed');
    expect(terminal.frames[2]).toContain('> [x] Mark abcdef12 as reviewed');
    expect(terminal.frames.at(-1)).toContain('Checkpoint — Mark abcdef12 as reviewed');
    expect(selection?.checkpoint).toBe(true);
  });

  it('keeps navigation together and shows actions for the focused item', async () => {
    const terminal = new FakeTerminal(['down', 'down', 'down', 'down', 'down', 'escape'], { columns: 102, rows: 20 });
    await runGuidedPublish(guidedModel(), terminal);

    const footers = terminal.frames.map((frame) => stripVTControlCharacters(frame).split('\n').slice(-2));
    for (const [, navigation] of footers) {
      expect(navigation).toBe('↑↓/wheel navigate  PgUp/PgDn scroll  Enter next  Esc cancel');
    }
    expect(footers[0][0]).toBe('Space toggle  a toggle section  e edit');
    expect(footers[2][0]).toBe('Space toggle  a toggle section  e edit  r toggle resolution');
    expect(footers[3][0]).toBe('Space toggle  a toggle section');
    expect(footers[5][0]).toBe('Space toggle');
  });

  it('keeps each shortcut and its action on the same line in narrow terminals', async () => {
    const terminal = new FakeTerminal(['escape'], { columns: 36, rows: 24 });
    await runGuidedPublish(guidedModel({ findings: [] }), terminal);
    const frame = stripVTControlCharacters(terminal.frames[0]);
    for (const hint of ['a toggle section', 'r toggle resolution', 'PgUp/PgDn scroll', 'Enter next', 'Esc cancel']) {
      expect(frame).toContain(hint);
    }
    expect(frame.split('\n').every((line) => stringWidth(line) <= 36)).toBe(true);
  });

  it('keeps the reply text aligned and preserves the thread ID when the marker cannot fit', async () => {
    const terminal = new FakeTerminal(
      ['toggle-resolve', 'toggle-resolve', { key: 'resize', size: { columns: 20, rows: 32 } }, 'escape'],
      { columns: 102, rows: 20 },
    );
    await runGuidedPublish(guidedModel({ findings: [] }), terminal);
    const frames = terminal.frames.map(stripVTControlCharacters);
    expect(frames[0]).toMatch(/T-001 The complete dr… \+resolve │/);
    expect(frames[1]).toContain('T-001 The complete draft reply.');
    expect(frames[3]).toContain('[x] T-001 The co…');
    expect(frames[3]).not.toContain('+resolve');
  });

  it('toggles resolution by original reply index without editing or selecting deferred drafts', async () => {
    const model = guidedModel({
      findings: [],
      replies: [
        { index: 4, value: { threadId: 'T-010', body: 'Later', resolve: false } },
        { index: 6, value: { threadId: 'T-002', body: 'First', resolve: true } },
        { index: 9, value: { threadId: 'T-012', body: 'Deferred', resolve: true } },
      ],
    });
    const terminal = new FakeTerminal([
      'toggle-resolve',
      'down',
      'toggle-resolve',
      'down',
      'space',
      'enter',
      'escape',
      'enter',
      'enter',
    ]);

    const selection = await runGuidedPublish(model, terminal);

    expect(terminal.frames[0]).toContain('r toggle resolution');
    const frames = terminal.frames.map(stripVTControlCharacters);
    expect(frames[0]).toMatch(/\[x\] T-002 First +\+resolve/);
    expect(frames[1]).toMatch(/\[x\] T-002 First +│/);
    expect(frames[3]).toMatch(/\[x\] T-010 Later +\+resolve/);
    expect(frames[5]).toMatch(/\[ \] T-012 Deferred +│/);
    expect(terminal.frames[1]).toContain('Reply T-002 · reply only');
    expect(terminal.frames[3]).toContain('Reply T-010 · resolves thread');
    expect(terminal.frames.at(-1)).toContain('Resolve after replying: 1 of 2');
    expect(selection?.replyIndexes).toEqual([6, 4]);
    expect(selection?.resolveReplyIndexes).toEqual([4]);
    expect(model.replies.map(({ value }) => value.resolve)).toEqual([false, true, true]);
  });

  it('keeps r as text in the editor and keeps the resolution toggle local to the session', async () => {
    const model = guidedModel({ findings: [] });
    const terminal = new FakeTerminal(['toggle-resolve', 'edit', 'toggle-resolve', 'save', 'escape']);
    await expect(runGuidedPublish(model, terminal)).resolves.toBeNull();
    expect(model.saveBody).toHaveBeenCalledWith('reply', 3, 'The complete draft reply.r');
    expect(model.replies[0].value.resolve).toBe(true);
    expect(terminal.frames.at(-1)).toContain('Reply T-001 · reply only');
  });

  it('keeps empty categories visible and disabled', async () => {
    const terminal = new FakeTerminal(['escape']);

    await runGuidedPublish(
      guidedModel({
        findings: [],
        summary: { state: 'empty', content: '' },
        note: { content: '   ' },
        checkpoint: { state: 'current', targetHeadSha: '1234567890abcdef' },
      }),
      terminal,
    );

    expect(terminal.frames[0]).toContain('New findings — none');
    expect(terminal.frames[0]).toContain('Thread replies — 1/1 selected');
    expect(terminal.frames[0]).toContain('Overview — none');
    expect(terminal.frames[0]).toContain('Review state — none');
    expect(terminal.frames[0]).toContain('[ ] Summary — none');
    expect(terminal.frames[0]).toContain('[ ] Review note — none');
    expect(terminal.frames[0]).toContain('[ ] Checkpoint — current');
  });

  it('toggles one finding and shows a mixed section', async () => {
    const terminal = new FakeTerminal(['space', 'enter', 'enter']);

    const selection = await runGuidedPublish(guidedModel(), terminal);

    expect(terminal.frames.some((frame) => frame.includes('New findings — 1/2 selected'))).toBe(true);
    expect(selection).toEqual({
      findingIndexes: [9],
      replyIndexes: [3],
      resolveReplyIndexes: [3],
      summary: true,
      note: true,
      checkpoint: false,
    });
  });

  it('keeps section headers out of the focus order and previews the first item', async () => {
    const terminal = new FakeTerminal(['up', 'escape']);

    await runGuidedPublish(guidedModel(), terminal);

    const frame = terminal.frames.at(-1)!;
    expect(frame).toContain('New findings — 2/2 selected');
    expect(frame).not.toContain('> New findings —');
    expect(frame).toContain('> [x] The complete finding body.');
    expect(frame).toContain('The complete finding body.');
  });

  it('renders four peer sections with aggregate status and consistent spacing', async () => {
    const terminal = new FakeTerminal(['escape']);

    await runGuidedPublish(guidedModel(), terminal);

    const listLines = terminal.frames[0]
      .split('\n')
      .map((line) => stripVTControlCharacters(line).split('│')[0].trimEnd());
    expect(listLines).toContain('New findings — 2/2 selected');
    expect(listLines).toContain('Thread replies — 1/1 selected');
    expect(listLines).toContain('Overview — 2/2 selected');
    expect(listLines).toContain('Review state — 0/1 selected');
    for (const heading of ['Thread replies —', 'Overview —', 'Review state —']) {
      const index = listLines.findIndex((line) => line.startsWith(heading));
      expect(listLines[index - 1]).toBe('');
    }
  });

  it('uses a to toggle the section containing the focused item', async () => {
    const terminal = new FakeTerminal(['toggle-group', 'enter', 'enter']);

    const selection = await runGuidedPublish(guidedModel(), terminal);

    expect(selection?.findingIndexes).toEqual([]);
    expect(selection?.replyIndexes).toEqual([3]);
    expect(terminal.frames.at(-2)).toContain('a toggle section');
  });

  it('clears the Thread replies section without changing New findings', async () => {
    const terminal = new FakeTerminal(['down', 'down', 'toggle-group', 'enter', 'enter']);

    const selection = await runGuidedPublish(guidedModel(), terminal);

    expect(selection?.replyIndexes).toEqual([]);
    expect(selection?.findingIndexes).toEqual([4, 9]);
    expect(selection?.checkpoint).toBe(false);
    expect(terminal.frames.some((frame) => frame.includes('Thread replies — 0/1 selected'))).toBe(true);
  });

  it('can reselect the Thread replies section without automatically re-enabling the checkpoint', async () => {
    const terminal = new FakeTerminal(['down', 'down', 'toggle-group', 'toggle-group', 'enter', 'enter']);

    const selection = await runGuidedPublish(guidedModel(), terminal);

    expect(selection?.replyIndexes).toEqual([3]);
    expect(selection?.findingIndexes).toEqual([4, 9]);
    expect(selection?.checkpoint).toBe(false);
  });

  it('advertises only Escape cancellation in the selection footer', async () => {
    const terminal = new FakeTerminal(['escape']);

    await runGuidedPublish(guidedModel(), terminal);

    expect(terminal.frames[0]).toContain('Esc cancel');
    expect(terminal.frames[0]).not.toContain('Ctrl+C');
  });

  it('rerenders immediately when the terminal is resized', async () => {
    const terminal = new FakeTerminal([{ key: 'resize', size: { columns: 80, rows: 20 } }, 'escape']);

    await runGuidedPublish(guidedModel(), terminal);

    expect(terminal.frames).toHaveLength(2);
    expect(terminal.frames[0].split('\n')[0]).toContain('│ Preview');
    expect(terminal.frames[1].split('\n')[0]).not.toContain('│ Preview');
    expect(terminal.frames[1].split('\n')).toContain('Preview');
  });

  it('reserves cursor columns so labels do not move when focus changes', async () => {
    const terminal = new FakeTerminal(['up', 'down', 'down', 'down', 'down', 'down', 'down', 'escape']);

    await runGuidedPublish(guidedModel(), terminal);

    for (const label of ['New findings —', 'Thread replies —', 'Overview —', 'Review state —'] as const) {
      const rows = terminal.frames.map((frame) =>
        stripVTControlCharacters(frame)
          .split('\n')
          .map((line) => line.split('│')[0])
          .find((line) => line.includes(label))!,
      );
      expect(new Set(rows.map((line) => line.indexOf(label)))).toEqual(new Set([0]));
      expect(rows.every((line) => !line.includes('>'))).toBe(true);
    }

    for (const [label, expectedColumn] of [
      ['The complete finding body.', 7],
      ['Another finding.', 7],
      ['T-001', 7],
      ['Summary —', 7],
      ['Review note —', 7],
      ['Mark 12345678 as reviewed', 7],
    ] as const) {
      const columns = terminal.frames.map((frame) =>
        stripVTControlCharacters(frame)
          .split('\n')
          .map((line) => line.split('│')[0])
          .find((line) => line.includes(label))!
          .indexOf(label),
      );
      expect(new Set(columns)).toEqual(new Set([expectedColumn]));

      const rows = terminal.frames.map((frame) =>
        stripVTControlCharacters(frame)
          .split('\n')
          .map((line) => line.split('│')[0])
          .find((line) => line.includes(label))!,
      );
      expect(rows.some((line) => line.includes('>'))).toBe(true);
      expect(rows.some((line) => !line.includes('>'))).toBe(true);
    }
  });

  it('bolds only the focused row without dimming other selectable rows', async () => {
    const previousLevel = chalk.level;
    chalk.level = 1;
    const terminal = new FakeTerminal(['escape']);
    try {
      await runGuidedPublish(guidedModel(), terminal);
    } finally {
      chalk.level = previousLevel;
    }

    const lines = terminal.frames[0].split('\n');
    const focused = lines.find((line) => stripVTControlCharacters(line).includes('> [x] The complete finding body.'))!;
    const unfocused = lines.find((line) => stripVTControlCharacters(line).includes('[x] Another finding.'))!;
    expect(stripVTControlCharacters(focused).indexOf('>')).toBe(1);
    expect(focused).toContain('\u001b[1m');
    expect(unfocused).not.toContain('\u001b[1m');
    expect(unfocused).not.toContain('\u001b[2m');
  });

  it('preserves focused-row bold styling when the sidebar truncates it', async () => {
    const previousLevel = chalk.level;
    chalk.level = 1;
    const terminal = new FakeTerminal(['escape'], { columns: 100, rows: 30 });
    try {
      await runGuidedPublish(
        guidedModel({
          findings: [
            {
              ...guidedModel().findings[0],
              value: {
                ...guidedModel().findings[0].value,
                newPath: `src/${'long-path-'.repeat(8)}file.ts`,
              },
            },
          ],
        }),
        terminal,
      );
    } finally {
      chalk.level = previousLevel;
    }

    const focused = terminal.frames[0]
      .split('\n')
      .find((line) => stripVTControlCharacters(line).includes('> [x] The complete finding body.'))!;
    expect(stripVTControlCharacters(focused.split('│')[0])).toContain('…');
    expect(focused).toContain('\u001b[1m');
  });

  it('dims keyboard hints without muting selection status', async () => {
    const previousLevel = chalk.level;
    chalk.level = 1;
    const terminal = new FakeTerminal(['escape']);
    try {
      await runGuidedPublish(guidedModel(), terminal);
    } finally {
      chalk.level = previousLevel;
    }

    const lines = terminal.frames[0].split('\n');
    const status = lines.find((line) => stripVTControlCharacters(line).includes('items selected'))!;
    const hints = lines.find((line) => stripVTControlCharacters(line).includes('↑↓/wheel navigate'))!;
    const reply = lines.find((line) => line.includes('T-001'))!;
    expect(status).not.toContain('\u001b[2m');
    expect(hints).toContain('\u001b[2m');
    expect(reply).toContain('\u001b[2m +resolve');
  });

  it('selects replies independently from findings', async () => {
    const terminal = new FakeTerminal(['down', 'down', 'space', 'enter', 'enter']);

    const selection = await runGuidedPublish(guidedModel(), terminal);

    expect(selection?.findingIndexes).toEqual([4, 9]);
    expect(selection?.replyIndexes).toEqual([]);
    expect(selection?.checkpoint).toBe(false);
  });

  it('turns the checkpoint off when a draft is deferred and keeps it off on reselection', async () => {
    const model = guidedModel({ findings: [], replies: [], summary: { state: 'empty', content: '' } });
    const terminal = new FakeTerminal(['down', 'space', 'up', 'space', 'space', 'enter', 'enter']);

    const selection = await runGuidedPublish(model, terminal);

    expect(terminal.frames[2]).toContain('[x] Mark 12345678 as reviewed');
    expect(selection?.note).toBe(true);
    expect(selection?.checkpoint).toBe(false);
  });

  it('warns when checkpoint is explicitly enabled with a deferred draft', async () => {
    const terminal = new FakeTerminal(['space', 'down', 'down', 'down', 'down', 'down', 'space', 'enter', 'enter']);

    const selection = await runGuidedPublish(guidedModel(), terminal);

    expect(selection?.checkpoint).toBe(true);
    expect(selection?.findingIndexes).toEqual([9]);
    expect(terminal.frames.at(-1)).toContain(
      'Warning: the checkpoint will be recorded while 1 draft remains unpublished.',
    );
  });

  it('names an unselected document when checkpoint is explicitly enabled', async () => {
    const terminal = new FakeTerminal(['down', 'down', 'down', 'space', 'down', 'down', 'space', 'enter', 'enter']);

    const selection = await runGuidedPublish(guidedModel(), terminal);

    expect(selection?.summary).toBe(false);
    expect(selection?.checkpoint).toBe(true);
    expect(terminal.frames.at(-1)).toContain('Summary will remain unpublished.');
    expect(terminal.frames.at(-1)).toContain(
      'Warning: the checkpoint will be recorded while Summary remains unpublished.',
    );
  });

  it('cancels without returning a selection and always closes the terminal', async () => {
    const terminal = new FakeTerminal(['escape']);

    const selection = await runGuidedPublish(guidedModel(), terminal);

    expect(selection).toBeNull();
    expect(terminal.starts).toBe(1);
    expect(terminal.stops).toBe(1);
  });

  it('confirms the exact selected material and deferred drafts', async () => {
    const terminal = new FakeTerminal(['space', 'enter', 'enter']);

    await runGuidedPublish(guidedModel(), terminal);

    expect(terminal.frames.at(-1)).toContain('Publish:\n\n  1 finding\n  1 reply\n  Summary\n  Review note');
    expect(terminal.frames.at(-1)).not.toContain('  Checkpoint');
    expect(terminal.frames.at(-1)).toContain('1 finding will remain as a draft.');
    expect(terminal.frames.at(-1)).toContain('Enter publish    Esc back');
  });

  it('previews finding metadata, anchor, and body without explanatory labels', async () => {
    const terminal = new FakeTerminal(['escape']);

    await runGuidedPublish(guidedModel(), terminal);

    expect(terminal.frames[0]).toContain('HIGH · correctness');
    expect(terminal.frames[0]).toContain('old lines 14–16');
    expect(terminal.frames[0]).toContain('new lines 15–17');
    expect(terminal.frames[0]).toContain('+ |   17 │ replacement();');
    expect(terminal.frames[0]).toContain('The complete finding body.');
    expect(terminal.frames[0]).toContain('🤖 AI-generated via revpack · Model: GPT-5.6');
    expect(terminal.frames[0]).not.toContain('model metadata is missing');
    expect(terminal.frames[0]).not.toContain('Finding —');
    expect(terminal.frames[0]).not.toContain('Anchor context');
    expect(terminal.frames[0]).not.toContain('Finding body');
    expect(terminal.frames[0].indexOf('+ |   17 │ replacement();')).toBeLessThan(
      terminal.frames[0].lastIndexOf('The complete finding body.'),
    );
  });

  it('soft-wraps long code rows beneath the code gutter without losing content', async () => {
    const longContext = `+ |   17 │ ${'segment '.repeat(20)}tail`;
    const terminal = new FakeTerminal(['escape'], { columns: 100, rows: 24 });

    await runGuidedPublish(guidedModel({ findingContexts: new Map([[4, longContext]]) }), terminal);

    const frame = terminal.frames[0];
    expect(frame).toContain('+ |   17 │ segment');
    expect(frame.match(/\bsegment\b/g)).toHaveLength(20);
    expect(frame).toContain('tail');
    expect(
      frame
        .split('\n')
        .map((line) => line.slice(line.indexOf('│') + 1))
        .filter((line) => line.includes('segment'))
        .every((line) => !line.includes('…')),
    ).toBe(true);
    expect(frame.split('\n').some((line) => /\s│\s+\u2502 segment/.test(stripVTControlCharacters(line)))).toBe(true);
    for (const line of frame.split('\n')) {
      expect(stringWidth(stripVTControlCharacters(line))).toBeLessThanOrEqual(100);
    }
  });

  it('keeps gutter glyphs inside long source lines in the code content', async () => {
    const code = `const separator = ' │ '; ${'segment '.repeat(12)}tail`;
    const terminal = new FakeTerminal(['escape'], { columns: 64, rows: 40 });

    await runGuidedPublish(guidedModel({ findingContexts: new Map([[4, `+ |   17 │ ${code}`]]) }), terminal);

    const frameLines = stripVTControlCharacters(terminal.frames[0]).split('\n');
    const firstCodeRow = frameLines.findIndex((line) => line.startsWith('+ |   17 │ '));
    expect(firstCodeRow).toBeGreaterThanOrEqual(0);

    const wrappedRows: string[] = [];
    for (const line of frameLines.slice(firstCodeRow)) {
      if (!line.startsWith('+ |   17 │ ') && !/^ {9}│ /u.test(line)) break;
      wrappedRows.push(line);
    }
    expect(wrappedRows.slice(1)).not.toHaveLength(0);
    expect(wrappedRows.slice(1).every((line) => /^ {9}│ /u.test(line))).toBe(true);

    const reconstructed = wrappedRows.map((line) => line.slice(line.indexOf('│ ') + 2)).join('');
    expect(reconstructed).toBe(code);
  });

  it('preserves indentation and spacing when wrapping code rows', async () => {
    const indentation = '    ';
    const code = `${indentation}${'identifier'.repeat(10)}  tail`;
    const terminal = new FakeTerminal(['escape'], { columns: 64, rows: 40 });

    await runGuidedPublish(guidedModel({ findingContexts: new Map([[4, `+ |   17 │ ${code}`]]) }), terminal);

    const frameLines = stripVTControlCharacters(terminal.frames[0]).split('\n');
    const firstCodeRow = frameLines.findIndex((line) => line.startsWith('+ |   17 │ '));
    expect(firstCodeRow).toBeGreaterThanOrEqual(0);

    const wrappedRows: string[] = [];
    for (const line of frameLines.slice(firstCodeRow)) {
      if (!line.startsWith('+ |   17 │ ') && !/^\s+│ /.test(line)) break;
      wrappedRows.push(line);
    }
    expect(wrappedRows.slice(1)).not.toHaveLength(0);
    expect(wrappedRows.slice(1).every((line) => line.slice(line.indexOf('│ ') + 2).startsWith(indentation))).toBe(true);
    expect(wrappedRows.every((line) => stringWidth(line) <= 62)).toBe(true);

    const reconstructed = wrappedRows
      .map((line, index) => {
        const content = line.slice(line.indexOf('│ ') + 2);
        return index === 0 ? content : content.slice(indentation.length);
      })
      .join('');
    expect(reconstructed).toBe(code);
  });

  it('wraps interior Code Span rows after the line-number separator', async () => {
    const indentation = '  ';
    const code = `${indentation}${'identifier'.repeat(10)}  tail`;
    const context = [`+ ┌   16 │ ${code}`, `+ │   17 │ ${code}`, `+ └   18 │ ${code}`].join('\n');
    const terminal = new FakeTerminal(['escape'], { columns: 64, rows: 40 });

    await runGuidedPublish(guidedModel({ findingContexts: new Map([[4, context]]) }), terminal);

    const frameLines = stripVTControlCharacters(terminal.frames[0]).split('\n');
    const startCodeRow = frameLines.findIndex((line) => line.startsWith('+ ┌   16 │ '));
    const firstCodeRow = frameLines.findIndex((line) => line.startsWith('+ │   17 │ '));
    const endCodeRow = frameLines.findIndex((line) => /^\+ [│└] {3}18 │ /u.test(line));
    const afterContext = frameLines.findIndex((line, index) => index > endCodeRow && line === '');
    expect(startCodeRow).toBeGreaterThanOrEqual(0);
    expect(firstCodeRow).toBeGreaterThanOrEqual(0);
    expect(endCodeRow).toBeGreaterThanOrEqual(0);
    expect(afterContext).toBeGreaterThan(endCodeRow);

    const startWrappedRows = frameLines.slice(startCodeRow + 1, firstCodeRow);
    const wrappedRows = frameLines.slice(firstCodeRow + 1, endCodeRow);
    const endRows = frameLines.slice(endCodeRow, afterContext);
    expect(startWrappedRows).not.toHaveLength(0);
    expect(wrappedRows).not.toHaveLength(0);
    expect(endRows).not.toHaveLength(1);
    expect(startWrappedRows.every((line) => /^ {2}│ {6}│ {3}\S/u.test(line))).toBe(true);
    expect(wrappedRows.every((line) => /^ {2}│ {6}│ {3}\S/u.test(line))).toBe(true);
    expect(endRows.slice(0, -1).every((line) => line[2] === '│')).toBe(true);
    expect(endRows.at(-1)?.[2]).toBe('└');
    expect([...startWrappedRows, ...wrappedRows, ...endRows].every((line) => stringWidth(line) <= 62)).toBe(true);
  });

  it('keeps an unwrapped Code Span closing corner on its source row', async () => {
    const context = ['+ ┌   16 │ first();', '+ └   17 │ last();'].join('\n');
    const terminal = new FakeTerminal(['escape'], { columns: 64, rows: 40 });

    await runGuidedPublish(guidedModel({ findingContexts: new Map([[4, context]]) }), terminal);

    const frame = stripVTControlCharacters(terminal.frames[0]);
    expect(frame).toContain('+ └   17 │ last();');
    expect(frame).not.toContain('+ │   17 │ last();');
  });

  it('keeps an unselected finding preview independent of publish state', async () => {
    const terminal = new FakeTerminal(['space', 'escape']);

    await runGuidedPublish(guidedModel(), terminal);

    expect(terminal.frames.at(-1)).toContain('The complete finding body.');
    expect(terminal.frames.at(-1)).not.toContain('Finding — will remain a draft');
    expect(terminal.frames.at(-1)).not.toContain('Finding body —');
  });

  it('does not repeat identical paths in a finding location', async () => {
    const terminal = new FakeTerminal(['down', 'escape']);

    await runGuidedPublish(guidedModel(), terminal);

    const frame = terminal.frames.at(-1)!;
    expect(frame).toContain('src/other.ts · old line 5');
    expect(frame).not.toContain('src/other.ts → src/other.ts');
  });

  it('defers missing threads even when toggling the entire reply section', async () => {
    const terminal = new FakeTerminal(['space', 'toggle-resolve', 'toggle-group', 'toggle-group', 'enter', 'enter']);
    const model = guidedModel({
      findings: [],
      replies: [
        { index: 1, missing: true, value: { threadId: 'T-001', body: 'Gone', resolve: true } },
        { index: 2, value: { threadId: 'T-002', body: 'Available', resolve: true } },
      ],
    });
    const selection = await runGuidedPublish(model, terminal);
    expect(terminal.frames[0]).toContain('Thread missing from bundle');
    expect(terminal.frames[0]).not.toContain('Space toggle');
    expect(terminal.frames[0]).not.toContain('r toggle resolution');
    expect(stripVTControlCharacters(terminal.frames[0])).not.toMatch(/T-001 .*\+resolve/);
    expect(selection).toMatchObject({ replyIndexes: [2], resolveReplyIndexes: [2], checkpoint: false });
  });

  it('keeps already resolved threads replyable without offering another resolution', async () => {
    const replyContexts = new Map([
      [
        3,
        {
          provider: 'gitlab' as const,
          targetRef: {
            provider: 'gitlab' as const,
            repository: 'group/project',
            targetType: 'merge_request' as const,
            targetId: '42',
          },
          threadId: 'provider-thread-1',
          resolved: true,
          resolvable: true,
          position: { filePath: 'src/reply.ts', newLine: 21 },
          comments: [
            {
              id: 'comment-1',
              body: '- **Original** reviewer context with `inline code`.',
              author: 'reviewer',
              createdAt: '2026-07-01T00:00:00Z',
              updatedAt: '2026-07-01T00:00:00Z',
              origin: 'human' as const,
              system: false,
            },
          ],
        },
      ],
    ]);
    const terminal = new FakeTerminal(['down', 'down', 'toggle-resolve', 'enter', 'enter']);
    const selection = await runGuidedPublish(guidedModel({ replyContexts }), terminal);
    expect(selection?.replyIndexes).toEqual([3]);
    expect(selection?.resolveReplyIndexes).toEqual([]);
    const frame = terminal.frames.at(-2)!;
    expect(frame).toContain('Reply T-001 · already resolved · reply only');
    expect(frame).not.toContain('r toggle resolution');
    expect(frame).not.toContain('+resolve');
    expect(frame).toContain('src/reply.ts · new line 21');
    expect(frame).toContain('In reply to @reviewer:');
    expect(stripVTControlCharacters(frame)).toContain('> • Original reviewer context with inline code.');
    expect(frame).not.toContain('**Original**');
    expect(frame).not.toContain('`inline code`');
    expect(frame).toContain('The complete draft reply.');
    expect(frame).toContain('🤖 AI-generated via revpack · Model: GPT-5.6');
    expect(frame).not.toContain('Thread context — not published');
    expect(frame).not.toContain('Thread state:');
    expect(frame).not.toContain('will be published');
    expect(stripVTControlCharacters(frame).indexOf('> • Original reviewer context with inline code.')).toBeLessThan(
      frame.lastIndexOf('The complete draft reply.'),
    );
  });

  it('warns when a draft has no usable model attribution', async () => {
    const model = guidedModel();
    model.findings[0].value.generation = undefined;
    const terminal = new FakeTerminal(['escape']);

    await runGuidedPublish(model, terminal);

    expect(terminal.frames[0]).toContain('🤖 AI-generated via revpack');
    expect(terminal.frames[0]).toContain('Warning: model metadata is missing or invalid; generic AI');
    expect(terminal.frames[0]).toContain('will be published.');
  });

  it('keeps an unselected reply preview independent of publish state', async () => {
    const terminal = new FakeTerminal(['down', 'down', 'space', 'escape']);

    await runGuidedPublish(guidedModel(), terminal);

    const frame = terminal.frames.at(-1)!;
    expect(frame).toContain('Reply T-001 · resolves thread');
    expect(frame).toContain('Thread context unavailable for T-001.');
    expect(frame).toContain('The complete draft reply.');
    expect(frame).not.toContain('Reply T-001 — will remain a draft');
    expect(frame).not.toContain('Publishing this reply');
  });

  it('limits reply context to the original comment and six visible lines', async () => {
    const replyContexts = new Map([
      [
        3,
        {
          provider: 'gitlab' as const,
          targetRef: {
            provider: 'gitlab' as const,
            repository: 'group/project',
            targetType: 'merge_request' as const,
            targetId: '42',
          },
          threadId: 'provider-thread-1',
          resolved: false,
          resolvable: true,
          comments: [
            {
              id: 'comment-1',
              body: Array.from({ length: 10 }, (_, index) => `context line ${index + 1}`).join('\n'),
              author: 'reviewer',
              createdAt: '2026-07-01T00:00:00Z',
              updatedAt: '2026-07-01T00:00:00Z',
              origin: 'human' as const,
              system: false,
            },
            {
              id: 'comment-2',
              body: 'Later thread reply should not consume the preview.',
              author: 'author',
              createdAt: '2026-07-02T00:00:00Z',
              updatedAt: '2026-07-02T00:00:00Z',
              origin: 'human' as const,
              system: false,
            },
          ],
        },
      ],
    ]);
    const terminal = new FakeTerminal(['down', 'down', 'escape']);

    await runGuidedPublish(guidedModel({ replyContexts }), terminal);

    const frame = terminal.frames.at(-1)!;
    expect(frame).toContain('> context line 1');
    expect(frame).toContain('> context line 5');
    expect(frame).toContain('> …');
    expect(frame).not.toContain('context line 6');
    expect(frame).not.toContain('Later thread reply should not consume the preview.');
  });

  it('previews the complete managed summary content', async () => {
    const content = '# Review summary\n\nComplete summary details.\n\n```ts\nconst kept = true;\n```';
    const terminal = new FakeTerminal(['down', 'down', 'down', 'escape']);

    await runGuidedPublish(guidedModel({ summary: { state: 'modified since publish', content } }), terminal);

    const frame = terminal.frames.at(-1)!;
    expect(frame).toContain('Updates the managed PR/MR description section.');
    expect(frame).toContain('Review summary');
    expect(frame).toContain('Complete summary details.');
    expect(frame).toContain('[ts]');
    expect(frame).toContain('const kept = true;');
    expect(frame).not.toContain('# Review summary');
    expect(frame).not.toContain('```');
  });

  it('styles only outgoing review material and leaves contextual Markdown literal', async () => {
    const baseFinding = guidedModel().findings[0];
    const terminal = new FakeTerminal(['escape']);

    await runGuidedPublish(
      guidedModel({
        findings: [
          {
            ...baseFinding,
            value: {
              ...baseFinding.value,
              body: '**Outgoing finding** with `code`.',
            },
          },
        ],
        findingContexts: new Map([[4, '+ |   17 │ **context remains literal**']]),
      }),
      terminal,
    );

    const frame = stripVTControlCharacters(terminal.frames[0]);
    expect(frame).toContain('Outgoing finding with code.');
    expect(frame).not.toContain('**Outgoing finding**');
    expect(frame).toContain('**context remains literal**');
  });

  it('keeps an unselected summary preview independent of publish state', async () => {
    const terminal = new FakeTerminal(['down', 'down', 'down', 'space', 'escape']);

    await runGuidedPublish(guidedModel(), terminal);

    const frame = terminal.frames.at(-1)!;
    expect(frame).toContain('Summary');
    expect(frame).toContain('Updates the managed PR/MR description section.');
    expect(frame).not.toContain('Summary — will remain unpublished');
    expect(frame).not.toContain('will not be updated');
  });

  it('previews a complete review note with GitHub review delivery', async () => {
    const content = 'Complete target note.\n\nHandover: keep this final prompt.';
    const terminal = new FakeTerminal(['down', 'down', 'down', 'down', 'escape']);

    await runGuidedPublish(guidedModel({ provider: 'github', note: { content } }), terminal);

    const frame = terminal.frames.at(-1)!;
    expect(frame).toContain('Included in the GitHub review with selected findings.');
    expect(frame).toContain('Complete target note.');
    expect(frame).toContain('Handover: keep this final prompt.');
    expect(frame).toContain('🤖 AI-generated via revpack');
    expect(frame).not.toContain('Model:');
  });

  it('keeps an unselected review note preview independent of publish state', async () => {
    const terminal = new FakeTerminal(['down', 'down', 'down', 'down', 'space', 'escape']);

    await runGuidedPublish(guidedModel({ provider: 'github' }), terminal);

    const frame = terminal.frames.at(-1)!;
    expect(frame).toContain('Review note');
    expect(frame).toContain('Included in the GitHub review with selected findings.');
    expect(frame).not.toContain('Review note — will remain unpublished');
    expect(frame).not.toContain('will not be published');
  });

  it('uses target-level note delivery when no GitHub findings are selected', async () => {
    const terminal = new FakeTerminal(['down', 'down', 'escape']);

    await runGuidedPublish(guidedModel({ provider: 'github', findings: [] }), terminal);

    const frame = terminal.frames.at(-1)!;
    expect(frame).toContain('Review note');
    expect(frame).toContain('Creates a target-level review note.');
    expect(frame).not.toContain('Included in the GitHub review with selected findings.');
  });

  it('previews checkpoint state, target head, recorded state, and deferred-draft warning', async () => {
    const terminal = new FakeTerminal(['space', 'down', 'down', 'down', 'down', 'down', 'space', 'escape']);

    await runGuidedPublish(guidedModel(), terminal);

    const frame = terminal.frames.at(-1)!;
    expect(frame).toContain('Checkpoint');
    expect(frame).toContain('Target head: 12345678');
    expect(frame).toContain('Current state: needs update');
    expect(frame).toContain('Drafts remaining: 1');
    expect(frame).not.toContain('Checkpoint — will be recorded');
    expect(frame).not.toContain('Records the reviewed target head');
    expect(frame).toContain('Warning: the checkpoint will be recorded while 1 draft remains unpublished.');
  });

  it('colors checkpoint warnings yellow', async () => {
    const previousLevel = chalk.level;
    chalk.level = 1;
    const terminal = new FakeTerminal(['space', 'down', 'down', 'down', 'down', 'down', 'space', 'escape']);
    try {
      await runGuidedPublish(guidedModel(), terminal);
    } finally {
      chalk.level = previousLevel;
    }

    const warnings = terminal.frames
      .at(-1)!
      .split('\n')
      .filter((line) => stripVTControlCharacters(line).includes('Warning:'));
    expect(warnings).toHaveLength(1);
    expect(warnings.every((line) => line.includes('\u001b[33mWarning:'))).toBe(true);
  });

  it('keeps an unselected checkpoint preview independent of publish state', async () => {
    const terminal = new FakeTerminal(['down', 'down', 'down', 'down', 'down', 'escape']);

    await runGuidedPublish(guidedModel(), terminal);

    const frame = terminal.frames.at(-1)!;
    expect(frame).toContain('Checkpoint');
    expect(frame).toContain('Future incremental reviews start from this commit.');
    expect(frame).toContain('Current state: needs update');
    expect(frame).not.toContain('Checkpoint — will not be recorded');
    expect(frame).not.toContain('The current review state will not be recorded.');
  });

  it('neutralizes terminal control sequences in every preview source while preserving safe newlines', async () => {
    const escape = String.fromCharCode(27);
    const csi = `${escape}[2J`;
    const osc = `${escape}]0;owned${String.fromCharCode(7)}`;
    const c1Csi = `${String.fromCharCode(0x9b)}31m`;
    const poison = `${csi}${osc}${String.fromCharCode(8)}${c1Csi}\r`;
    const findings = [
      {
        index: 4,
        value: {
          oldPath: `old${poison}-safe.ts`,
          newPath: `new${poison}-safe.ts`,
          newLine: 17,
          body: `finding line one\nfinding ${poison}line two`,
          severity: 'high' as const,
          category: `correct${poison}ness`,
        },
      },
    ];
    const replies = [
      {
        index: 3,
        value: {
          threadId: `T-${poison}safe`,
          body: `reply line one\nreply ${poison}line two`,
          resolve: false,
        },
      },
    ];
    const baseContext = {
      provider: 'gitlab' as const,
      targetRef: {
        provider: 'gitlab' as const,
        repository: 'group/project',
        targetType: 'merge_request' as const,
        targetId: '42',
      },
      threadId: 'provider-thread-1',
      resolved: false,
      resolvable: true,
      position: { filePath: `context${poison}-safe.ts`, newLine: 21 },
      comments: [
        {
          id: 'comment-1',
          body: `context ${poison}safe`,
          author: `review${poison}er`,
          createdAt: '2026-07-01T00:00:00Z',
          updatedAt: '2026-07-01T00:00:00Z',
          origin: 'human' as const,
          system: false,
        },
      ],
    };
    const terminal = new FakeTerminal(['down', 'down', 'down', 'escape'], { columns: 80, rows: 40 });

    await runGuidedPublish(
      guidedModel({
        findings,
        findingContexts: new Map([[4, `+ |   17 │ context ${poison}safe`]]),
        replies,
        replyContexts: new Map([[3, baseContext]]),
        summary: { state: 'pending', content: `summary line one\nsummary ${poison}line two` },
        note: { content: `note line one\nnote ${poison}line two` },
      }),
      terminal,
    );

    const output = terminal.frames.join('\n');
    expect(output).not.toContain(csi);
    expect(output).not.toContain(osc);
    expect(output).not.toContain(c1Csi);
    expect(output).not.toContain(String.fromCharCode(8));
    expect(output).not.toContain('\r');
    expect(output).toContain('HIGH · correctness');
    expect(output).toContain('old-safe.ts → new-safe.ts · new line 17');
    expect(output).toContain('context safe');
    expect(output).toContain('Reply T-safe');
    expect(output).toContain('In reply to @reviewer:');
    expect(output).toContain('> context safe');
    expect(terminal.frames[2]).toContain('summary line one\nsummary line two');
    expect(terminal.frames[3]).toContain('note line one\nnote line two');
  });

  it('renders the list and preview side by side on a wide terminal', async () => {
    const terminal = new FakeTerminal(['escape'], { columns: 120, rows: 30 });

    await runGuidedPublish(guidedModel(), terminal);

    const heading = stripVTControlCharacters(terminal.frames[0].split('\n')[0]);
    expect(heading).toMatch(/^Selection\s+│ Preview$/);
    expect(heading.indexOf('│')).toBe(46);
    expect(terminal.frames[0]).toContain('HIGH · correctness');
  });

  it('shows extracted finding titles before their source positions', async () => {
    const [first, second] = guidedModel().findings;
    const terminal = new FakeTerminal(['escape'], { columns: 120, rows: 30 });

    await runGuidedPublish(
      guidedModel({
        findings: [
          {
            ...first,
            value: {
              ...first.value,
              body: '**Potential null dereference**: The changed access can throw.',
            },
          },
          {
            ...second,
            value: {
              ...second.value,
              body: '## Missing rollback\n\nThe failed operation leaves partial state.',
            },
          },
        ],
      }),
      terminal,
    );

    const frame = stripVTControlCharacters(terminal.frames[0]);
    const focusedFinding = frame.split('\n').find((line) => line.includes('Potential null dereference'))!;
    expect(focusedFinding).toContain('> [x] Potential null dereference');
    expect(focusedFinding.indexOf('Potential null dereference')).toBeLessThan(focusedFinding.indexOf('src/new'));
    expect(frame).toContain('[x] Missing rollback · src/other.ts:5');
  });

  it('orders reply drafts naturally by thread ID instead of file position', async () => {
    const replies = ['T-010', 'T-002', 'T-001'].map((threadId, index) => ({
      index,
      value: {
        threadId,
        body: `Reply for ${threadId}`,
        resolve: false,
      },
    }));
    const terminal = new FakeTerminal(['escape'], { columns: 120, rows: 30 });

    await runGuidedPublish(guidedModel({ findings: [], replies }), terminal);

    const frame = stripVTControlCharacters(terminal.frames[0]);
    expect(frame.indexOf('T-001')).toBeLessThan(frame.indexOf('T-002'));
    expect(frame.indexOf('T-002')).toBeLessThan(frame.indexOf('T-010'));
  });

  it('renders both pane titles in bold', async () => {
    const previousLevel = chalk.level;
    chalk.level = 1;
    const terminal = new FakeTerminal(['escape'], { columns: 120, rows: 30 });
    try {
      await runGuidedPublish(guidedModel(), terminal);
    } finally {
      chalk.level = previousLevel;
    }

    const firstLine = terminal.frames[0].split('\n')[0];
    expect(firstLine).toContain('\u001b[1mSelection\u001b[22m');
    expect(firstLine).toContain('\u001b[1mPreview\u001b[22m');
  });

  it('stacks the preview below the list on a narrow terminal', async () => {
    const terminal = new FakeTerminal(['escape'], { columns: 64, rows: 30 });

    await runGuidedPublish(guidedModel(), terminal);

    const lines = terminal.frames[0].split('\n').map((line) => stripVTControlCharacters(line));
    expect(lines[0]).toBe('Selection');
    const previewHeading = lines.indexOf('Preview');
    expect(previewHeading).toBeGreaterThan(lines.findIndex((line) => line.startsWith('Review state —')));
    expect(lines[previewHeading - 1]).toBe('');
    expect(terminal.frames[0]).toContain('The complete finding body.');
  });

  it('keeps the narrow selection footer on the terminal bottom row', async () => {
    const terminal = new FakeTerminal(['down', 'down', 'down', 'down', 'escape'], { columns: 64, rows: 30 });

    await runGuidedPublish(guidedModel(), terminal);

    expect(terminal.frames.map((frame) => frame.split('\n').length)).toEqual([30, 30, 30, 30, 30]);
    const initialLines = terminal.frames[0].split('\n').map((line) => stripVTControlCharacters(line));
    expect(initialLines.indexOf('Preview')).toBe(
      initialLines.findIndex((line) => line.startsWith('Review state —')) + 3,
    );
  });

  it.each([
    ['finding', [] as PublishTerminalKey[], 'HIGH · correctness'],
    ['reply', ['down', 'down'] as PublishTerminalKey[], 'Reply T-001'],
  ])('keeps the %s section heading structural while showing an item preview', async (_section, keys, preview) => {
    const terminal = new FakeTerminal([...keys, 'escape'], { columns: 120, rows: 30 });

    await runGuidedPublish(guidedModel(), terminal);

    const firstLine = stripVTControlCharacters(terminal.frames.at(-1)!.split('\n')[0]);
    expect(firstLine).toMatch(/^Selection\s+│ Preview$/);
    expect(terminal.frames.at(-1)).toContain(preview);
  });

  it('keeps narrow physical lines within the terminal while retaining the complete scrollable preview', async () => {
    const baseFinding = guidedModel().findings[0];
    const terminal = new FakeTerminal([...Array.from({ length: 20 }, () => 'page-down' as const), 'escape'], {
      columns: 36,
      rows: 18,
    });

    await runGuidedPublish(
      guidedModel({
        findings: [
          {
            ...baseFinding,
            value: {
              ...baseFinding.value,
              oldPath: `src/${'old-path-'.repeat(8)}file.ts`,
              newPath: `src/${'new-path-'.repeat(8)}file.ts`,
              category: `correctness-${'long-'.repeat(8)}category`,
              body: `${'complete preview words '.repeat(12)}\nTAIL_OF_COMPLETE_PREVIEW`,
            },
          },
        ],
      }),
      terminal,
    );

    for (const frame of terminal.frames) {
      for (const line of frame.split('\n')) {
        expect(stringWidth(stripVTControlCharacters(line))).toBeLessThanOrEqual(36);
      }
    }
    expect(terminal.frames[0]).not.toContain('TAIL_OF_COMPLETE_PREVIEW');
    expect(terminal.frames.some((frame) => frame.includes('TAIL_OF_COMPLETE_PREVIEW'))).toBe(true);
  });

  it('wraps emoji and CJK content without splitting graphemes or exceeding the terminal width', async () => {
    const baseFinding = guidedModel().findings[0];
    const terminal = new FakeTerminal(['escape'], { columns: 36, rows: 24 });

    await runGuidedPublish(
      guidedModel({
        findings: [
          {
            ...baseFinding,
            value: {
              ...baseFinding.value,
              oldPath: 'src/審査対象.ts',
              newPath: 'src/審査対象.ts',
              category: '正確性',
              body: '審査 👩‍💻 修正内容を確認してください 👩‍💻 完了',
            },
          },
        ],
      }),
      terminal,
    );

    for (const line of terminal.frames[0].split('\n')) {
      expect(stringWidth(stripVTControlCharacters(line))).toBeLessThanOrEqual(36);
    }
    expect(terminal.frames[0]).toContain('👩‍💻');
    expect(terminal.frames[0]).not.toContain('👩\n‍💻');
    expect(terminal.frames[0]).not.toContain('👩‍\n💻');
    expect(terminal.frames[0]).not.toContain('�');
  });

  it('shows the old path for findings on deleted files', async () => {
    const baseFinding = guidedModel().findings[0];
    const terminal = new FakeTerminal(['escape']);

    await runGuidedPublish(
      guidedModel({
        findings: [
          {
            ...baseFinding,
            value: {
              ...baseFinding.value,
              oldPath: 'src/deleted.ts',
              newPath: '',
              oldLine: 17,
              newLine: undefined,
            },
          },
        ],
      }),
      terminal,
    );

    expect(terminal.frames[0]).toContain('src/deleted.ts →');
    expect(terminal.frames[0]).toContain('old lines 14–17');
  });

  it('scrolls a long list while keeping the highlighted item visible', async () => {
    const findings = Array.from({ length: 12 }, (_, index) => ({
      index,
      value: {
        oldPath: `src/file-${index}.ts`,
        newPath: `src/file-${index}.ts`,
        newLine: index + 1,
        body: `Finding number ${index}`,
        severity: 'medium' as const,
        category: 'correctness',
      },
    }));
    const terminal = new FakeTerminal([...Array.from({ length: 11 }, () => 'down' as const), 'escape'], {
      columns: 120,
      rows: 12,
    });

    await runGuidedPublish(guidedModel({ findings }), terminal);

    expect(terminal.frames[0]).not.toContain('src/file-11.ts:12');
    expect(terminal.frames.at(-1)).toContain('> [x] Finding number 11 · src/file-11.ts:12');
    expect(terminal.frames.at(-1)).not.toContain('src/file-0.ts:1');
  });

  it('scrolls a long preview independently with Page Down', async () => {
    const body = Array.from({ length: 20 }, (_, index) => `body-line-${String(index + 1).padStart(2, '0')}`).join('\n');
    const findings = [
      {
        ...guidedModel().findings[0],
        value: { ...guidedModel().findings[0].value, body },
      },
    ];
    const terminal = new FakeTerminal(['page-down', 'page-down', 'page-down', 'page-down', 'escape'], {
      columns: 120,
      rows: 12,
    });

    await runGuidedPublish(guidedModel({ findings }), terminal);

    expect(terminal.frames[0]).not.toContain('body-line-10');
    expect(terminal.frames.at(-1)).toContain('body-line-11');
    expect(terminal.frames.at(-1)).toContain('> [x] body-line-01 · src/new.ts:17');
  });

  it('scrolls the preview with the mouse wheel when the pointer is over the preview', async () => {
    const body = [
      'Preview-only opening line',
      ...Array.from({ length: 20 }, (_, index) => `body-line-${String(index + 1).padStart(2, '0')}`),
    ].join('\n');
    const baseFinding = guidedModel().findings[0];
    const terminal = new FakeTerminal(
      [
        ...Array.from({ length: 5 }, () => ({ kind: 'mouse-wheel', direction: 'down', x: 80, y: 5 }) as const),
        ...Array.from({ length: 5 }, () => ({ kind: 'mouse-wheel', direction: 'up', x: 80, y: 5 }) as const),
        'escape',
      ],
      { columns: 120, rows: 12 },
    );

    await runGuidedPublish(
      guidedModel({
        findings: [{ ...baseFinding, value: { ...baseFinding.value, body } }],
        findingContexts: new Map(),
      }),
      terminal,
    );

    expect(terminal.frames[0]).not.toContain('body-line-10');
    expect(terminal.frames[5]).toContain('body-line-10');
    expect(terminal.frames.at(-1)).toContain('body-line-01');
  });

  it('moves selection focus with the mouse wheel when the pointer is over the list', async () => {
    const terminal = new FakeTerminal([{ kind: 'mouse-wheel', direction: 'down', x: 10, y: 5 }, 'escape']);

    await runGuidedPublish(guidedModel(), terminal);

    expect(terminal.frames.at(-1)).toContain('> [x] Another finding. · src/other.ts:5');
    expect(terminal.frames.at(-1)).toContain('LOW · testing');
  });

  it('scrolls back from the end of a preview with Page Up', async () => {
    const body = Array.from({ length: 20 }, (_, index) => `body-line-${String(index + 1).padStart(2, '0')}`).join('\n');
    const baseFinding = guidedModel().findings[0];
    const terminal = new FakeTerminal(
      [...Array.from({ length: 20 }, () => 'page-down' as const), 'page-up', 'escape'],
      { columns: 120, rows: 12 },
    );

    await runGuidedPublish(
      guidedModel({ findings: [{ ...baseFinding, value: { ...baseFinding.value, body } }] }),
      terminal,
    );

    expect(terminal.frames.at(-2)).toContain('body-line-20');
    expect(terminal.frames.at(-2)).not.toContain('body-line-10');
    expect(terminal.frames.at(-1)).toContain('body-line-11');
    expect(terminal.frames.at(-1)).not.toContain('body-line-20');
  });

  it('offers only refresh or cancel for a stale review bundle', async () => {
    const terminal = new FakeTerminal(['enter']);

    const choice = await runStalePublishPrompt(terminal);

    expect(choice).toBe('refresh');
    expect(terminal.frames[0]).toContain(
      'This review bundle is stale and its previews may no longer match the target.',
    );
    expect(terminal.frames[0]).toContain('> Refresh bundle');
    expect(terminal.frames[0]).toContain('  Cancel');
    expect(terminal.frames[0]).not.toContain('Selection');
    expect(terminal.frames[0].split('\n').filter((line) => line.length > 0)).toHaveLength(3);
    expect(terminal.stops).toBe(1);
  });

  it('lets a stale-bundle prompt be cancelled', async () => {
    const terminal = new FakeTerminal(['down', 'enter']);

    await expect(runStalePublishPrompt(terminal)).resolves.toBe('cancel');
    expect(terminal.frames.at(-1)).toContain('> Cancel');
  });

  it.each(['escape', 'interrupt'] as const)('cancels the stale-bundle prompt on %s', async (key) => {
    const terminal = new FakeTerminal([key]);

    await expect(runStalePublishPrompt(terminal)).resolves.toBe('cancel');
    expect(terminal.stops).toBe(1);
  });

  it('decodes Node keypresses and restores raw terminal state', async () => {
    const input = Object.assign(new EventEmitter(), {
      isTTY: true,
      isRaw: false,
      resume: vi.fn(),
      pause: vi.fn(),
      isPaused: vi.fn(() => true),
      setRawMode: vi.fn((raw: boolean) => {
        input.isRaw = raw;
        return input;
      }),
    });
    const output = Object.assign(new EventEmitter(), {
      isTTY: true,
      columns: 100,
      rows: 24,
      write: vi.fn(() => true),
    });
    const terminal = createNodePublishTerminal({
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
    });

    expect(terminal.interactive).toBe(true);
    await terminal.start();
    const key = terminal.readKey();
    input.emit('keypress', 'c', { name: 'c', ctrl: true });
    await expect(key).resolves.toBe('interrupt');
    terminal.writeFrame('frame body');
    await terminal.stop();
    const writesAfterStop = output.write.mock.calls.length;
    await terminal.stop();

    expect(input.setRawMode).toHaveBeenNthCalledWith(1, true);
    expect(input.setRawMode).toHaveBeenNthCalledWith(2, false);
    expect(input.pause).toHaveBeenCalledOnce();
    expect(output.write).toHaveBeenCalledWith('\u001b[?25l');
    expect(output.write).toHaveBeenCalledWith('\u001b[?1049h');
    expect(output.write).toHaveBeenCalledWith('\u001b[2J\u001b[Hframe body');
    expect(output.write).toHaveBeenCalledWith('\u001b[?25h');
    expect(output.write).toHaveBeenLastCalledWith('\u001b[?1049l');
    expect(output.write).toHaveBeenCalledTimes(writesAfterStop);
  });

  it('decodes split SGR mouse-wheel input and restores mouse tracking', async () => {
    const { input, output, terminal } = createFixture({ readableFlowing: true });

    await terminal.start();
    const event = terminal.readKey();
    input.emit('data', '\u001b[<65;80;');
    input.emit('data', '5M');

    await expect(event).resolves.toEqual({ kind: 'mouse-wheel', direction: 'down', x: 80, y: 5 });
    await terminal.stop();

    expect(output.write).toHaveBeenCalledWith('\u001b[?1000h\u001b[?1006h');
    expect(output.write).toHaveBeenCalledWith('\u001b[?1006l\u001b[?1000l');
  });

  it.each([66, 67, 128])('does not decode SGR mouse button code %i as vertical scrolling', async (button) => {
    const { input, terminal } = createFixture({ readableFlowing: true });

    await terminal.start();
    const ignoredEvent = terminal.readKey();
    input.emit('data', `\u001b[<${button};80;5M`);

    await expect(ignoredEvent).resolves.toBe('other');

    const verticalEvent = terminal.readKey();
    input.emit('data', '\u001b[<64;10;3M');

    await expect(verticalEvent).resolves.toEqual({ kind: 'mouse-wheel', direction: 'up', x: 10, y: 3 });
    await terminal.stop();
  });

  it.each([
    ['up', undefined, { name: 'up' }, 'up'],
    ['down', undefined, { name: 'down' }, 'down'],
    ['page up', undefined, { name: 'pageup' }, 'page-up'],
    ['page down', undefined, { name: 'pagedown' }, 'page-down'],
    ['return', undefined, { name: 'return' }, 'enter'],
    ['enter alias', undefined, { name: 'enter' }, 'enter'],
    ['escape', undefined, { name: 'escape', meta: true }, 'escape'],
    ['named space', undefined, { name: 'space' }, 'space'],
    ['literal space', ' ', undefined, 'space'],
    ['group shortcut', 'a', undefined, 'toggle-group'],
    ['resolution shortcut', 'r', { name: 'r' }, 'toggle-resolve'],
    ['plain c', 'c', { name: 'c' }, { kind: 'text', text: 'c' }],
    ['save shortcut', '\u0013', { name: 's', ctrl: true }, 'save'],
    ['edit shortcut', 'e', { name: 'e' }, 'edit'],
    ['another control key', 'x', { name: 'x', ctrl: true }, 'other'],
  ] as const)('decodes the Node %s keypress', async (_label, value, details, expected) => {
    const { terminal, input, output } = createFixture();
    await terminal.start();
    const key = terminal.readKey();
    input.emit('keypress', value, details);
    await expect(key).resolves.toEqual(expected);
    await terminal.stop();
    expect(output.listenerCount('resize')).toBe(0);
  });

  it('buffers rapid keys and treats a multiline paste as a single text edit', async () => {
    const { input, terminal } = createFixture();
    await terminal.start();
    input.emit('data', 'e\x1b[200~a\r\n**ü**\x1b[201~\x13');
    await expect(terminal.readKey()).resolves.toBe('edit');
    await expect(terminal.readKey()).resolves.toEqual({ kind: 'text', text: 'a\n**ü**' });
    await expect(terminal.readKey()).resolves.toBe('save');
    await terminal.stop();
  });

  it('reports terminal resizes and removes the listeners on stop', async () => {
    const { terminal, input, output } = createFixture();
    await terminal.start();
    const event = terminal.readKey();
    output.emit('resize');
    await expect(event).resolves.toBe('resize');
    await terminal.stop();
    expect(input.listenerCount('keypress')).toBe(0);
    expect(output.listenerCount('resize')).toBe(0);
  });

  it.each([
    [false, true],
    [true, false],
  ])('is non-interactive unless both input and output are TTYs', (inputIsTty, outputIsTty) => {
    const terminal = createNodePublishTerminal({
      input: { isTTY: inputIsTty } as NodeJS.ReadStream,
      output: { isTTY: outputIsTty } as NodeJS.WriteStream,
    });

    expect(terminal.interactive).toBe(false);
  });

  it('pauses a fresh stdin stream after restoring terminal mode', async () => {
    const { input, terminal } = createFixture();

    await terminal.start();
    await terminal.stop();

    expect(input.pause).toHaveBeenCalledOnce();
  });

  it('leaves a previously flowing stdin stream flowing after cleanup', async () => {
    const { input, terminal } = createFixture({ readableFlowing: true });

    await terminal.start();
    await terminal.stop();

    expect(input.pause).not.toHaveBeenCalled();
  });

  it('restores raw mode, input flow, and cursor visibility when terminal startup fails', () => {
    const { input, output, terminal } = createFixture({ failOn: 'hide-cursor' });

    expect(() => terminal.start()).toThrow('hide cursor failed');

    expect(input.setRawMode).toHaveBeenNthCalledWith(1, true);
    expect(input.setRawMode).toHaveBeenNthCalledWith(2, false);
    expect(input.pause).toHaveBeenCalledOnce();
    expect(output.write).toHaveBeenCalledWith('\u001b[?25h');
    expect(output.write).toHaveBeenLastCalledWith('\u001b[?1049l');
  });

  it('leaves the alternate screen even when restoring cursor visibility fails', async () => {
    const { input, output, terminal } = createFixture({
      readableFlowing: true,
      failOn: 'show-cursor',
    });

    await terminal.start();
    await expect(Promise.resolve().then(() => terminal.stop())).rejects.toThrow('show cursor failed');

    expect(input.setRawMode).toHaveBeenLastCalledWith(false);
    expect(output.write).toHaveBeenLastCalledWith('\u001b[?1049l');
  });

  it('does not leave the alternate screen when startup fails before entering it', () => {
    const { output, terminal } = createFixture({
      readableFlowing: true,
      failOn: 'raw-mode',
    });

    expect(() => terminal.start()).toThrow('raw mode failed');

    expect(output.write).toHaveBeenCalledWith('\u001b[?25h');
    expect(output.write).not.toHaveBeenCalledWith('\u001b[?1049h');
    expect(output.write).not.toHaveBeenCalledWith('\u001b[?1049l');
  });

  it('does not pause an already-flowing input when terminal startup fails', () => {
    const { input, terminal } = createFixture({
      readableFlowing: true,
      failOn: 'hide-cursor',
    });

    expect(() => terminal.start()).toThrow('hide cursor failed');
    expect(input.pause).not.toHaveBeenCalled();
  });

  it('rejects non-interactive use with explicit-command guidance before starting', async () => {
    const terminal = new FakeTerminal([]);
    terminal.interactive = false;

    await expect(runGuidedPublish(guidedModel(), terminal)).rejects.toThrow(
      'Interactive publishing requires a terminal.\n' +
        'Use `revpack publish all` or a specific `revpack publish <command>` in scripts.',
    );
    expect(terminal.starts).toBe(0);
    expect(terminal.frames).toEqual([]);
  });

  it('restores terminal state when a key read fails', async () => {
    const terminal = new FakeTerminal([]);

    await expect(runGuidedPublish(guidedModel(), terminal)).rejects.toThrow('Fake terminal ran out of keys.');
    expect(terminal.stops).toBe(1);
  });

  it('returns from confirmation to selection with Escape', async () => {
    const terminal = new FakeTerminal(['enter', 'escape', 'space', 'enter', 'enter']);

    const selection = await runGuidedPublish(guidedModel(), terminal);

    expect(selection?.findingIndexes).toEqual([9]);
    expect(terminal.frames.filter((frame) => frame.startsWith('Publish:'))).toHaveLength(2);
  });

  it('cancels immediately on Ctrl+C key events', async () => {
    const terminal = new FakeTerminal(['enter', 'interrupt']);

    await expect(runGuidedPublish(guidedModel(), terminal)).resolves.toBeNull();
    expect(terminal.stops).toBe(1);
  });
});
